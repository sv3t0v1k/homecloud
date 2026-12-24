import { createHash } from "node:crypto";
import {
  NFS_MARKER,
  type NfsMountSnapshot,
  type NfsNodeMetadata,
} from "./nfs-profile";
import {
  NFS_APPEND_STAGING,
  NFS_APPEND_UID,
  NFS_APPEND_GID,
  type NfsAppendSource,
} from "../nfs-append/nfs-append-profile";
import {
  parseNfsReaderProfile,
  readerRoot,
  readerParts,
  verifyReaderMount,
  deriveReaderIdentity,
  validReaderIdentity,
  protectedAppendHandle,
  appendHandleFromIdentity,
  type NfsReaderSource,
} from "./nfs-reader-profile";

// All methods may block on a hard NFS mount, including close. Only the child
// entrypoint is allowed to supply real filesystem IO; never call it in Nest.
export interface NfsDescriptorSnapshot
  extends NfsNodeMetadata, NfsMountSnapshot {
  // Native reader proves service ownership for the two v3 authority dirs.
  // Optional for v2 metadata fixtures; a missing field is refusal for v3.
  readonly uid?: number;
  readonly gid?: number;
}
export interface NfsWorkerIo {
  readMountInfo(): string;
  openRoot(root: string): number;
  openEntry(parent: number, key: string, directory: boolean): number;
  snapshot(fd: number): NfsDescriptorSnapshot;
  /** Optional v3 enumeration-only precheck. Native fd opens remain strict. */
  linkedFile?(parent: number, name: string): boolean;
  read(fd: number, offset: number, length: number): Buffer;
  entries(
    fd: number,
  ): Iterable<{ name: Buffer; kind: "file" | "directory" | "unsupported" }>;
  close(fd: number): void;
}
// Keep metadata/list replies on their original bound. Only a strictly
// bounded read may return base64 for up to 2 MiB of file content.
export const NFS_READ_LIMIT = 2 * 1024 * 1024;
export const NFS_METADATA_REPLY_LIMIT = 512 * 1024;
export const NFS_MAX_READ_REPLY_BYTES =
  Math.ceil(NFS_READ_LIMIT / 3) * 4 + 1024;
export function nfsReadReplyLimit(length: unknown): number | undefined {
  return typeof length === "number" &&
    Number.isSafeInteger(length) &&
    length > 0 &&
    length <= NFS_READ_LIMIT
    ? Math.ceil(length / 3) * 4 + 1024
    : undefined;
}
export const NFS_LIST_LIMIT = 256;
export const NFS_LIST_DIRECTORY_LIMIT = 50_000;
export type NfsListEntry = {
  name: string;
  kind: "file" | "directory";
  identity: string;
  size: string | null;
};
interface ResultBase {
  readonly sourceIdentity: string;
  readonly mountId: string;
}
export type NfsWorkerResult =
  | (ResultBase & { readonly op: "probe" })
  | (ResultBase & {
      readonly op: "inspect";
      readonly kind: "file" | "directory";
      readonly identity: string;
      readonly ancestors: readonly string[];
      readonly size: string;
      readonly mtime: string;
      readonly ctime: string;
    })
  | (ResultBase & {
      readonly op: "list";
      readonly identity: string;
      readonly ancestors: readonly string[];
      readonly directoryVersion: string;
      readonly entries: readonly NfsListEntry[];
      readonly nextOffset: number | null;
    })
  | (ResultBase & {
      readonly op: "read";
      readonly identity: string;
      readonly bytes: string;
    });

type ParsedRequest =
  | { source: NfsReaderSource; runtimeMountId: string; op: "probe" }
  | {
      source: NfsReaderSource;
      runtimeMountId: string;
      op: "inspect";
      parts: string[];
      kind: "file" | "directory";
    }
  | {
      source: NfsReaderSource;
      runtimeMountId: string;
      op: "list";
      parts: string[];
      expectedIdentity: string;
      expectedAncestors: string[];
      offset: number;
      directoryVersion: string | null;
    }
  | {
      source: NfsReaderSource;
      runtimeMountId: string;
      op: "read";
      parts: string[];
      expectedIdentity: string;
      expectedAncestors: string[];
      offset: number;
      length: number;
    };
