import * as fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { SecureFilesystem } from "../uploads/secure-filesystem";
import { StorageRegistry, LEGACY_STORAGE_ID } from "../storage/storage-placement";
import { openPinnedStorageLease } from "../storage/storage-secure-read";
import type {
  PreviewIoAuthority,
  PreviewIoInput,
} from "../storage/preview-io-contract";
import { ReadRefusal, readPreviewIo } from "./preview-io-read";

const authority = workerData as PreviewIoAuthority;
const port = parentPort;

if (!port) throw new Error("Preview I/O worker requires parent port");

const registry = new StorageRegistry(
  authority.root,
  authority.production,
  undefined,
  authority.fingerprint,
);

let boundary: SecureFilesystem;

try {
  registry.assertLegacyAccess();

  boundary = new SecureFilesystem(
    authority.root,
    authority.identity,
    authority.descriptor,
  );

  try {
    registry.mounts.assertAccess(LEGACY_STORAGE_ID);
  } catch (error) {
    boundary.close();
    throw error;
  }
} catch (error) {
  registry.close();
  throw error;
}

let busy = false;

const leases = new Map<number, {
  fd: number;
  close(): void;
}>();

port.on("message", async message => {
  if (busy) throw new Error("Concurrent preview I/O operation");
  if (message?.type === "close") {
    try {
      boundary.close();
    } finally {
      registry.close();
      port.close();
    }

    return;
  }

  if (
    message?.type !== "read" ||
    !Number.isSafeInteger(message.id) ||
    !(message.cancellation instanceof SharedArrayBuffer) ||
    message.cancellation.byteLength !== 4
  ) {
    throw new Error("Invalid preview I/O protocol");
  }

  const cancellation = new Int32Array(message.cancellation);
  busy = true;

  let value;

  try {
    value = await readPreviewIo(message.input, {
      open(input: PreviewIoInput) {
        const lease = openPinnedStorageLease(
          registry,
          boundary,
          registry.resolve(input.placement),
        );

        leases.set(lease.fd, lease);

        return lease.fd;
      },

      close(fd) {
        const lease = leases.get(fd);

        if (!lease) {
          throw new Error("Unknown preview descriptor");
        }

        leases.delete(fd);
        lease.close();
      },

      assertActive() {
        if (Atomics.load(cancellation, 0) !== 0) {
          throw new ReadRefusal(503);
        }
      },

      readChunk(fd, data, offset) {
        return fs.readSync(
          fd, data, offset,
          Math.min(256 * 1024, data.length - offset),
          offset,
        );
      },

      wait(delay) {
        Atomics.wait(cancellation, 0, 0, delay);
      },
    });
  } finally {
    busy = false;
  }

  if (value.ok) {
    port.postMessage({
      type: "result",
      id: message.id,
      value,
    }, [value.data.buffer as ArrayBuffer]);
  } else {
    port.postMessage({
      type: "result",
      id: message.id,
      value,
    });
  }
});
