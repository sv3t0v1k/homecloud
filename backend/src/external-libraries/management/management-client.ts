import { createHash, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { request } from "node:https";
import { checkServerIdentity } from "node:tls";
import { isIP } from "node:net";
import { ServiceUnavailableException } from "@nestjs/common";
import {
  collectExternalUpload,
  externalUploadMaxBytes,
} from "../library-publish-stream";
import type {
  AuthorityReceipt,
  AuthorityRequest,
  ManagementBindingCandidate,
  ManagementBindingContext,
  VerifiedManagementCapability,
} from "./management-admission";

const maintenanceRoot = "/run/homecloud/maintenance";
export const MANAGEMENT_PROFILE_ROOT = maintenanceRoot + "/library-management";
const linuxOPath = 0x200000; // Linux O_PATH, only invoked after platform check.
const hash = /^[0-9a-f]{64}$/;
const sourcePattern = /^(?:nfs-v1:)?[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const native =
  /^native-v1:(?:0|[1-9][0-9]{0,20}):(?:0|[1-9][0-9]{0,20}):[1-9][0-9]{0,20}:[1-9][0-9]{0,24}$/;
const wireLimit = 64 * 1024;
const batchLimit = 128;
const maxProfileBytes = 32 * 1024;

/** Linux stat dev encoding (glibc major/minor), independent of native
 * authority identity; never apply to remote NFS client inode numbers. */
export function localRegisteredNativeRoot(binding: {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
}): string {
  const dev = BigInt.asUintN(64, binding.dev);
  const major =
    ((dev & 0x00000000000fff00n) >> 8n) | ((dev & 0xfffff00000000000n) >> 32n);
  const minor = (dev & 0xffn) | ((dev & 0x00000ffffff00000n) >> 12n);
  return `native-v1:${major}:${minor}:${BigInt.asUintN(64, binding.ino)}:${binding.birthtimeNs}`;
}
export interface ManagementProfile {
  readonly sourceIdentity: string;
  readonly host: string;
  readonly port: number;
  readonly serverCertificateSha256: string;
}
export interface ManagementTlsMaterial {
  readonly ca: Buffer;
  readonly certificate: Buffer;
  readonly key: Buffer;
}
const unavailable = () =>
  new ServiceUnavailableException({
    code: "LIBRARY_AUTHORITY_UNAVAILABLE",
    message: "Management authority unavailable",
  });
function exact(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}
function members(raw: string): number {
  let n = 0;
  for (const token of raw.matchAll(/"(?:\\.|[^"\\])*"\s*(:)?/g))
    if (token[1]) n++;
  return n;
}
export function privateAuthorityAddress(value: unknown): value is string {
  if (typeof value !== "string" || isIP(value) !== 4) return false;
  const [a, b] = value.split(".").map(Number);
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168)
  );
}
function profileOf(value: unknown): ManagementProfile {
  if (
    !exact(value, [
      "sourceIdentity",
      "host",
      "port",
      "serverCertificateSha256",
    ]) ||
    typeof value.sourceIdentity !== "string" ||
    !sourcePattern.test(value.sourceIdentity) ||
    !privateAuthorityAddress(value.host) ||
    typeof value.port !== "number" ||
    !Number.isInteger(value.port) ||
    value.port < 1024 ||
    value.port > 65535 ||
    typeof value.serverCertificateSha256 !== "string" ||
    !hash.test(value.serverCertificateSha256)
  )
    throw unavailable();
  return Object.freeze({
    sourceIdentity: value.sourceIdentity,
    host: value.host,
    port: value.port,
    serverCertificateSha256: value.serverCertificateSha256,
  });
}
export function parseManagementProfiles(raw: string): ManagementProfile[] {
  try {
    if (Buffer.byteLength(raw) > maxProfileBytes) throw unavailable();
    const value: unknown = JSON.parse(raw);
    if (
      !exact(value, ["version", "sources"]) ||
      value.version !== 1 ||
      !Array.isArray(value.sources) ||
      value.sources.length > 16 ||
      members(raw) !== 2 + value.sources.length * 4
    )
      throw unavailable();
    const sources = value.sources.map(profileOf);
    if (
      new Set(sources.map((x) => x.sourceIdentity)).size !== sources.length ||
      new Set(sources.map((x) => x.host + ":" + x.port)).size !== sources.length
    )
      throw unavailable();
    return sources;
  } catch {
    throw unavailable();
  }
}
function mountId(fd: number): string {
  const match = /^mnt_id:\s+([1-9][0-9]*)$/m.exec(
    readFileSync("/proc/self/fdinfo/" + fd, "utf8"),
  );
  if (!match) throw unavailable();
  return match[1]!;
}
function readFixed(
  directory: number,
  base: string,
  mount: string,
  limit: number,
  secret = false,
): Buffer {
  // All names are internal fixed literals or a SHA-derived basename.
  if (
    !/^(?:profiles\.json|[0-9a-f]{64}\.(?:ca\.pem|client\.pem|client\.key))$/.test(
      base,
    )
  )
    throw unavailable();
  const fd = openSync(
    "/proc/self/fd/" + directory + "/" + base,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = fstatSync(fd, { bigint: true });
    if (
      !before.isFile() ||
      before.uid !== 0n ||
      before.nlink !== 1n ||
      (before.mode & 0o022n) !== 0n ||
      (secret && (before.mode & 0o007n) !== 0n) ||
      before.size <= 0n ||
      before.size > BigInt(limit) ||
      mountId(fd) !== mount
    )
      throw unavailable();
    const data = Buffer.alloc(Number(before.size));
    let done = 0;
    while (done < data.length) {
      const count = readSync(fd, data, done, data.length - done, done);
      if (!count) throw unavailable();
      done += count;
    }
    const more = Buffer.alloc(1);
    if (readSync(fd, more, 0, 1, done) !== 0) throw unavailable();
    const after = fstatSync(fd, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs
    )
      throw unavailable();
    return data;
  } finally {
    closeSync(fd);
  }
}
/** No env overrides and no default endpoints. Missing/invalid host mount is
 * indistinguishable from unavailable, so old installations stay dormant. */
