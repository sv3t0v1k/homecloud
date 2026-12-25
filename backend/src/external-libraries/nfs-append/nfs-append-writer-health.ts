import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { assertLocalIpc } from "./nfs-append-writer-local";
import { WRITER_SOCKET, check } from "./nfs-append-writer-wire";
import { NFS_APPEND_UID, NFS_APPEND_GID } from "./nfs-append-profile";

// Readiness is local socket reachability, not NAS liveness. A healthy local
// listener may be holding a NFS outage child; write admission still refuses.
// Never allocate a durable operation/execute a worker from healthcheck.
async function health() {
  await assertLocalIpc("writer");
  const before = await lstat(WRITER_SOCKET);
  check(
    before.isSocket() &&
      before.uid === NFS_APPEND_UID &&
      before.gid === NFS_APPEND_GID &&
      before.nlink === 1 &&
      (before.mode & 0o7777) === 0o600,
  );
  const socket = createConnection(WRITER_SOCKET);
  try {
    await new Promise<void>((ok, no) => {
      socket.once("connect", ok);
      socket.once("error", no);
      socket.setTimeout(1500, () => no(new Error("Writer IPC timeout")));
    });
    const after = await lstat(WRITER_SOCKET);
    check(
      after.isSocket() &&
        after.dev === before.dev &&
        after.ino === before.ino &&
        after.uid === before.uid &&
        after.gid === before.gid &&
        after.nlink === 1 &&
        (after.mode & 0o7777) === 0o600,
    );
  } finally {
    socket.destroy();
  }
}
if (require.main === module)
  void health().catch(() => {
    process.exitCode = 1;
  });
