import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { canonicalNfsParts, type NfsMountSnapshot } from "../nfs/nfs-profile";

// Internal append-only authority, deliberately NOT registered in v2 parser,
// Docker bindings, controller, or installer. Qualification precedes enrollment.
export const NFS_APPEND_STAGING = ".homecloud-nfs-staging";
export const NFS_APPEND_UID = 1001;
export const NFS_APPEND_GID = 65533;
const keys = [
  "version",
  "kind",
  "key",
  "server",
  "exportPath",
  "filesystemRoot",
  "minor",
  "security",
  "rootHandleSha256",
  "markerHandleSha256",
  "markerSha256",
  "stagingHandleSha256",
  "uploadDirectory",
  "uploadHandleSha256",
] as const;
const sha = /^[0-9a-f]{64}$/;
export interface NfsAppendProfileV3 {
  readonly version: 3;
  readonly kind: "nfs4-appendonly";
  readonly key: string;
  readonly server: string;
  readonly exportPath: string;
  readonly filesystemRoot: string;
  readonly minor: 2;
  readonly security: "sys";
  readonly rootHandleSha256: string;
  readonly markerHandleSha256: string;
  readonly markerSha256: string;
  readonly stagingHandleSha256: string;
  readonly uploadDirectory: string;
  readonly uploadHandleSha256: string;
}
export interface NfsAppendSource extends NfsAppendProfileV3 {
  readonly root: string;
  readonly readRoot: string;
  readonly identity: string;
}
function invalid(): never {
  throw new Error("NFS append authority unavailable");
}
function isSha(value: unknown): value is string {
  return typeof value === "string" && sha.test(value);
}
function absolute(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    /^\/(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?$/.test(value) &&
    !value.split("/").some((part) => part === "." || part === "..")
  );
}
function server(value: unknown): value is string {
  if (typeof value !== "string" || isIP(value) !== 4) return false;
  const octets = value.split(".").map(Number);
  return (
    octets.join(".") === value &&
    octets[0] > 0 &&
    octets[0] < 224 &&
    octets[0] !== 127
  );
}
export function canonicalAppendName(value: unknown): string {
  const name = canonicalNfsParts([value])[0];
  if (name === NFS_APPEND_STAGING) invalid();
  return name;
}
export function parseNfsAppendProfile(input: unknown): NfsAppendSource {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid();
  const p = input as Record<string, unknown>;
  if (
    Object.keys(p).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(p, key)) ||
    p.version !== 3 ||
    p.kind !== "nfs4-appendonly" ||
    p.minor !== 2 ||
    p.security !== "sys" ||
    typeof p.key !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(p.key) ||
    !server(p.server) ||
    !absolute(p.exportPath) ||
    !absolute(p.filesystemRoot) ||
    !isSha(p.rootHandleSha256) ||
    !isSha(p.markerHandleSha256) ||
    !isSha(p.markerSha256) ||
    !isSha(p.stagingHandleSha256) ||
    !isSha(p.uploadHandleSha256) ||
    new Set([
      p.rootHandleSha256,
      p.markerHandleSha256,
      p.stagingHandleSha256,
      p.uploadHandleSha256,
    ]).size !== 4
  )
    invalid();
  // First create-only contract permits one explicitly enrolled direct child
  // directory, not arbitrary traversable or externally movable directories.
  const profile: NfsAppendProfileV3 = {
    version: 3,
    kind: "nfs4-appendonly",
    key: p.key,
    server: p.server,
    exportPath: p.exportPath,
    filesystemRoot: p.filesystemRoot,
    minor: 2,
    security: "sys",
    rootHandleSha256: p.rootHandleSha256,
    markerHandleSha256: p.markerHandleSha256,
    markerSha256: p.markerSha256,
    stagingHandleSha256: p.stagingHandleSha256,
    uploadDirectory: canonicalAppendName(p.uploadDirectory),
    uploadHandleSha256: p.uploadHandleSha256,
  };
  const root = `/external-libraries-rw/${profile.key}/export`;
  const identity =
    "nfs-append-v1:" +
    createHash("sha256")
      .update(
        JSON.stringify([
          "nfs-append-v1",
          ...keys.map((key) => profile[key]),
          NFS_APPEND_STAGING,
          NFS_APPEND_UID,
          NFS_APPEND_GID,
        ]),
      )
      .digest("hex");
  return Object.freeze({
    ...profile,
    root,
    identity,
    readRoot: `/external-libraries-append/${profile.key}/export`,
  });
}
function unsigned(value: unknown, max: bigint): value is string {
  return (
    typeof value === "string" &&
    /^(0|[1-9][0-9]{0,19})$/.test(value) &&
    BigInt(value) <= max
  );
}
function options(value: string): Map<string, string | true> {
  const m = new Map<string, string | true>();
  for (const token of value.split(",")) {
    const index = token.indexOf("=");
    const key = index < 0 ? token : token.slice(0, index);
    const option = index < 0 ? true : token.slice(index + 1);
    if (!key || !option || m.has(key)) invalid();
    m.set(key, option);
  }
  return m;
}
// Separate v3 VFS bind contracts over one RW export. v2 RO requires a RO
// superblock and remains unchanged. Both must pair with fresh descriptor proof.
function verifyNfsAppendMount(
  profile: NfsAppendSource,
  table: string,
  runtimeMountId: string,
  reader: boolean,
): NfsMountSnapshot {
  const root = reader ? profile.readRoot : profile.root;
  const mode = reader ? "ro" : "rw";
  if (
    typeof table !== "string" ||
    Buffer.byteLength(table) > 256 * 1024 ||
    !unsigned(runtimeMountId, 0xffffffffffffffffn) ||
    runtimeMountId === "0"
  )
    invalid();
  let mount: NfsMountSnapshot | undefined;
  for (const line of table.split("\n")) {
    if (!line) continue;
    const fields = line.split(" ");
    if (fields[4] !== root) {
      if (fields[4]?.startsWith(root + "/")) invalid();
      continue;
    }
    const sep = fields.indexOf("-");
    if (
      mount ||
      sep < 6 ||
      fields.length !== sep + 4 ||
      fields[0] !== runtimeMountId ||
      fields[3] !== profile.filesystemRoot ||
      fields[sep + 1] !== "nfs4" ||
      fields[sep + 2] !== `${profile.server}:${profile.exportPath}`
    )
      invalid();
    const [devMajor, devMinor, ...rest] = fields[2].split(":");
    if (
      rest.length ||
      !unsigned(devMajor, 0xffffffffn) ||
      !unsigned(devMinor, 0xffffffffn)
    )
      invalid();
    const vfs = options(fields[5]),
      superblock = options(fields[sep + 3]);
    if (
      ![mode, "nosuid", "nodev", "noexec"].every(
        (flag) => vfs.get(flag) === true,
      ) ||
      vfs.has(reader ? "rw" : "ro") ||
      superblock.get("rw") !== true ||
      superblock.has("ro") ||
      superblock.get("hard") !== true ||
      superblock.get("vers") !== "4.2" ||
      superblock.get("proto") !== "tcp" ||
      superblock.get("sec") !== "sys" ||
      superblock.get("addr") !== profile.server ||
      superblock.get("lookupcache") !== "none" ||
      ["soft", "softerr", "softreval", "nocto"].some(
        (flag) => vfs.has(flag) || superblock.has(flag),
      )
    )
      invalid();
    mount = Object.freeze({ mountId: runtimeMountId, devMajor, devMinor });
  }
  if (!mount) invalid();
  return mount;
}

export function verifyNfsAppendWriterMount(
  profile: NfsAppendSource,
  table: string,
  runtimeMountId: string,
): NfsMountSnapshot {
  return verifyNfsAppendMount(profile, table, runtimeMountId, false);
}
export function verifyNfsAppendReaderMount(
  profile: NfsAppendSource,
  table: string,
  runtimeMountId: string,
): NfsMountSnapshot {
  return verifyNfsAppendMount(profile, table, runtimeMountId, true);
}