function unavailable(): never {
  throw new Error("NFS source unavailable");
}
function parseRequest(input: unknown): ParsedRequest {
  if (!input || typeof input !== "object" || Array.isArray(input))
    unavailable();
  const r = input as Record<string, unknown>;
  const common = ["profile", "runtimeMountId", "op"];
  const extra =
    r.op === "probe"
      ? []
      : r.op === "inspect"
        ? ["parts", "kind"]
        : r.op === "list"
          ? [
              "parts",
              "expectedIdentity",
              "expectedAncestors",
              "offset",
              "directoryVersion",
            ]
          : r.op === "read"
            ? [
                "parts",
                "expectedIdentity",
                "expectedAncestors",
                "offset",
                "length",
              ]
            : undefined;
  if (
    !extra ||
    Object.keys(r).length !== common.length + extra.length ||
    ![...common, ...extra].every((name) => Object.hasOwn(r, name)) ||
    typeof r.runtimeMountId !== "string"
  )
    unavailable();
  const source = parseNfsReaderProfile(r.profile);
  const runtimeMountId = r.runtimeMountId;
  if (r.op === "probe") return { source, runtimeMountId, op: "probe" };
  const parts =
    r.op === "list" && Array.isArray(r.parts) && r.parts.length === 0
      ? []
      : readerParts(source, r.parts);
  if (r.op === "inspect") {
    if (r.kind !== "file" && r.kind !== "directory") unavailable();
    return { source, runtimeMountId, op: "inspect", parts, kind: r.kind };
  }
  if (r.op === "list") {
    if (
      !validReaderIdentity(source, r.expectedIdentity) ||
      !Array.isArray(r.expectedAncestors) ||
      r.expectedAncestors.length !== parts.length ||
      !r.expectedAncestors.every((id) => validReaderIdentity(source, id)) ||
      !Number.isSafeInteger(r.offset) ||
      typeof r.offset !== "number" ||
      r.offset < 0 ||
      r.offset >= NFS_LIST_DIRECTORY_LIMIT ||
      (r.offset === 0
        ? r.directoryVersion !== null
        : typeof r.directoryVersion !== "string" ||
          !/^[a-f0-9]{64}$/.test(r.directoryVersion))
    )
      unavailable();
    return {
      source,
      runtimeMountId,
      op: "list",
      parts,
      expectedIdentity: r.expectedIdentity,
      expectedAncestors: [...r.expectedAncestors] as string[],
      offset: r.offset,
      directoryVersion: r.directoryVersion as string | null,
    };
  }
  if (
    !validReaderIdentity(source, r.expectedIdentity) ||
    !Array.isArray(r.expectedAncestors) ||
    r.expectedAncestors.length !== parts.length ||
    !r.expectedAncestors.every((id) => validReaderIdentity(source, id)) ||
    typeof r.offset !== "number" ||
    typeof r.length !== "number" ||
    !Number.isSafeInteger(r.offset) ||
    !Number.isSafeInteger(r.length) ||
    r.offset < 0 ||
    r.length < 1 ||
    r.length > NFS_READ_LIMIT ||
    !Number.isSafeInteger(r.offset + r.length)
  )
    unavailable();
  return {
    source,
    runtimeMountId,
    op: "read",
    parts,
    expectedIdentity: r.expectedIdentity,
    expectedAncestors: [...r.expectedAncestors] as string[],
    offset: r.offset,
    length: r.length,
  };
}
function sameMount(a: NfsMountSnapshot, b: NfsMountSnapshot): boolean {
  return (
    a.mountId === b.mountId &&
    a.devMajor === b.devMajor &&
    a.devMinor === b.devMinor
  );
}
function sameChain(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}
function sha(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
interface Descriptor {
  readonly fd: number;
  readonly snapshot: NfsDescriptorSnapshot;
  readonly identity: string;
}
function inspectDescriptor(
  io: NfsWorkerIo,
  source: NfsReaderSource,
  mount: NfsMountSnapshot,
  fd: number,
  kind: "file" | "directory",
): Descriptor {
  const snapshot = io.snapshot(fd);
  if (!sameMount(snapshot, mount) || snapshot.type !== kind) unavailable();
  return {
    fd,
    snapshot,
    identity: deriveReaderIdentity(source, snapshot),
  };
}
function closeAll(io: NfsWorkerIo, fds: readonly number[]): void {
  let failed = false;
  for (let i = fds.length - 1; i >= 0; i--) {
    try {
      io.close(fds[i]);
    } catch {
      failed = true;
    }
  }
  if (failed) unavailable();
}
function verifyLiveMount(
  io: NfsWorkerIo,
  source: NfsReaderSource,
  mount: NfsMountSnapshot,
): void {
  if (
    !sameMount(
      verifyReaderMount(source, io.readMountInfo(), mount.mountId),
      mount,
    )
  )
    unavailable();
}
interface RootProof {
  readonly rootIdentity: string;
  readonly markerHandleSha256: string;
  readonly markerIdentity: string;
}
function readMarkerDescriptor(
  io: NfsWorkerIo,
  source: NfsReaderSource,
  mount: NfsMountSnapshot,
  fd: number,
): Descriptor {
  const before = inspectDescriptor(io, source, mount, fd, "file");
  const length = Number(before.snapshot.size);
  if (!Number.isSafeInteger(length) || length < 1 || length > 128)
    unavailable();
  const bytes = io.read(fd, 0, length);
  if (
    bytes.length !== length ||
    sha(bytes) !== source.markerSha256 ||
    inspectDescriptor(io, source, mount, fd, "file").identity !==
      before.identity
  )
    unavailable();
  return before;
}
function sameRootProof(a: RootProof, b: RootProof): boolean {
  return (
    a.rootIdentity === b.rootIdentity &&
    a.markerHandleSha256 === b.markerHandleSha256 &&
    a.markerIdentity === b.markerIdentity
  );
}
function verifyAppendAuthorityDirectories(
  io: NfsWorkerIo,
  source: NfsAppendSource,
  mount: NfsMountSnapshot,
  rootFd: number,
): void {
  for (const [name, fh, stage] of [
    [NFS_APPEND_STAGING, source.stagingHandleSha256, true],
    [source.uploadDirectory, source.uploadHandleSha256, false],
  ] as const) {
    const fd = io.openEntry(rootFd, name, true);
    try {
      const observed = inspectDescriptor(
        io,
        source,
        mount,
        fd,
        "directory",
      ).snapshot;
      if (
        observed.handleSha256 !== fh ||
        observed.uid !== NFS_APPEND_UID ||
        observed.gid !== NFS_APPEND_GID ||
        (stage
          ? (observed.mode & 0o7777) !== 0o700
          : (observed.mode & 0o022) !== 0)
      )
        unavailable();
    } finally {
      io.close(fd);
    }
  }
}
function verifyRoot(
  io: NfsWorkerIo,
  source: NfsReaderSource,
  mount: NfsMountSnapshot,
  rootFd: number,
): RootProof {
  verifyLiveMount(io, source, mount);
  const root = inspectDescriptor(io, source, mount, rootFd, "directory");
  if (root.snapshot.handleSha256 !== source.rootHandleSha256) unavailable();
  // V3 source authority includes its private stage and only approved target.
  // Never infer identity from their pathname or expose stage descendants.
  if (source.version === 3)
    verifyAppendAuthorityDirectories(io, source, mount, rootFd);
  // The marker is internal authority, never a path accepted by the user part parser.
  const markerFd = io.openEntry(rootFd, NFS_MARKER, false);
  let marker: Descriptor;
  try {
    marker = readMarkerDescriptor(io, source, mount, markerFd);
    if (
      source.version === 3 &&
      marker.snapshot.handleSha256 !== source.markerHandleSha256
    )
      unavailable();
    // A verified, pinned marker may no longer be reachable at its approved
    // name. Re-resolve the path, read and verify the same object and then
    // check the visible mapping again after that read.
    const freshFd = io.openEntry(rootFd, NFS_MARKER, false);
    try {
      const fresh = readMarkerDescriptor(io, source, mount, freshFd);
      if (
        fresh.identity !== marker.identity ||
        fresh.snapshot.handleSha256 !== marker.snapshot.handleSha256
      )
        unavailable();
      const visibleFd = io.openEntry(rootFd, NFS_MARKER, false);
      try {
        const visible = inspectDescriptor(io, source, mount, visibleFd, "file");
        if (
          visible.identity !== marker.identity ||
          visible.snapshot.handleSha256 !== marker.snapshot.handleSha256
        )
          unavailable();
      } finally {
        io.close(visibleFd);
      }
    } finally {
      io.close(freshFd);
    }
  } finally {
    io.close(markerFd);
  }
  // Marker proof can block: re-resolve both controlled directory names and
  // prove their current FH+ownership+mode again before any data is accepted.
  if (source.version === 3)
    verifyAppendAuthorityDirectories(io, source, mount, rootFd);
  if (
    inspectDescriptor(io, source, mount, rootFd, "directory").identity !==
    root.identity
  )
    unavailable();
  verifyLiveMount(io, source, mount);
  return {
    rootIdentity: root.identity,
    markerHandleSha256: marker.snapshot.handleSha256,
    markerIdentity: marker.identity,
  };
}
function withVisibleRoot<T>(
  io: NfsWorkerIo,
  source: NfsReaderSource,
  mount: NfsMountSnapshot,
  proof: RootProof,
  use: (freshRootFd: number) => T,
): T {
  verifyLiveMount(io, source, mount);
  // Mountinfo can retain an underlying NFS row when an ancestor is
  // overmounted. Only a fresh absolute open proves the currently visible root.
  const freshFd = io.openRoot(readerRoot(source));
  try {
    const fresh = inspectDescriptor(io, source, mount, freshFd, "directory");
    if (
      fresh.identity !== proof.rootIdentity ||
      fresh.snapshot.handleSha256 !== source.rootHandleSha256
    )
      unavailable();
    verifyLiveMount(io, source, mount);
    return use(freshFd);
  } finally {
    io.close(freshFd);
  }
}
function verifyFreshAuthority(
  io: NfsWorkerIo,
  source: NfsReaderSource,
  mount: NfsMountSnapshot,
  proof: RootProof,
  verifyRelative?: (freshRootFd: number) => void,
): void {
  withVisibleRoot(io, source, mount, proof, (freshRootFd) => {
    verifyRelative?.(freshRootFd);
    if (!sameRootProof(verifyRoot(io, source, mount, freshRootFd), proof))
      unavailable();
  });
  // Check visibility once more *after* the ordered chain and marker reads;
  // do not rely on a previously pinned absolute descriptor at the boundary.
  withVisibleRoot(io, source, mount, proof, () => undefined);
}
function openChain(
  io: NfsWorkerIo,
  source: NfsReaderSource,
  mount: NfsMountSnapshot,
  rootFd: number,
  parts: readonly string[],
  kind: "file" | "directory",
): Descriptor[] {
  const fds: number[] = [];
  const chain: Descriptor[] = [];
  let parent = rootFd;
  try {
    for (let i = 0; i < parts.length; i++) {
      const type = i < parts.length - 1 ? "directory" : kind;
      const fd = io.openEntry(parent, parts[i], type === "directory");
      fds.push(fd);
      const entry = inspectDescriptor(io, source, mount, fd, type);
      if (
        source.version === 3 &&
        (protectedAppendHandle(source, entry.snapshot.handleSha256) ||
          entry.snapshot.handleSha256 === source.rootHandleSha256 ||
          chain.some(
            (previous) =>
              previous.snapshot.handleSha256 === entry.snapshot.handleSha256,
          ))
      )
        unavailable();
      chain.push(entry);
      parent = fd;
    }
    return chain;
  } catch (error) {
    closeAll(io, fds);
    throw error;
  }
}
function verifyChain(
  io: NfsWorkerIo,
  source: NfsReaderSource,
  mount: NfsMountSnapshot,
  rootFd: number,
  parts: readonly string[],
  kind: "file" | "directory",
  chain: readonly Descriptor[],
): void {
  for (const entry of chain)
    if (
      inspectDescriptor(io, source, mount, entry.fd, entry.snapshot.type)
        .identity !== entry.identity
    )
      unavailable();
  // A descriptor proves an object, not its continued presence under the
  // original approved ancestry. Re-resolve every component from the root.
  const fresh = openChain(io, source, mount, rootFd, parts, kind);
  try {
    if (
      !sameChain(
        chain.map((entry) => entry.identity),
        fresh.map((entry) => entry.identity),
      )
    )
      unavailable();
  } finally {
    closeAll(
      io,
      fresh.map((entry) => entry.fd),
    );
  }
}
function directoryVersion(entry: Descriptor): string {
  return sha(
    Buffer.from(
      JSON.stringify([
        entry.identity,
        entry.snapshot.size,
        entry.snapshot.mtime,
        entry.snapshot.ctime,
      ]),
    ),
  );
}

function listDirectory(
  io: NfsWorkerIo,
  source: NfsReaderSource,
  mount: NfsMountSnapshot,
  request: Extract<ParsedRequest, { op: "list" }>,
  directory: Descriptor,
  ancestors: readonly string[],
  rootProof: RootProof,
): {
  directoryVersion: string;
  entries: NfsListEntry[];
  nextOffset: number | null;
} {
  const version = directoryVersion(directory);
  if (
    directory.identity !== request.expectedIdentity ||
    !sameChain(ancestors, request.expectedAncestors) ||
    (request.directoryVersion !== null && request.directoryVersion !== version)
  )
    unavailable();
  const entries: NfsListEntry[] = [];
  const names = new Set<string>();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let seen = 0,
    nextOffset: number | null = null;
  // Enumerate a bounded slice by raw ordinal (including skipped entries).
  // Continuations require unchanged directory metadata; never truncate a scan.
  for (const raw of io.entries(directory.fd)) {
    if (++seen > NFS_LIST_DIRECTORY_LIMIT) unavailable();
    if (seen <= request.offset) continue;
    if (seen > request.offset + NFS_LIST_LIMIT) {
      nextOffset = request.offset + NFS_LIST_LIMIT;
      break;
    }
    if (!Buffer.isBuffer(raw.name) || raw.name.length > 255) unavailable();
    const name = decoder.decode(raw.name);
    if (
      name === NFS_MARKER ||
      raw.kind === "unsupported" ||
      (source.version === 3 && name === NFS_APPEND_STAGING)
    )
      continue;
    readerParts(source, [...request.parts, name]);
    if (
      source.version === 3 &&
      raw.kind === "file" &&
      io.linkedFile?.(directory.fd, name)
    )
      continue;
    if (names.has(name)) unavailable();
    names.add(name);
    const fd = io.openEntry(directory.fd, name, raw.kind === "directory");
    try {
      if (source.version === 3) {
        const observed = io.snapshot(fd);
        if (!sameMount(observed, mount) || observed.type !== raw.kind)
          unavailable();
        if (
          protectedAppendHandle(source, observed.handleSha256) ||
          observed.handleSha256 === source.rootHandleSha256 ||
          observed.handleSha256 === directory.snapshot.handleSha256 ||
          ancestors.some(
            (id) => appendHandleFromIdentity(id) === observed.handleSha256,
          ) ||
          (observed.type === "file" && observed.nlink !== 1)
        )
          continue;
      }
      const item = inspectDescriptor(io, source, mount, fd, raw.kind);
      if (item.snapshot.handleSha256 === rootProof.markerHandleSha256)
        unavailable();
      const size = raw.kind === "file" ? item.snapshot.size : null;
      entries.push({ name, kind: raw.kind, identity: item.identity, size });
      // Re-resolve the exact directory entry, not only the still-open FD.
      const fresh = io.openEntry(directory.fd, name, raw.kind === "directory");
      try {
        const observed = inspectDescriptor(io, source, mount, fresh, raw.kind);
        if (
          observed.identity !== item.identity ||
          observed.snapshot.handleSha256 === rootProof.markerHandleSha256
        )
          unavailable();
      } finally {
        io.close(fresh);
      }
    } finally {
      io.close(fd);
    }
  }
  if (
    seen < request.offset ||
    directoryVersion(
      inspectDescriptor(io, source, mount, directory.fd, "directory"),
    ) !== version
  )
    unavailable();
  return { directoryVersion: version, entries, nextOffset };
}

function run(input: unknown, io: NfsWorkerIo): NfsWorkerResult {
  const request = parseRequest(input);
  const { source } = request;
  const mount = verifyReaderMount(
    source,
    io.readMountInfo(),
    request.runtimeMountId,
  );
  const resultBase = {
    sourceIdentity: source.identity,
    mountId: mount.mountId,
  };
  const rootFd = io.openRoot(readerRoot(source));
  try {
    const rootProof = verifyRoot(io, source, mount, rootFd);
    if (request.op === "probe") {
      verifyFreshAuthority(io, source, mount, rootProof);
      return { ...resultBase, op: "probe" };
    }
    const kind =
      request.op === "read"
        ? "file"
        : request.op === "list"
          ? "directory"
          : request.kind;
    const chain = openChain(io, source, mount, rootFd, request.parts, kind);
    try {
      if (
        chain.some(
          (entry) =>
            entry.snapshot.handleSha256 === rootProof.markerHandleSha256,
        )
      )
        unavailable();
      const leaf =
        chain[chain.length - 1] ??
        inspectDescriptor(io, source, mount, rootFd, "directory");
      const ancestors =
        request.parts.length === 0
          ? []
          : [
              rootProof.rootIdentity,
              ...chain.slice(0, -1).map((entry) => entry.identity),
            ];
      let result: NfsWorkerResult;
      if (request.op === "inspect")
        result = {
          ...resultBase,
          op: "inspect",
          kind,
          identity: leaf.identity,
          ancestors,
          size: leaf.snapshot.size,
          mtime: leaf.snapshot.mtime,
          ctime: leaf.snapshot.ctime,
        };
      else if (request.op === "list") {
        result = {
          ...resultBase,
          op: "list",
          identity: leaf.identity,
          ancestors,
          ...listDirectory(
            io,
            source,
            mount,
            request,
            leaf,
            ancestors,
            rootProof,
          ),
        };
      } else {
        if (
          leaf.identity !== request.expectedIdentity ||
          !sameChain(ancestors, request.expectedAncestors) ||
          BigInt(request.offset) + BigInt(request.length) >
            BigInt(leaf.snapshot.size)
        )
          unavailable();
        const bytes = io.read(leaf.fd, request.offset, request.length);
        if (bytes.length !== request.length) unavailable();
        result = {
          ...resultBase,
          op: "read",
          identity: leaf.identity,
          bytes: bytes.toString("base64"),
        };
      }
      verifyFreshAuthority(io, source, mount, rootProof, (freshRootFd) => {
        verifyChain(io, source, mount, freshRootFd, request.parts, kind, chain);
        if (result.op === "list") {
          // A stable directory identity is not a stable listing. Prove the
          // final directory version on the newly resolved visible path too.
          const fresh = openChain(
            io,
            source,
            mount,
            freshRootFd,
            request.parts,
            "directory",
          );
          try {
            const directory =
              fresh.at(-1) ??
              inspectDescriptor(io, source, mount, freshRootFd, "directory");
            if (
              !sameChain(
                chain.map((entry) => entry.identity),
                fresh.map((entry) => entry.identity),
              ) ||
              fresh.some(
                (entry) =>
                  entry.snapshot.handleSha256 === rootProof.markerHandleSha256,
              ) ||
              directory.identity !== result.identity ||
              directoryVersion(directory) !== result.directoryVersion ||
              directoryVersion(
                inspectDescriptor(io, source, mount, leaf.fd, "directory"),
              ) !== result.directoryVersion
            )
              unavailable();
          } finally {
            closeAll(
              io,
              fresh.map((entry) => entry.fd),
            );
          }
        }
      });
      return result;
    } finally {
      closeAll(
        io,
        chain.map((entry) => entry.fd),
      );
    }
  } finally {
    io.close(rootFd);
  }
}
export function executeNfsWorkerRequest(
  request: unknown,
  io: NfsWorkerIo,
): NfsWorkerResult {
  // A rejected source never discloses paths, remote metadata or errno details.
  try {
    return run(request, io);
  } catch {
    unavailable();
  }
}
