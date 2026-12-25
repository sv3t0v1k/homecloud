import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, opendirSync, lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  NFS_READ_LIMIT,
  type NfsDescriptorSnapshot,
  type NfsWorkerIo,
} from "./nfs-worker-core";

// Imported solely by the NFS subprocess entrypoint, not by the API process.
interface NativeRead {
  openRoot(root: string): number;
  openEntry(parent: number, key: string, directory: boolean): number;
}
interface RawSnapshot extends Omit<NfsDescriptorSnapshot, "handleSha256"> {
  handleType: number;
  handle: Buffer;
}
interface NativeNfsIdentity {
  snapshot(fd: number): RawSnapshot;
}
export function hashNfsHandle(type: number, handle: Buffer): string {
  if (
    !Number.isInteger(type) ||
    type < -0x80000000 ||
    type > 0x7fffffff ||
    !Buffer.isBuffer(handle) ||
    handle.length < 1 ||
    handle.length > 128
  )
    throw new Error("NFS descriptor unavailable");
  const tag = Buffer.alloc(4);
  tag.writeInt32BE(type);
  return createHash("sha256")
    .update("nfs-fh-v1\0")
    .update(tag)
    .update(handle)
    .digest("hex");
}
function readLocalMountInfo(): string {
  const fd = openSync("/proc/self/mountinfo", "r");
  try {
    const max = 256 * 1024;
    const bytes = Buffer.alloc(max + 1);
    let length = 0;
    while (length <= max) {
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length > max) throw new Error("NFS mount unavailable");
    return bytes.subarray(0, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
export function linuxNfsWorkerIo(): NfsWorkerIo {
  if (process.platform !== "linux") throw new Error("NFS requires Linux");
  const load = createRequire(__filename);
  // Reuse the already hardened openat2 descriptor mechanics; do not modify or
  // exercise the local library service. NFS freshness/identity is separate.
  const native = load(
    join(__dirname, "../../../native/external-read.node"),
  ) as NativeRead;
  const identity = load(
    join(__dirname, "../../../native/nfs-identity.node"),
  ) as NativeNfsIdentity;
  return {
    readMountInfo: readLocalMountInfo,
    openRoot: native.openRoot,
    openEntry: native.openEntry,
    linkedFile(parent, name) {
      // Only a skip hint for v3 listing: a hardlinked file cannot be
      // published. Native open+snapshot still proves nlink=1 before bytes.
      // Parent FD and canonical single component were already verified.
      if (
        !Number.isInteger(parent) ||
        parent < 0 ||
        !name ||
        name.includes("/") ||
        name.includes("\0") ||
        name === "." ||
        name === ".."
      )
        throw new Error("NFS entry unavailable");
      const st = lstatSync(`/proc/self/fd/${parent}/${name}`);
      return st.isFile() && st.nlink !== 1;
    },
    snapshot(fd) {
      const { handleType, handle, ...metadata } = identity.snapshot(fd);
      return { ...metadata, handleSha256: hashNfsHandle(handleType, handle) };
    },
    read(fd, offset, length) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > NFS_READ_LIMIT ||
        !Number.isSafeInteger(offset + length)
      )
        throw new Error("NFS range unavailable");
      const bytes = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const n = readSync(fd, bytes, read, length - read, offset + read);
        if (!n) break;
        read += n;
      }
      if (read !== length) throw new Error("NFS range unavailable");
      return bytes;
    },
    *entries(fd) {
      const dir = opendirSync(`/proc/self/fd/${fd}`, {
        // Node 18's Dir.readSync cannot join Buffer names (ERR_INVALID_ARG_TYPE).
        // Latin-1 is a byte-for-byte representation, not a filename decode;
        // the worker's fatal UTF-8 decoder validates the reconstructed bytes.
        encoding: "latin1",
        bufferSize: 32,
      });
      try {
        for (;;) {
          const entry = dir.readSync();
          if (!entry) break;
          const name: unknown = entry.name;
          if (typeof name !== "string")
            throw new Error("NFS entry name unavailable");
          yield {
            name: Buffer.from(name, "latin1"),
            kind: entry.isDirectory()
              ? "directory"
              : entry.isFile()
                ? "file"
                : "unsupported",
          };
        }
      } finally {
        dir.closeSync();
      }
    },
    close: closeSync,
  };
}
