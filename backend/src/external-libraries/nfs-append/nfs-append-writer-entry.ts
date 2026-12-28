import { chmod, lstat, open } from "node:fs/promises";
import { constants as C } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { NFS_APPEND_UID, NFS_APPEND_GID } from "./nfs-append-profile";
import {
  WRITER_SOCKET,
  check,
  enrolledSources,
  type EnrolledWriter,
} from "./nfs-append-writer-wire";
import { createWriterServer } from "./nfs-append-writer-server";
import { assertLocalIpc } from "./nfs-append-writer-local";
import { enrolledCaptureSources } from "./nfs-append-capture-wire";

// The runtime gets this envelope only from the independently qualified host
// projection. No implicit upgrade from append-v3, nor caller-supplied argv.
export function writerCaptureConfiguration(
  sources: ReadonlyMap<string, EnrolledWriter>,
  raw: string | undefined,
) {
  if (raw === undefined) return undefined;
  const capture = enrolledCaptureSources(raw, sources);
  check(sources.size === 1 && capture.size === 1);
  return {
    sources: capture,
    program: {
      file: process.execPath,
      args: [join(__dirname, "nfs-append-capture-child-entry.js")],
    },
  };
}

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
  const capture = writerCaptureConfiguration(
    sources,
    process.env.HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES,
  );
  process.umask(0o177); // socket is already 0600 at listen, before first accept.
  const s = createWriterServer(
    sources,
    {
      file: process.execPath,
      args: [join(__dirname, "nfs-append-child-entry.js")],
    },
    undefined,
    capture,
  );
  // Exclusive local receipt, stable for this generation and retained after
  // exit. Host binds it to actual signed container and retires it, never writer.
  const sourceIds = [...sources.keys()];
  check(sourceIds.length === 1);
  const host = hostname();
  check(/^[0-9a-f]{12}$/.test(host));
  const generation = await open(
    "/run/homecloud-nfs-append/generation.json",
    C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW,
    0o600,
  );
  try {
    await generation.writeFile(
      JSON.stringify({
        format: "homecloud-nfs-append-writer-v1",
        generationId: s.writerGeneration,
        sourceIdentity: sourceIds[0],
        containerHostname: host,
      }) + "\n",
    );
    await generation.sync();
  } finally {
    await generation.close();
  }
  const directory = await open(
    "/run/homecloud-nfs-append",
    C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW,
  );
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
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
