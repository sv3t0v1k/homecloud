import { chmod, lstat } from "node:fs/promises";
import { join } from "node:path";
import { NFS_APPEND_UID, NFS_APPEND_GID } from "./nfs-append-profile";
import {
  WRITER_SOCKET,
  check,
  enrolledSources,
} from "./nfs-append-writer-wire";
import { createWriterServer } from "./nfs-append-writer-server";
import { assertLocalIpc } from "./nfs-append-writer-local";

// Never delete an existing entry: stale socket cleanup / escaped-generation
// retirement are the trusted host's job, not inferred from a failed connect.
async function main() {
  check(
    process.getuid?.() === NFS_APPEND_UID &&
      process.getgid?.() === NFS_APPEND_GID,
  );
  await assertLocalIpc("writer");
  try {
    await lstat(WRITER_SOCKET);
    throw Error();
  } catch (e) {
    check((e as { code?: unknown })?.code === "ENOENT");
  }
  const sources = enrolledSources(
    process.env.HOMECLOUD_NFS_APPEND_WRITER_SOURCES,
  );
  process.umask(0o177); // socket is already 0600 at listen, before first accept.
  const s = createWriterServer(sources, {
    file: process.execPath,
    args: [join(__dirname, "nfs-append-child-entry.js")],
  });
  s.once("error", () => {
    process.exitCode = 1;
  });
  s.listen(WRITER_SOCKET, () => {
    void chmod(WRITER_SOCKET, 0o600).catch(() => {
      s.close();
      process.exitCode = 1;
    });
  });
}
if (require.main === module)
  void main().catch(() => {
    process.exitCode = 1;
  });
