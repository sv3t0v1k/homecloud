import { closeSync, fsyncSync, openSync, readSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { hashNfsHandle } from "../nfs/nfs-native-port";
import {
  NFS_APPEND_CHUNK_LIMIT,
  type NfsAppendWorkerIo,
  type NfsAppendCaptureWorkerIo,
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
function loadNativeAppend(): NativeAppend {
  if (process.platform !== "linux") unavailable();
  return createRequire(__filename)(
    join(__dirname, "../../../native/nfs-append.node"),
  ) as NativeAppend;
}
export function linuxNfsAppendIo(): NfsAppendWorkerIo {
  return legacyIo(loadNativeAppend());
}
function legacyIo(native: NativeAppend): NfsAppendWorkerIo {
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

interface MinimalCaptureNative {
  openEntry(parent: number, name: string, directory: boolean): number | null;
  snapshot(fd: number): { handleType: number; handle: Buffer };
  openCaptureStage(
    parent: number,
    name: string,
    type: number,
    handle: Buffer,
  ): number;
}
interface NativeCaptureAppend extends NativeAppend, MinimalCaptureNative {
  snapshot(fd: number): RawSnapshot;
  allocateCapture(
    parent: number,
    name: string,
    source: number,
    size: number,
  ): void;
  writeCapturePart(
    parent: number,
    name: string,
    source: number,
    size: number,
    offset: number,
    bytes: Buffer,
  ): void;
  cancelCaptureStage(parent: number, name: string, source: number): void;
}
// Derive the raw observation from the named read-only anchor, never from a
// browser request or open-by-handle. Native checks the same raw FH when
// opening writable, then JS rechecks the digest from the resulting FD.
export function openObservedCaptureStage(
  native: MinimalCaptureNative,
  close: (fd: number) => void,
  parent: number,
  name: string,
  expected: string,
): number {
  if (!/^[0-9a-f]{64}$/.test(expected)) unavailable();
  const anchor = native.openEntry(parent, name, false);
  if (anchor === null || !Number.isInteger(anchor) || anchor < 0) unavailable();
  let writable: number | null = null;
  try {
    const { handleType, handle } = native.snapshot(anchor);
    if (hashNfsHandle(handleType, handle) !== expected) unavailable();
    const fd = native.openCaptureStage(parent, name, handleType, handle);
    if (!Number.isInteger(fd) || fd < 0 || fd === anchor) unavailable();
    writable = fd;
    const reopened = native.snapshot(writable);
    if (hashNfsHandle(reopened.handleType, reopened.handle) !== expected)
      unavailable();
  } catch (error) {
    try {
      if (writable !== null) close(writable);
    } finally {
      close(anchor);
    }
    throw error;
  }
  try {
    close(anchor);
  } catch (error) {
    if (writable !== null) close(writable);
    throw error;
  }
  if (writable === null) unavailable();
  return writable;
}
// Only the separately authorized capture child may select this port. Legacy
// writer retains linuxNfsAppendIo and cannot invoke the new methods.
export function linuxNfsAppendCaptureIo(): NfsAppendCaptureWorkerIo {
  const native = loadNativeAppend() as NativeCaptureAppend;
  if (
    typeof native.openCaptureStage !== "function" ||
    typeof native.allocateCapture !== "function" ||
    typeof native.writeCapturePart !== "function" ||
    typeof native.cancelCaptureStage !== "function"
  )
    unavailable();
  return {
    ...legacyIo(native),
    openCaptureStage: (parent, name, expected) =>
      openObservedCaptureStage(native, closeSync, parent, name, expected),
    allocateCapture: native.allocateCapture,
    writeCapturePart: native.writeCapturePart,
    cancelCaptureStage: native.cancelCaptureStage,
  };
}
