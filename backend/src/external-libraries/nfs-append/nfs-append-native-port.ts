import { closeSync, fsyncSync, openSync, readSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { hashNfsHandle } from "../nfs/nfs-native-port";
import {
  NFS_APPEND_CHUNK_LIMIT,
  type NfsAppendWorkerIo,
  type NfsAppendSnapshot,
} from "./nfs-append-worker-core";
// Deliberately only for a separate, bounded NFS subprocess. The addon is not
// yet in the shipping build or registered with any API/host config.
interface RawSnapshot extends Omit<NfsAppendSnapshot, "handleSha256"> {
  handleType: number;
  handle: Buffer;
}
interface NativeAppend {
  openRoot(root: string): number;
  openEntry(parent: number, name: string, directory: boolean): number | null;
  snapshot(fd: number): RawSnapshot;
  createStage(parent: number, name: string): number;
  linkFile(source: number, target: number, name: string): "linked" | "exists";
  unlinkOwnStage(
    parent: number,
    name: string,
    source: number,
    final: number,
  ): void;
  unlinkConflictStage(
    parent: number,
    name: string,
    source: number,
    target: number,
    finalName: string,
    foreign: number,
  ): void;
}
function unavailable(): never {
  throw Error("NFS append IO unavailable");
}
function readLocalMountInfo(): string {
  const fd = openSync("/proc/self/mountinfo", "r");
  try {
    const max = 256 * 1024,
      buf = Buffer.alloc(max + 1);
    let offset = 0;
    while (offset <= max) {
      const n = readSync(fd, buf, offset, buf.length - offset, null);
      if (!n) break;
      offset += n;
    }
    if (offset > max) unavailable();
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
export function linuxNfsAppendIo(): NfsAppendWorkerIo {
  if (process.platform !== "linux") unavailable();
  const native = createRequire(__filename)(
    join(__dirname, "../../../native/nfs-append.node"),
  ) as NativeAppend;
  return {
    readMountInfo: readLocalMountInfo,
    openRoot: native.openRoot,
    openDirectory(parent, name) {
      const fd = native.openEntry(parent, name, true);
      if (fd === null) unavailable();
      return fd;
    },
    openFile: (parent, name) => native.openEntry(parent, name, false),
    snapshot(fd) {
      const { handleType, handle, ...snapshot } = native.snapshot(fd);
      return { ...snapshot, handleSha256: hashNfsHandle(handleType, handle) };
    },
    read(fd, offset, length) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isInteger(length) ||
        length < 1 ||
        length > NFS_APPEND_CHUNK_LIMIT ||
        !Number.isSafeInteger(offset + length)
      )
        unavailable();
      const bytes = Buffer.alloc(length);
      let pos = 0;
      while (pos < length) {
        const n = readSync(fd, bytes, pos, length - pos, offset + pos);
        if (n <= 0) unavailable();
        pos += n;
      }
      return bytes;
    },
    createStage: native.createStage,
    write(fd, bytes) {
      if (
        !Buffer.isBuffer(bytes) ||
        bytes.length < 1 ||
        bytes.length > NFS_APPEND_CHUNK_LIMIT
      )
        unavailable();
      let pos = 0;
      while (pos < bytes.length) {
        const n = writeSync(fd, bytes, pos, bytes.length - pos, null);
        if (n <= 0) unavailable();
        pos += n;
      }
    },
    sync: fsyncSync,
    linkFile: native.linkFile,
    unlinkOwnStage: native.unlinkOwnStage,
    unlinkConflictStage: native.unlinkConflictStage,
    close: closeSync,
  };
}
