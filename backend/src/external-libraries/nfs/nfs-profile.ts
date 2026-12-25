import { createHash } from "node:crypto";
import { isIP } from "node:net";

// Internal, additive RO profile. No environment registration/parser or endpoint
// accepts this yet. The local v1 profile remains byte-compatible and untouched.
const NFS_PROFILE_KEYS = [
  "version",
  "kind",
  "key",
  "server",
  "exportPath",
  "filesystemRoot",
  "minor",
  "security",
  "rootHandleSha256",
  "markerSha256",
] as const;
export const NFS_MARKER = ".homecloud-nfs-source";
const sha256 = /^[0-9a-f]{64}$/;
const sourceId = /^nfs-v1:[0-9a-f]{64}$/;
const unsigned = /^(0|[1-9][0-9]{0,19})$/;
const timestamp = /^(-?[1-9][0-9]{0,18}|0):(?:0|[1-9][0-9]{0,8})$/;

export interface NfsReadOnlyProfileV2 {
  readonly version: 2;
  readonly kind: "nfs4-readonly";
  readonly key: string;
  readonly server: string;
  readonly exportPath: string;
  readonly filesystemRoot: string;
  // Only the minor version qualified on real Linux/NFS is accepted initially.
  readonly minor: 2;
  readonly security: "sys";
  readonly rootHandleSha256: string;
  readonly markerSha256: string;
}
export interface NfsReadOnlySource extends NfsReadOnlyProfileV2 {
  readonly root: string;
  readonly identity: string;
}
export interface NfsMountSnapshot {
  readonly mountId: string;
  readonly devMajor: string;
  readonly devMinor: string;
}
export interface NfsNodeMetadata {
  readonly type: "file" | "directory";
  readonly handleSha256: string;
  readonly size: string;
  readonly mtime: string;
  readonly ctime: string;
  readonly mode: number;
  readonly nlink: number;
}
function invalidProfile(): never {
  throw new Error("Invalid NFS profile");
}
function invalidMount(): never {
  throw new Error("NFS mount unavailable");
}
function digest(parts: readonly (string | number)[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
function approvedAbsolutePath(path: unknown): path is string {
  // A deliberately narrow first profile; no ambiguous mountinfo escaping.
  return (
    typeof path === "string" &&
    path.length <= 255 &&
    /^\/(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?$/.test(path) &&
    !path.split("/").some((part) => part === "." || part === "..")
  );
}
function approvedServer(value: unknown): value is string {
  if (typeof value !== "string" || isIP(value) !== 4) return false;
  const octets = value.split(".").map(Number);
  // Initial trust model is operator-enrolled IPv4 on a trusted network, not
  // arbitrary mounts, multicast or unspecified endpoints.
  return (
    octets.join(".") === value &&
    octets[0] > 0 &&
    octets[0] < 224 &&
    octets[0] !== 127
  );
}
export function parseNfsReadOnlyProfile(input: unknown): NfsReadOnlySource {
  if (!input || typeof input !== "object" || Array.isArray(input))
    invalidProfile();
  const p = input as Record<string, unknown>;
  if (
    Object.keys(p).length !== NFS_PROFILE_KEYS.length ||
    !NFS_PROFILE_KEYS.every((key) => Object.hasOwn(p, key)) ||
    p.version !== 2 ||
    p.kind !== "nfs4-readonly" ||
    p.minor !== 2 ||
    p.security !== "sys" ||
    typeof p.key !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(p.key) ||
    !approvedServer(p.server) ||
    !approvedAbsolutePath(p.exportPath) ||
    !approvedAbsolutePath(p.filesystemRoot) ||
    typeof p.rootHandleSha256 !== "string" ||
    !sha256.test(p.rootHandleSha256) ||
    typeof p.markerSha256 !== "string" ||
    !sha256.test(p.markerSha256)
  )
    invalidProfile();
  const profile: NfsReadOnlyProfileV2 = {
    version: 2,
    kind: "nfs4-readonly",
    key: p.key,
    server: p.server,
    exportPath: p.exportPath,
    filesystemRoot: p.filesystemRoot,
    minor: 2,
    security: "sys",
    rootHandleSha256: p.rootHandleSha256,
    markerSha256: p.markerSha256,
  };
  const root = `/external-libraries/${profile.key}/export`;
  const identity = `nfs-v1:${digest(["nfs-v1", profile.key, profile.server, profile.exportPath, profile.filesystemRoot, profile.minor, profile.security, profile.rootHandleSha256, profile.markerSha256])}`;
  return Object.freeze({ ...profile, root, identity });
}

function options(text: string): Map<string, string | true> {
  const map = new Map<string, string | true>();
  for (const token of text.split(",")) {
    const eq = token.indexOf("=");
    const key = eq < 0 ? token : token.slice(0, eq);
    const value = eq < 0 ? true : token.slice(eq + 1);
    if (!key || !value || map.has(key)) invalidMount();
    map.set(key, value);
  }
  return map;
}
function isUnsigned(text: unknown): text is string {
  return (
    typeof text === "string" &&
    unsigned.test(text) &&
    BigInt(text) <= 0xffffffffffffffffn
  );
}
export function verifyNfsMount(
  profile: NfsReadOnlySource,
  mountInfo: string,
  runtimeMountId: string,
): NfsMountSnapshot {
  if (
    typeof mountInfo !== "string" ||
    Buffer.byteLength(mountInfo) > 256 * 1024 ||
    !isUnsigned(runtimeMountId) ||
    runtimeMountId === "0"
  )
    invalidMount();
  let found: NfsMountSnapshot | undefined;
  for (const line of mountInfo.split("\n")) {
    if (!line) continue;
    const fields = line.split(" ");
    if (fields[4] !== profile.root) {
      if (fields[4]?.startsWith(`${profile.root}/`)) invalidMount();
      continue;
    }
    if (found) invalidMount();
    const sep = fields.indexOf("-");
    if (
      sep < 6 ||
      fields.length !== sep + 4 ||
      fields[0] !== runtimeMountId ||
      fields[3] !== profile.filesystemRoot ||
      fields[sep + 1] !== "nfs4" ||
      fields[sep + 2] !== `${profile.server}:${profile.exportPath}`
    )
      invalidMount();
    const [devMajor, devMinor, ...rest] = fields[2].split(":");
    if (
      rest.length ||
      !isUnsigned(devMajor) ||
      !isUnsigned(devMinor) ||
      BigInt(devMajor) > 0xffffffffn ||
      BigInt(devMinor) > 0xffffffffn
    )
      invalidMount();
    const mount = options(fields[5]);
    const superblock = options(fields[sep + 3]);
    if (
      !["ro", "nosuid", "nodev", "noexec"].every(
        (flag) => mount.get(flag) === true,
      ) ||
      mount.has("rw") ||
      superblock.get("ro") !== true ||
      superblock.has("rw") ||
      superblock.get("hard") !== true ||
      superblock.get("vers") !== `4.${profile.minor}` ||
      superblock.get("proto") !== "tcp" ||
      superblock.get("sec") !== profile.security ||
      superblock.get("addr") !== profile.server ||
      superblock.get("lookupcache") !== "none" ||
      ["soft", "softerr", "softreval", "nocto"].some(
        (flag) => superblock.has(flag) || mount.has(flag),
      )
    )
      invalidMount();
    found = Object.freeze({ mountId: runtimeMountId, devMajor, devMinor });
  }
  if (!found) invalidMount();
  return found;
}

export function canonicalNfsParts(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 128)
    throw new Error("Invalid NFS key");
  let total = 0;
  const parts: string[] = [];
  for (const part of input as unknown[]) {
    if (
      typeof part !== "string" ||
      !part ||
      part === "." ||
      part === ".." ||
      part === NFS_MARKER ||
      part.includes("/") ||
      part.includes("\\") ||
      Array.from(part).some((c) => {
        const code = c.charCodeAt(0);
        return code < 32 || code === 127;
      })
    )
      throw new Error("Invalid NFS key");
    const bytes = Buffer.from(part, "utf8");
    if (bytes.length > 255 || bytes.toString("utf8") !== part)
      throw new Error("Invalid NFS key");
    total += bytes.length + 1;
    if (total > 4095) throw new Error("Invalid NFS key");
    parts.push(part);
  }
  return parts;
}
export function nfsNodeMetadataSuffix(
  metadata: NfsNodeMetadata,
): readonly (string | number)[] {
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    !sha256.test(metadata.handleSha256) ||
    !isUnsigned(metadata.size) ||
    !timestamp.test(metadata.mtime) ||
    !timestamp.test(metadata.ctime) ||
    !Number.isSafeInteger(metadata.mode) ||
    metadata.mode < 0 ||
    metadata.mode > 0xffff ||
    !Number.isSafeInteger(metadata.nlink) ||
    metadata.nlink < 1 ||
    metadata.nlink > 0xffffffff ||
    (metadata.type === "file"
      ? (metadata.mode & 0xf000) !== 0x8000 || metadata.nlink !== 1
      : metadata.type !== "directory" || (metadata.mode & 0xf000) !== 0x4000)
  )
    throw new Error("Invalid NFS identity");
  return metadata.type === "directory"
    ? []
    : [
        metadata.size,
        metadata.mtime,
        metadata.ctime,
        metadata.mode,
        metadata.nlink,
      ];
}
export function deriveNfsNodeIdentity(
  source: string,
  metadata: NfsNodeMetadata,
): string {
  if (typeof source !== "string" || !sourceId.test(source))
    throw new Error("Invalid NFS identity");
  const suffix = nfsNodeMetadataSuffix(metadata);
  return `nfs-node-v1:${digest(["nfs-node-v1", source, metadata.type, metadata.handleSha256, ...suffix])}`;
}

/** Directory identity is the scoped, signed root FH (not runtime inode). */
export function nfsRootDirectoryIdentity(source: NfsReadOnlySource): string {
  return `nfs-node-v1:${digest(["nfs-node-v1", source.identity, "directory", source.rootHandleSha256])}`;
}
