import {
  canonicalNfsParts,
  parseNfsReadOnlyProfile,
  type NfsReadOnlyProfileV2,
  type NfsReadOnlySource,
} from "./nfs-profile";
import { NfsWorkerError, NfsWorkerSupervisor } from "./nfs-supervisor";
import { NFS_READ_LIMIT, type NfsWorkerResult } from "./nfs-worker-core";

type Transport = Pick<NfsWorkerSupervisor, "run">;
type Probe = Extract<NfsWorkerResult, { op: "probe" }>;
type Inspection = Extract<NfsWorkerResult, { op: "inspect" }>;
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
  private async request(
    op: "probe" | "inspect" | "read",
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
    if (!Buffer.isBuffer(buffer) || buffer.length > 512 * 1024) badReply();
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
