import { createHash } from "node:crypto";
import {
  canonicalNfsParts,
  deriveNfsNodeIdentity,
  NFS_MARKER,
  parseNfsReadOnlyProfile,
  verifyNfsMount,
  type NfsMountSnapshot,
  type NfsNodeMetadata,
  type NfsReadOnlySource,
} from "./nfs-profile";

// All methods may block on a hard NFS mount, including close. Only the child
// entrypoint is allowed to supply real filesystem IO; never call it in Nest.
export interface NfsDescriptorSnapshot
  extends NfsNodeMetadata, NfsMountSnapshot {}
export interface NfsWorkerIo {
  readMountInfo(): string;
  openRoot(root: string): number;
  openEntry(parent: number, key: string, directory: boolean): number;
  snapshot(fd: number): NfsDescriptorSnapshot;
  read(fd: number, offset: number, length: number): Buffer;
  close(fd: number): void;
}
export const NFS_READ_LIMIT = 128 * 1024;
const nodeId = /^nfs-node-v1:[0-9a-f]{64}$/;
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
      readonly op: "read";
      readonly identity: string;
      readonly bytes: string;
    });

type ParsedRequest =
  | { source: NfsReadOnlySource; runtimeMountId: string; op: "probe" }
  | {
      source: NfsReadOnlySource;
      runtimeMountId: string;
      op: "inspect";
      parts: string[];
      kind: "file" | "directory";
    }
  | {
      source: NfsReadOnlySource;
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
function isNodeId(value: unknown): value is string {
  return typeof value === "string" && nodeId.test(value);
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
  const source = parseNfsReadOnlyProfile(r.profile);
  const runtimeMountId = r.runtimeMountId;
  if (r.op === "probe") return { source, runtimeMountId, op: "probe" };
  const parts = canonicalNfsParts(r.parts);
  if (r.op === "inspect") {
    if (r.kind !== "file" && r.kind !== "directory") unavailable();
    return { source, runtimeMountId, op: "inspect", parts, kind: r.kind };
  }
  if (
    !isNodeId(r.expectedIdentity) ||
    !Array.isArray(r.expectedAncestors) ||
    r.expectedAncestors.length !== parts.length ||
    !r.expectedAncestors.every(isNodeId) ||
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
  source: NfsReadOnlySource,
  mount: NfsMountSnapshot,
  fd: number,
  kind: "file" | "directory",
): Descriptor {
  const snapshot = io.snapshot(fd);
  if (!sameMount(snapshot, mount) || snapshot.type !== kind) unavailable();
  return {
    fd,
    snapshot,
    identity: deriveNfsNodeIdentity(source.identity, snapshot),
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
  source: NfsReadOnlySource,
  mount: NfsMountSnapshot,
): void {
  if (
    !sameMount(verifyNfsMount(source, io.readMountInfo(), mount.mountId), mount)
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
  source: NfsReadOnlySource,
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
function verifyRoot(
  io: NfsWorkerIo,
  source: NfsReadOnlySource,
  mount: NfsMountSnapshot,
  rootFd: number,
): RootProof {
  verifyLiveMount(io, source, mount);
  const root = inspectDescriptor(io, source, mount, rootFd, "directory");
  if (root.snapshot.handleSha256 !== source.rootHandleSha256) unavailable();
  // The marker is internal authority, never a path accepted by the user part parser.
  const markerFd = io.openEntry(rootFd, NFS_MARKER, false);
  let marker: Descriptor;
  try {
    marker = readMarkerDescriptor(io, source, mount, markerFd);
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
  source: NfsReadOnlySource,
  mount: NfsMountSnapshot,
  proof: RootProof,
  use: (freshRootFd: number) => T,
): T {
  verifyLiveMount(io, source, mount);
  // Mountinfo can retain an underlying NFS row when an ancestor is
  // overmounted. Only a fresh absolute open proves the currently visible root.
  const freshFd = io.openRoot(source.root);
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
  source: NfsReadOnlySource,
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
  source: NfsReadOnlySource,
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
      chain.push(inspectDescriptor(io, source, mount, fd, type));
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
  source: NfsReadOnlySource,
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
function run(input: unknown, io: NfsWorkerIo): NfsWorkerResult {
  const request = parseRequest(input);
  const { source } = request;
  const mount = verifyNfsMount(
    source,
    io.readMountInfo(),
    request.runtimeMountId,
  );
  const resultBase = {
    sourceIdentity: source.identity,
    mountId: mount.mountId,
  };
  const rootFd = io.openRoot(source.root);
  try {
    const rootProof = verifyRoot(io, source, mount, rootFd);
    if (request.op === "probe") {
      verifyFreshAuthority(io, source, mount, rootProof);
      return { ...resultBase, op: "probe" };
    }
    const kind = request.op === "read" ? "file" : request.kind;
    const chain = openChain(io, source, mount, rootFd, request.parts, kind);
    try {
      // A server-side alias can expose the same marker handle with a single
      // link and an ordinary name. The reserved path alone is insufficient.
      if (
        chain.some(
          (entry) =>
            entry.snapshot.handleSha256 === rootProof.markerHandleSha256,
        )
      )
        unavailable();
      const leaf = chain[chain.length - 1];
      const ancestors = [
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
      else {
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
