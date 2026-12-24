import {
  canonicalNfsParts,
  nfsRootDirectoryIdentity,
  parseNfsReadOnlyProfile,
  type NfsReadOnlyProfileV2,
  type NfsReadOnlySource,
} from "./nfs-profile";
import { NfsWorkerError, NfsWorkerSupervisor } from "./nfs-supervisor";
import {
  NFS_READ_LIMIT,
  NFS_METADATA_REPLY_LIMIT,
  nfsReadReplyLimit,
  NFS_LIST_LIMIT,
  NFS_LIST_DIRECTORY_LIMIT,
  type NfsListEntry,
  type NfsWorkerResult,
} from "./nfs-worker-core";

type Transport = Pick<NfsWorkerSupervisor, "run">;
type Probe = Extract<NfsWorkerResult, { op: "probe" }>;
type Inspection = Extract<NfsWorkerResult, { op: "inspect" }>;
type Listing = Extract<NfsWorkerResult, { op: "list" }>;
const sharedSupervisor = new NfsWorkerSupervisor();
const nodeId = /^nfs-node-v1:[0-9a-f]{64}$/;
const time = /^(-?[1-9][0-9]{0,18}|0):(?:0|[1-9][0-9]{0,8})$/;
function badReply(): never {
  throw new NfsWorkerError("NFS_FAILED", "NFS worker failed");
}
function validNodeId(value: unknown): value is string {
  return typeof value === "string" && nodeId.test(value);
}
function validSize(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^(0|[1-9][0-9]{0,19})$/.test(value) &&
    BigInt(value) <= 0xffffffffffffffffn
  );
}
function validTime(value: unknown): value is string {
  return typeof value === "string" && time.test(value);
}
function validAncestors(value: unknown, length: number): value is string[] {
  return (
    Array.isArray(value) && value.length === length && value.every(validNodeId)
  );
}
function wireProfile(source: NfsReadOnlySource): NfsReadOnlyProfileV2 {
  return Object.freeze({
    version: source.version,
    kind: source.kind,
    key: source.key,
    server: source.server,
    exportPath: source.exportPath,
    filesystemRoot: source.filesystemRoot,
    minor: source.minor,
    security: source.security,
    rootHandleSha256: source.rootHandleSha256,
    markerSha256: source.markerSha256,
  });
}

