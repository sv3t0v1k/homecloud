import { lstat } from "node:fs/promises";
import { Socket } from "node:net";
import { NFS_APPEND_UID, NFS_APPEND_GID } from "./nfs-append-profile";
import {
  WRITER_SOCKET,
  check,
  AppendWriterError,
} from "./nfs-append-writer-wire";
import { assertLocalIpc } from "./nfs-append-writer-local";
let pending = 0;
// Only one fixed local socket on the host's read-only API bind. No fallback,
// URL, TCP address, argv, path or generation supplied by clients. Include
// preflight, connect and sockets waiting for DB in the API's fail-fast bound.
export async function connectWriterEndpoint(): Promise<Socket> {
  if (pending >= 64) throw new AppendWriterError("busy");
  pending++;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      pending--;
    }
  };
  try {
    await assertLocalIpc("reader");
    const so = await lstat(WRITER_SOCKET);
    check(
      so.isSocket() &&
        so.uid === NFS_APPEND_UID &&
        so.gid === NFS_APPEND_GID &&
        (so.mode & 0o7777) === 0o600,
    );
    const s = new Socket({ allowHalfOpen: true });
    s.once("close", release).on("error", () => {
      /* FrameReader/operation handles connection state. */
    });
    return s.connect(WRITER_SOCKET);
  } catch (e) {
    release();
    throw e instanceof AppendWriterError
      ? e
      : new AppendWriterError("unavailable");
  }
}