export class ManagementProfileRegistry {
  find(sourceIdentity: string): ManagementAuthorityClient | undefined {
    if (!sourcePattern.test(sourceIdentity) || process.platform !== "linux")
      return undefined;
    let parent: number | undefined, directory: number | undefined;
    try {
      // The installed signed maintenance bind is deliberately 0711. O_PATH
      // pins this traverse-only parent without granting its listing access.
      // No new Docker mount is required; absence on old installations is safe.
      parent = openSync(
        maintenanceRoot,
        linuxOPath | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      const parentInfo = fstatSync(parent, { bigint: true });
      if (
        !parentInfo.isDirectory() ||
        parentInfo.uid !== 0n ||
        parentInfo.gid !== 0n ||
        (parentInfo.mode & 0o7777n) !== 0o711n
      )
        return undefined;
      const mount = mountId(parent);
      const table = readFileSync("/proc/self/mountinfo", "utf8");
      const lines = table
        .split("\n")
        .map((line) => line.split(" "))
        .filter((parts) => parts[4] === maintenanceRoot);
      if (
        lines.length !== 1 ||
        lines[0]![0] !== mount ||
        !lines[0]![5]?.split(",").includes("ro")
      )
        return undefined;
      directory = openSync(
        "/proc/self/fd/" + parent + "/library-management",
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      const info = fstatSync(directory, { bigint: true });
      if (
        !info.isDirectory() ||
        info.uid !== 0n ||
        info.gid !== 65533n ||
        (info.mode & 0o7777n) !== 0o550n ||
        mountId(directory) !== mount
      )
        return undefined;
      const profile = parseManagementProfiles(
        readFixed(directory, "profiles.json", mount, maxProfileBytes).toString(
          "utf8",
        ),
      ).find((p) => p.sourceIdentity === sourceIdentity);
      if (!profile) return undefined;
      const stem = createHash("sha256").update(sourceIdentity).digest("hex");
      return new ManagementAuthorityClient(profile, {
        ca: readFixed(directory, stem + ".ca.pem", mount, wireLimit),
        certificate: readFixed(
          directory,
          stem + ".client.pem",
          mount,
          wireLimit,
        ),
        key: readFixed(directory, stem + ".client.key", mount, wireLimit, true),
      });
    } catch {
      return undefined;
    } finally {
      if (directory !== undefined) closeSync(directory);
      if (parent !== undefined) closeSync(parent);
    }
  }
}
function candidateKey(path: readonly string[], kind: string, identity: string) {
  return JSON.stringify([path, kind, identity]);
}
function validCandidate(x: ManagementBindingCandidate) {
  return (
    x &&
    Array.isArray(x.path) &&
    x.path.length <= 64 &&
    x.path.every(
      (p) =>
        typeof p === "string" &&
        Buffer.byteLength(p) > 0 &&
        Buffer.byteLength(p) <= 255 &&
        p !== "." &&
        p !== ".." &&
        !p.startsWith(".homecloud") &&
        !p.startsWith(".hc-") &&
        Array.from(p).every(
          (c) =>
            c !== "/" &&
            c !== "\\" &&
            c.charCodeAt(0) >= 32 &&
            c.charCodeAt(0) !== 127,
        ),
    ) &&
    (x.kind === "folder" || x.kind === "file") &&
    typeof x.catalogueIdentity === "string" &&
    x.catalogueIdentity.length > 0 &&
    x.catalogueIdentity.length <= 240 &&
    (x.path.length > 0 || x.kind === "folder")
  );
}
/** One narrowly pinned source. All HTTP paths are constant or a validated
 * operation UUID. No DNS, proxy, redirects, dynamic URL, retries or logging. */
export type CaptureReceipt = {
  operationId: string;
  state:
    | "missing"
    | "receiving"
    | "captured"
    | "cancelled"
    | "blocked"
    | "busy"
    | "conflict"
    | "rejected"
    | "verifying"
    | "allocating"
    | "pending"
    | "committing"
    | "finished";
  offset: number;
  identity: string | null;
};
export class ManagementAuthorityClient {
  readonly profile: ManagementProfile;
  readonly #credentials: ManagementTlsMaterial;
  readonly fingerprint: string;
  constructor(profile: ManagementProfile, material: ManagementTlsMaterial) {
    this.profile = profileOf(profile);
    if (
      !Buffer.isBuffer(material.ca) ||
      !Buffer.isBuffer(material.certificate) ||
      !Buffer.isBuffer(material.key) ||
      [material.ca, material.certificate, material.key].some(
        (x) => !x.length || x.length > wireLimit,
      )
    )
      throw unavailable();
    this.#credentials = {
      ca: Buffer.from(material.ca),
      certificate: Buffer.from(material.certificate),
      key: Buffer.from(material.key),
    };
    this.fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          this.profile,
          ...[material.ca, material.certificate, material.key].map((x) =>
            createHash("sha256").update(x).digest("hex"),
          ),
        ]),
      )
      .digest("hex");
  }
  private async wire(
    path: string,
    body: unknown | undefined,
    signal: AbortSignal,
    stream?: { body: AsyncIterable<unknown>; bytes: number; sha256: string },
  ): Promise<string> {
    try {
      signal.throwIfAborted();
      const data =
        body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      if (data && data.length > wireLimit) throw unavailable();
      if (
        stream &&
        (!data ||
          !["/v1/replace", "/v1/capture-chunk"].includes(path) ||
          !Number.isSafeInteger(stream.bytes) ||
          stream.bytes < 0 ||
          stream.bytes > externalUploadMaxBytes ||
          !hash.test(stream.sha256))
      )
        throw unavailable();
      const frame = stream ? Buffer.alloc(4) : undefined;
      if (frame) frame.writeUInt32BE(data!.length);
      return await new Promise<string>((resolve, reject) => {
        const failure = () => reject(unavailable());
        let transfer = Promise.resolve();
        const req = request(
          {
            protocol: "https:",
            hostname: this.profile.host,
            port: this.profile.port,
            path,
            method: data ? "POST" : "GET",
            family: 4,
            agent: false,
            servername: "", // literal IP; normal IP SAN verification below
            minVersion: "TLSv1.3",
            maxVersion: "TLSv1.3",
            rejectUnauthorized: true,
            ca: this.#credentials.ca,
            cert: this.#credentials.certificate,
            key: this.#credentials.key,
            checkServerIdentity: (_host, cert) => {
              const normal = checkServerIdentity(this.profile.host, cert);
              if (normal) return normal;
              const pin = Buffer.from(
                this.profile.serverCertificateSha256,
                "hex",
              );
              const digest =
                cert.raw && createHash("sha256").update(cert.raw).digest();
              return digest && timingSafeEqual(pin, digest)
                ? undefined
                : new Error("Unverified authority certificate");
            },
            headers: data
              ? {
                  "Content-Type": stream
                    ? "application/octet-stream"
                    : "application/json",
                  "Content-Length": String(
                    data.length + (stream ? 4 + stream.bytes : 0),
                  ),
                  Connection: "close",
                }
              : { Connection: "close" },
            signal,
          },
          (res) => {
            const length = res.headers["content-length"];
            if (
              res.statusCode !== 200 ||
              res.headers["content-type"] !== "application/json" ||
              res.headers["transfer-encoding"] !== undefined ||
              typeof length !== "string" ||
              !/^[1-9][0-9]{0,5}$/.test(length) ||
              Number(length) > wireLimit
            ) {
              res.destroy();
              failure();
              return;
            }
            let size = 0;
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > Number(length) || size > wireLimit) {
                res.destroy();
                failure();
                return;
              }
              chunks.push(chunk);
            });
            res.on("error", failure);
            res.on("aborted", failure);
            res.on("end", () => {
              if (size !== Number(length) || !res.complete) {
                failure();
                return;
              }
              try {
                const text = new TextDecoder("utf-8", { fatal: true }).decode(
                  Buffer.concat(chunks),
                );
                void transfer.then(() => resolve(text), failure);
              } catch {
                failure();
              }
            });
          },
        );
        req.on("error", failure);
        if (stream) {
          const write = (chunk: Buffer) =>
            new Promise<void>((done, fail) => {
              req.write(chunk, (error) => (error ? fail(error) : done()));
            });
          transfer = (async () => {
            await write(frame!);
            await write(data!);
            const captured = await collectExternalUpload(
              stream.body,
              { append: write },
              stream.bytes,
              signal,
            );
            if (captured.sha256 !== stream.sha256) throw unavailable();
            req.end();
          })();
          void transfer.catch(() => {
            req.destroy();
            failure();
          });
        } else req.end(data);
      });
    } catch {
      throw unavailable();
    }
  }
  async bind(
    context: ManagementBindingContext,
  ): Promise<VerifiedManagementCapability> {
    if (
      context.sourceIdentity !== this.profile.sourceIdentity ||
      context.alreadyReserved ||
      !uuid.test(context.libraryId) ||
      !uuid.test(context.generation) ||
      !/^(?:0|[1-9][0-9]{0,18})$/.test(context.revision) ||
      !Array.isArray(context.candidates) ||
      context.candidates.length > 50_001
    )
      throw unavailable();
    const started = Date.now(),
      signal = AbortSignal.timeout(10_000);
    const candidates = [...context.candidates];
    // An empty authorized trash/management view still needs a genuine root
    // proof. This root key is derived from the exact registered source.
    const rootCandidate = candidates.find((n) => n.path.length === 0);
    if (
      rootCandidate &&
      (rootCandidate.kind !== "folder" ||
        rootCandidate.catalogueIdentity !== context.sourceIdentity)
    )
      throw unavailable();
    if (!rootCandidate)
      candidates.push({
        path: [],
        kind: "folder",
        catalogueIdentity: context.sourceIdentity,
      });
    if (candidates.length > 50_001) throw unavailable();
    const bound = new Map<string, string>(),
      seenPaths = new Set<string>();
    for (const n of candidates) {
      if (!validCandidate(n) || seenPaths.has(JSON.stringify(n.path)))
        throw unavailable();
      seenPaths.add(JSON.stringify(n.path));
    }
    for (let i = 0; i < candidates.length;) {
      const batch: ManagementBindingCandidate[] = [];
      while (i < candidates.length && batch.length < batchLimit) {
        const next = candidates[i]!;
        if (
          Buffer.byteLength(
            JSON.stringify({
              sourceIdentity: context.sourceIdentity,
              nodes: [...batch, next],
            }),
          ) > wireLimit
        )
          break;
        batch.push(next);
        i++;
      }
      if (!batch.length) throw unavailable();
      const raw = await this.wire(
        "/v1/bind",
        { sourceIdentity: context.sourceIdentity, nodes: batch },
        signal,
      );
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        throw unavailable();
      }
      if (
        !exact(value, ["sourceIdentity", "identities"]) ||
        members(raw) !== 2 ||
        value.sourceIdentity !== context.sourceIdentity ||
        !Array.isArray(value.identities) ||
        value.identities.length !== batch.length ||
        !value.identities.every((x) => typeof x === "string" && native.test(x))
      )
        throw unavailable();
      const identities = value.identities as string[];
      batch.forEach((n, j) =>
        bound.set(
          candidateKey(n.path, n.kind, n.catalogueIdentity),
          identities[j]!,
        ),
      );
    }
    if (Date.now() - started > 10_000 || signal.aborted) throw unavailable();
    return Object.freeze({
      libraryId: context.libraryId,
      sourceIdentity: context.sourceIdentity,
      revision: context.revision,
      generation: context.generation,
      verifiedAt: Date.now(),
      exclusive: true as const,
      nativeIdentity: (
        path: readonly string[],
        identity: string,
        kind: "file" | "folder",
      ) => bound.get(candidateKey(path, kind, identity)),
    });
  }
  private async receipt(
    raw: string,
    operationId: string,
  ): Promise<AuthorityReceipt> {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw unavailable();
    }
    if (
      !exact(value, ["operationId", "state", "identity"]) ||
      members(raw) !== 3 ||
      value.operationId !== operationId ||
      typeof value.state !== "string" ||
      !["done", "conflict", "ambiguous", "rejected", "pending"].includes(
        value.state,
      ) ||
      (value.state === "done"
        ? typeof value.identity !== "string" || !native.test(value.identity)
        : value.identity !== null)
    )
      throw unavailable();
    return value as unknown as AuthorityReceipt;
  }
  async replacementSupported(resumable = false): Promise<boolean> {
    try {
      const raw = await this.wire(
        "/v1/capabilities",
        undefined,
        AbortSignal.timeout(2_000),
      );
      const value: unknown = JSON.parse(raw);
      return (
        exact(value, ["sourceIdentity", "replacement"]) &&
        members(raw) === 2 &&
        value.sourceIdentity === this.profile.sourceIdentity &&
        (resumable
          ? value.replacement === "resumable-atomic-exchange-v3"
          : [
              "staged-atomic-exchange-v2",
              "resumable-atomic-exchange-v3",
            ].includes(String(value.replacement)))
      );
    } catch {
      return false;
    }
  }
  async capture(
    action: "begin" | "status" | "verify" | "cancel" | "chunk",
    operationId: string,
    input?: AuthorityRequest,
    chunk?: {
      offset: number;
      bytes: number;
      sha256: string;
      body: AsyncIterable<unknown>;
    },
  ): Promise<CaptureReceipt> {
    if (!uuid.test(operationId)) throw unavailable();
    const data =
      action === "begin"
        ? input
        : action === "chunk" && chunk
          ? {
              operationId,
              offset: chunk.offset,
              bytes: chunk.bytes,
              sha256: chunk.sha256,
            }
          : { operationId };
    if (
      !data ||
      (action === "chunk" &&
        (!chunk ||
          !Number.isSafeInteger(chunk.offset) ||
          chunk.offset < 0 ||
          !Number.isSafeInteger(chunk.bytes) ||
          chunk.bytes < 1 ||
          chunk.bytes > 8 * 1024 ** 2 ||
          !hash.test(chunk.sha256)))
    )
      throw unavailable();
    const raw = await this.wire(
      "/v1/capture-" + action,
      data,
      AbortSignal.timeout(
        action === "begin" || action === "verify" ? 900_000 : 25_000,
      ),
      chunk,
    );
    const value: unknown = JSON.parse(raw);
    if (
      !exact(value, ["operationId", "state", "offset", "identity"]) ||
      members(raw) !== 4 ||
      value.operationId !== operationId ||
      typeof value.state !== "string" ||
      ![
        "missing",
        "receiving",
        "captured",
        "cancelled",
        "blocked",
        "busy",
        "conflict",
        "rejected",
        "verifying",
        "allocating",
        "pending",
        "committing",
        "finished",
      ].includes(value.state) ||
      typeof value.offset !== "number" ||
      !Number.isSafeInteger(value.offset) ||
      value.offset < 0 ||
      (value.state === "captured"
        ? typeof value.identity !== "string" || !native.test(value.identity)
        : value.identity !== null)
    )
      throw unavailable();
    return value as unknown as CaptureReceipt;
  }
  async commitCapture(
    input: AuthorityRequest,
    stageIdentity: string,
  ): Promise<AuthorityReceipt> {
    if (
      input.operation !== "replace" ||
      !uuid.test(input.operationId) ||
      !native.test(stageIdentity)
    )
      throw unavailable();
    return this.receipt(
      await this.wire(
        "/v1/capture-commit",
        { request: input, stageIdentity },
        AbortSignal.timeout(8_000),
      ),
      input.operationId,
    );
  }
  async stageReplacement(
    input: AuthorityRequest,
    body: AsyncIterable<unknown>,
  ): Promise<
    | AuthorityReceipt
    | { operationId: string; state: "staged"; identity: string }
  > {
    if (
      input.operation !== "replace" ||
      !uuid.test(input.operationId) ||
      typeof input.contentBytes !== "number" ||
      typeof input.contentSha256 !== "string"
    )
      throw unavailable();
    const raw = await this.wire(
      "/v1/replace",
      input,
      AbortSignal.timeout(140_000),
      { body, bytes: input.contentBytes, sha256: input.contentSha256 },
    );
    const value: unknown = JSON.parse(raw);
    if (
      exact(value, ["operationId", "state", "identity"]) &&
      members(raw) === 3 &&
      value.operationId === input.operationId &&
      value.state === "staged" &&
      typeof value.identity === "string" &&
      native.test(value.identity)
    )
      return {
        operationId: input.operationId,
        state: "staged",
        identity: value.identity,
      };
    return this.receipt(raw, input.operationId);
  }
  async commitReplacement(
    input: AuthorityRequest,
    stageIdentity: string,
  ): Promise<AuthorityReceipt> {
    if (
      input.operation !== "replace" ||
      !uuid.test(input.operationId) ||
      !native.test(stageIdentity)
    )
      throw unavailable();
    return this.receipt(
      await this.wire(
        "/v1/replace-commit",
        { request: input, stageIdentity },
        AbortSignal.timeout(8_000),
      ),
      input.operationId,
    );
  }
  async execute(input: AuthorityRequest): Promise<AuthorityReceipt> {
    if (!uuid.test(input.operationId) || input.operation === "replace")
      throw unavailable();
    return this.receipt(
      await this.wire("/v1/execute", input, AbortSignal.timeout(8_000)),
      input.operationId,
    );
  }
  async seal(input: AuthorityRequest): Promise<AuthorityReceipt> {
    if (!uuid.test(input.operationId)) throw unavailable();
    return this.receipt(
      await this.wire("/v1/seal", input, AbortSignal.timeout(8_000)),
      input.operationId,
    );
  }
  async inspect(operationId: string): Promise<AuthorityReceipt> {
    if (!uuid.test(operationId)) throw unavailable();
    return this.receipt(
      await this.wire(
        "/v1/operations/" + operationId,
        undefined,
        AbortSignal.timeout(8_000),
      ),
      operationId,
    );
  }
}