// Internal client for future signed enrollment/ACL adapter; deliberately not a
// Nest provider or a route. The default SINGLE shared supervisor enforces its
// global bound even across independently constructed library clients.
export class NfsReadOnlyWorkerClient {
  private readonly source: NfsReadOnlySource;
  private readonly profile: NfsReadOnlyProfileV2;
  constructor(
    profile: unknown,
    private readonly runtimeMountId: string,
    private readonly transport: Transport = sharedSupervisor,
  ) {
    this.source = parseNfsReadOnlyProfile(profile);
    this.profile = wireProfile(this.source);
    if (
      typeof runtimeMountId !== "string" ||
      !/^([1-9][0-9]{0,19})$/.test(runtimeMountId) ||
      BigInt(runtimeMountId) > 0xffffffffffffffffn
    )
      throw new Error("Invalid NFS runtime mount");
  }
  get sourceIdentity(): string {
    return this.source.identity;
  }
  get rootIdentity(): string {
    return nfsRootDirectoryIdentity(this.source);
  }
  private async request(
    op: "probe" | "inspect" | "read" | "list",
    fields: Record<string, unknown>,
    responseFields: readonly string[],
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const buffer = await this.transport.run(
      this.source.key,
      {
        profile: this.profile,
        runtimeMountId: this.runtimeMountId,
        op,
        ...fields,
      },
      signal,
    );
    const replyLimit =
      op === "read"
        ? nfsReadReplyLimit(fields.length)
        : NFS_METADATA_REPLY_LIMIT;
    if (
      replyLimit === undefined ||
      !Buffer.isBuffer(buffer) ||
      buffer.length > replyLimit
    )
      badReply();
    let value: unknown;
    try {
      value = JSON.parse(buffer.toString("utf8"));
    } catch {
      badReply();
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) badReply();
    const r = value as Record<string, unknown>;
    const keys = ["sourceIdentity", "mountId", "op", ...responseFields];
    if (
      Object.keys(r).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(r, key)) ||
      r.op !== op ||
      r.sourceIdentity !== this.source.identity ||
      r.mountId !== this.runtimeMountId
    )
      badReply();
    return r;
  }
  async probe(signal?: AbortSignal): Promise<Probe> {
    await this.request("probe", {}, [], signal);
    return {
      op: "probe",
      sourceIdentity: this.source.identity,
      mountId: this.runtimeMountId,
    };
  }
  async inspect(
    parts: readonly string[],
    kind: "file" | "directory",
    signal?: AbortSignal,
  ): Promise<Inspection> {
    const key = canonicalNfsParts(parts);
    if (kind !== "file" && kind !== "directory")
      throw new Error("Invalid NFS kind");
    const r = await this.request(
      "inspect",
      { parts: key, kind },
      ["kind", "identity", "ancestors", "size", "mtime", "ctime"],
      signal,
    );
    if (
      r.kind !== kind ||
      !validNodeId(r.identity) ||
      !validAncestors(r.ancestors, key.length) ||
      !validSize(r.size) ||
      !validTime(r.mtime) ||
      !validTime(r.ctime)
    )
      badReply();
    return {
      op: "inspect",
      sourceIdentity: this.source.identity,
      mountId: this.runtimeMountId,
      kind,
      identity: r.identity,
      ancestors: Object.freeze([...r.ancestors]),
      size: r.size,
      mtime: r.mtime,
      ctime: r.ctime,
    };
  }
  async list(
    parts: readonly string[],
    expectedIdentity: string,
    expectedAncestors: readonly string[],
    offset: number,
    directoryVersion: string | null,
    signal?: AbortSignal,
  ): Promise<Listing> {
    const key = parts.length ? canonicalNfsParts(parts) : [];
    if (
      !validNodeId(expectedIdentity) ||
      !validAncestors(expectedAncestors, key.length) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= NFS_LIST_DIRECTORY_LIMIT ||
      (offset === 0
        ? directoryVersion !== null
        : typeof directoryVersion !== "string" ||
          !/^[a-f0-9]{64}$/.test(directoryVersion))
    )
      throw new Error("Invalid NFS listing binding");
    const r = await this.request(
      "list",
      {
        parts: key,
        expectedIdentity,
        expectedAncestors: [...expectedAncestors],
        offset,
        directoryVersion,
      },
      ["identity", "ancestors", "directoryVersion", "entries", "nextOffset"],
      signal,
    );
    if (
      r.identity !== expectedIdentity ||
      !validAncestors(r.ancestors, key.length) ||
      !r.ancestors.every((id, i) => id === expectedAncestors[i]) ||
      typeof r.directoryVersion !== "string" ||
      !/^[a-f0-9]{64}$/.test(r.directoryVersion) ||
      (directoryVersion !== null && r.directoryVersion !== directoryVersion) ||
      (r.nextOffset !== null &&
        (r.nextOffset !== offset + NFS_LIST_LIMIT ||
          r.nextOffset >= NFS_LIST_DIRECTORY_LIMIT)) ||
      !Array.isArray(r.entries) ||
      r.entries.length > NFS_LIST_LIMIT
    )
      badReply();
    const names = new Set<string>();
    const entries: NfsListEntry[] = [];
    for (const value of r.entries as unknown[]) {
      if (!value || typeof value !== "object" || Array.isArray(value))
        badReply();
      const item = value as Record<string, unknown>;
      if (
        Object.keys(item).length !== 4 ||
        !["name", "kind", "identity", "size"].every((k) =>
          Object.hasOwn(item, k),
        ) ||
        typeof item.name !== "string" ||
        names.has(item.name) ||
        (item.kind !== "file" && item.kind !== "directory") ||
        !validNodeId(item.identity) ||
        (item.kind === "file" ? !validSize(item.size) : item.size !== null)
      )
        badReply();
      canonicalNfsParts([...key, item.name]);
      names.add(item.name);
      entries.push({
        name: item.name,
        kind: item.kind,
        identity: item.identity,
        size: item.size as string | null,
      });
    }
    return {
      op: "list",
      sourceIdentity: this.source.identity,
      mountId: this.runtimeMountId,
      identity: expectedIdentity,
      ancestors: Object.freeze([...expectedAncestors]),
      directoryVersion: r.directoryVersion,
      entries,
      nextOffset: r.nextOffset as number | null,
    };
  }
  async read(
    parts: readonly string[],
    expectedIdentity: string,
    expectedAncestors: readonly string[],
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const key = canonicalNfsParts(parts);
    if (
      !validNodeId(expectedIdentity) ||
      !validAncestors(expectedAncestors, key.length) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 1 ||
      length > NFS_READ_LIMIT ||
      !Number.isSafeInteger(offset + length)
    )
      throw new Error("Invalid NFS range or identity");
    const r = await this.request(
      "read",
      {
        parts: key,
        expectedIdentity,
        expectedAncestors: [...expectedAncestors],
        offset,
        length,
      },
      ["identity", "bytes"],
      signal,
    );
    if (
      r.identity !== expectedIdentity ||
      typeof r.bytes !== "string" ||
      r.bytes.length !== Math.ceil(length / 3) * 4
    )
      badReply();
    const bytes = Buffer.from(r.bytes, "base64");
    if (bytes.length !== length || bytes.toString("base64") !== r.bytes)
      badReply();
    return bytes;
  }
}
