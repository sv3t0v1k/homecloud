import { createHash } from "node:crypto";
import {
  type NfsAppendProfileV3,
  type NfsAppendSource,
  parseNfsAppendProfile,
  verifyNfsAppendReaderMount,
  NFS_APPEND_STAGING,
} from "../nfs-append/nfs-append-profile";
import {
  type NfsReadOnlySource,
  type NfsReadOnlyProfileV2,
  type NfsNodeMetadata,
  parseNfsReadOnlyProfile,
  verifyNfsMount,
  deriveNfsNodeIdentity,
  nfsRootDirectoryIdentity,
  canonicalNfsParts,
  nfsNodeMetadataSuffix,
} from "./nfs-profile";

export type NfsReaderSource = NfsReadOnlySource | NfsAppendSource;
export type NfsReaderProfile = NfsReadOnlyProfileV2 | NfsAppendProfileV3;
const v2Identity = /^nfs-node-v1:[0-9a-f]{64}$/;
const v3Identity = /^nfs-append-node-v1:([0-9a-f]{64}):[0-9a-f]{64}$/;
const sha = /^[0-9a-f]{64}$/;
export function parseNfsReaderProfile(raw: unknown): NfsReaderSource {
  return typeof raw === "object" &&
    raw !== null &&
    (raw as { version?: unknown }).version === 3
    ? parseNfsAppendProfile(raw)
    : parseNfsReadOnlyProfile(raw);
}
export function readerRoot(source: NfsReaderSource): string {
  return source.version === 3 ? source.readRoot : source.root;
}
export function verifyReaderMount(
  source: NfsReaderSource,
  table: string,
  mountId: string,
) {
  return source.version === 3
    ? verifyNfsAppendReaderMount(source, table, mountId)
    : verifyNfsMount(source, table, mountId);
}
export function readerWireProfile(source: NfsReaderSource): NfsReaderProfile {
  const base = {
    key: source.key,
    server: source.server,
    exportPath: source.exportPath,
    filesystemRoot: source.filesystemRoot,
    minor: source.minor,
    security: source.security,
    rootHandleSha256: source.rootHandleSha256,
    markerSha256: source.markerSha256,
  };
  return Object.freeze(
    source.version === 3
      ? {
          ...base,
          version: 3,
          kind: "nfs4-appendonly",
          markerHandleSha256: source.markerHandleSha256,
          stagingHandleSha256: source.stagingHandleSha256,
          uploadDirectory: source.uploadDirectory,
          uploadHandleSha256: source.uploadHandleSha256,
        }
      : { ...base, version: 2, kind: "nfs4-readonly" },
  );
}
export function readerParts(source: NfsReaderSource, input: unknown): string[] {
  const parts = canonicalNfsParts(input);
  if (source.version === 3 && parts.includes(NFS_APPEND_STAGING))
    throw Error("NFS source unavailable");
  return parts;
}
function appendIdentity(
  source: NfsAppendSource,
  type: "directory" | "file",
  fh: string,
  suffix: readonly (string | number)[],
) {
  if (!sha.test(fh)) throw Error("Invalid NFS identity");
  const prefix = "nfs-append-node-v1";
  const digest = createHash("sha256")
    .update(JSON.stringify([prefix, source.identity, type, fh, ...suffix]))
    .digest("hex");
  return `${prefix}:${fh}:${digest}`;
}
// Signed catalogue binding used by the DB-only writer admission as well.
export function nfsAppendDirectoryIdentity(
  profile: NfsAppendSource,
  handleSha256: string,
): string {
  return appendIdentity(profile, "directory", handleSha256, []);
}
export function deriveReaderIdentity(
  source: NfsReaderSource,
  metadata: NfsNodeMetadata,
): string {
  if (source.version === 2)
    return deriveNfsNodeIdentity(source.identity, metadata);
  return appendIdentity(
    source,
    metadata.type,
    metadata.handleSha256,
    nfsNodeMetadataSuffix(metadata),
  );
}
export function readerRootIdentity(source: NfsReaderSource): string {
  return source.version === 3
    ? nfsAppendDirectoryIdentity(source, source.rootHandleSha256)
    : nfsRootDirectoryIdentity(source);
}
export function validReaderIdentity(
  source: NfsReaderSource,
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    (source.version === 3 ? v3Identity : v2Identity).test(value)
  );
}
export function appendHandleFromIdentity(value: string): string {
  const m = v3Identity.exec(value);
  if (!m) throw Error("Invalid append reader node identity");
  return m[1];
}
export function protectedAppendHandle(
  source: NfsReaderSource,
  handle: string,
): boolean {
  return (
    source.version === 3 &&
    (handle === source.markerHandleSha256 ||
      handle === source.stagingHandleSha256)
  );
}
