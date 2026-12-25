import { createHash } from "node:crypto";
import type { NfsAppendSource } from "./nfs-append-profile";

// v3 only: same signed source + directory FH, independent of mutable mtime.
export function nfsAppendDirectoryIdentity(
  profile: NfsAppendSource,
  handleSha256: string,
): string {
  if (
    !/^nfs-append-v1:[0-9a-f]{64}$/.test(profile.identity) ||
    !/^[0-9a-f]{64}$/.test(handleSha256)
  )
    throw Error("NFS append directory unavailable");
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "nfs-append-node-v1",
        profile.identity,
        "directory",
        handleSha256,
      ]),
    )
    .digest("hex");
  return `nfs-append-node-v1:${handleSha256}:${digest}`;
}
