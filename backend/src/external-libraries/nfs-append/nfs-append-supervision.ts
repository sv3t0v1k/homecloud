import {
  isCaptureAction,
  type CaptureAction,
} from "./nfs-append-capture-journal";
import { isAppendOwnerId } from "./nfs-append-owner";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import { isAbsolute } from "node:path";
// Internal process lifetime contract. No route or driver registration.
export type AppendWorkerAction =
  | "stage"
  | "inspect"
  | "link"
  | "reconcile"
  | "discard-conflict"
  | CaptureAction;
export interface AppendWorkerClaim {
  readonly claimId: string;
  readonly operationId: string;
  readonly ownerId: string;
  readonly sourceIdentity: string;
  readonly generationId: string;
  readonly action: AppendWorkerAction;
  readonly revision: string;
  readonly intentDigest: string | null;
}
export interface AppendChildSpec {
  readonly file: string;
  readonly args: readonly string[];
  readonly input?: Buffer;
}
export interface AppendChildStream {
  readonly body: AsyncIterable<Buffer>;
  readonly bytes: number;
  readonly idleMs: number;
  readonly signal: AbortSignal;
}
function fingerprint(claim: AppendWorkerClaim): string {
  return createHash("sha256").update(JSON.stringify(claim)).digest("hex");
}
function writeOnce(w: Writable, b: Buffer): Promise<void> {
  return new Promise((ok, no) => w.write(b, (err) => (err ? no(err) : ok())));
}
export interface ReapedAppendChild {
  readonly claim: AppendWorkerClaim;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly failure: "timeout" | "overflow" | "spawn" | "io" | null;
  readonly stdout: string;
}
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;
const source = /^nfs-append-v1:[0-9a-f]{64}$/;
const maxMeta = 64 * 1024;
const witnesses = new WeakSet<object>();
function invalid(): never {
  throw Error("NFS append worker unavailable");
}
export function parseAppendWorkerClaim(input: unknown): AppendWorkerClaim {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid();
  const c = input as Record<string, unknown>;
  const keys = [
    "claimId",
    "operationId",
    "ownerId",
    "sourceIdentity",
    "generationId",
    "action",
    "revision",
    "intentDigest",
  ];
  if (
    Object.keys(c).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(c, key))
  )
    invalid();
  function isUuid(x: unknown): x is string {
    return typeof x === "string" && uuid.test(x);
  }
  if (
    !isUuid(c.claimId) ||
    !isUuid(c.operationId) ||
    !isAppendOwnerId(c.ownerId) ||
    !isUuid(c.generationId) ||
    typeof c.sourceIdentity !== "string" ||
    !source.test(c.sourceIdentity) ||
    typeof c.revision !== "string" ||
    !/^[1-9][0-9]{0,18}$/.test(c.revision) ||
    BigInt(c.revision) > 9223372036854775807n ||
    (c.action !== "stage" &&
      c.action !== "inspect" &&
      c.action !== "link" &&
      c.action !== "reconcile" &&
      c.action !== "discard-conflict" &&
      !isCaptureAction(c.action)) ||
    (c.action === "stage" || c.action === "inspect"
      ? c.intentDigest !== null
      : typeof c.intentDigest !== "string" || !sha.test(c.intentDigest))
  )
    invalid();
  return Object.freeze({
    claimId: c.claimId,
    operationId: c.operationId,
    ownerId: c.ownerId,
    sourceIdentity: c.sourceIdentity,
    generationId: c.generationId,
    action: c.action,
    revision: c.revision,
    intentDigest: c.intentDigest as string | null,
  });
}
export function isReapedAppendChild(
  value: unknown,
): value is ReapedAppendChild {
  return typeof value === "object" && value !== null && witnesses.has(value);
}
function witness(value: ReapedAppendChild): ReapedAppendChild {
  const result = Object.freeze(value);
  witnesses.add(result);
  return result;
}
export class NfsAppendChildSupervisor {
  readonly #generationId = randomUUID();
  get generationId(): string {
    return this.#generationId;
  }
  readonly #active = new Set<string>();
  // null while spent but not yet observed closed. Keep only a fixed-size
  // binding after close, never file bytes or an unbounded receipt journal.
  readonly #spentClaims = new Map<string, string | null>();
  readonly #highWater = new Map<string, bigint>();
  // Bound memory without forgetting spent receipts. A future host must
  // drain/retire this generation before the bound, never evict a live fence.
  readonly #maxClaims = 100_000;
  // Preclaim socket slots conservatively reserve generation capacity too.
  // Never evict a spent claim to accept a new write when a generation is full.
  hasCapacity(reserved: number): boolean {
    return (
      Number.isInteger(reserved) &&
      reserved >= 0 &&
      this.#spentClaims.size + reserved < this.#maxClaims
    );
  }
  hasActive(operationId: string): boolean {
    return this.#active.has(operationId);
  }
  lostAfterClose(input: AppendWorkerClaim): ReapedAppendChild {
    const claim = parseAppendWorkerClaim(input);
    if (
      claim.generationId !== this.generationId ||
      this.#spentClaims.get(claim.claimId) !== fingerprint(claim)
    )
      invalid();
    // Existing actual-close tombstone can release the exact claim to
    // *uncertain* only. It never substitutes a positive worker result.
    return witness({
      claim,
      exitCode: null,
      signal: null,
      failure: "io",
      stdout: "",
    });
  }
  async run(
    input: AppendWorkerClaim,
    spec: AppendChildSpec,
    timeoutMs: number,
    stream?: AppendChildStream,
    captureChannel = false,
  ): Promise<ReapedAppendChild> {
    const claim = parseAppendWorkerClaim(input);
    if (
      claim.generationId !== this.generationId ||
      this.#active.has(claim.operationId) ||
      this.#spentClaims.has(claim.claimId) ||
      (this.#highWater.get(claim.operationId) ?? 0n) >=
        BigInt(claim.revision) ||
      this.#spentClaims.size >= this.#maxClaims ||
      (stream !== undefined &&
        (!Number.isSafeInteger(stream.bytes) ||
          stream.bytes < 0 ||
          !Number.isInteger(stream.idleMs) ||
          stream.idleMs < 1 ||
          stream.idleMs > timeoutMs ||
          stream.signal.aborted)) ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > (captureChannel ? 7 * 24 * 60 * 60 * 1000 : 300_000) ||
      typeof spec.file !== "string" ||
      !isAbsolute(spec.file) ||
      spec.file.length > 4096 ||
      !Array.isArray(spec.args) ||
      spec.args.length > 64 ||
      spec.args.some((arg) => typeof arg !== "string" || arg.length > 4096) ||
      (spec.input !== undefined &&
        (!Buffer.isBuffer(spec.input) || spec.input.length > maxMeta))
    )
      invalid();
    // Claimed in the durable repository BEFORE entering here. No elapsed time
    // alone clears this in-memory slot, nor produces a reaped witness.
    this.#spentClaims.set(claim.claimId, null);
    this.#highWater.set(claim.operationId, BigInt(claim.revision));
    this.#active.add(claim.operationId);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(spec.file, [...spec.args], {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C" },
      });
    } catch {
      // A synchronous spawn setup failure creates no accessible child. The
      // caller receives lost outcome; never treat it as successful operation.
      this.#active.delete(claim.operationId);
      return invalid(); // No observed close: no witness or collectible tombstone.
    }
    return new Promise((resolve) => {
      let failure: ReapedAppendChild["failure"] = null;
      const chunks: Buffer[] = [];
      let bytes = 0;
      let completeInput = !stream,
        closed = false;
      let idle: ReturnType<typeof setTimeout> | undefined;
      const resetIdle = () => {
        clearTimeout(idle);
        if (stream) idle = setTimeout(() => fail("timeout"), stream.idleMs);
      };
      const abort = () => fail("io");
      function fail(reason: NonNullable<ReapedAppendChild["failure"]>) {
        if (closed) return;
        if (!failure) failure = reason;
        try {
          child.kill("SIGKILL");
        } catch {
          /* no reap proof; continue waiting */
        }
      }
      const timer = setTimeout(() => fail("timeout"), timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > maxMeta) {
          fail("overflow");
          return;
        }
        chunks.push(chunk);
      });
      child.stderr.on("data", () => {
        /* drain; do not retain diagnostic content */
      });
      child.stdout.on("error", () => fail("io"));
      child.stderr.on("error", () => fail("io"));
      child.stdin.on("error", () => fail("io"));
      child.on("error", () => fail(child.pid === undefined ? "spawn" : "io"));
      child.once("close", (exitCode, signal) => {
        // Node close is emitted after process exit (or failed spawn) AND
        // stdio closes; a killed but uninterruptible NFS child never produces
        // this witness early. Its durable claim and slot remain occupied.
        closed = true;
        clearTimeout(timer);
        clearTimeout(idle);
        stream?.signal.removeEventListener("abort", abort);
        if (!completeInput && !failure) failure = "io";
        this.#spentClaims.set(claim.claimId, fingerprint(claim));
        this.#active.delete(claim.operationId);
        resolve(
          witness({
            claim,
            exitCode,
            signal,
            failure,
            stdout:
              failure || exitCode !== 0
                ? ""
                : Buffer.concat(chunks).toString("utf8"),
          }),
        );
      });
      if (!stream) {
        child.stdin.end(spec.input);
        return;
      }
      stream.signal.addEventListener("abort", abort, { once: true });
      if (stream.signal.aborted) {
        abort();
        return;
      }
      resetIdle();
      // One in-flight write, at most one bounded input view. A blocked kernel
      // process may outlive kill; neither timer nor aborted socket frees slot.
      void (async () => {
        try {
          if (spec.input) await writeOnce(child.stdin, spec.input);
          let sent = 0;
          for await (const part of stream.body) {
            if (failure || closed) return;
            if (
              !Buffer.isBuffer(part) ||
              !part.length ||
              part.length > 2 * 1024 * 1024 ||
              part.length > stream.bytes - sent
            )
              throw Error();
            await writeOnce(child.stdin, part);
            sent += part.length;
            resetIdle();
          }
          if (failure || closed) return;
          if (sent !== stream.bytes) throw Error();
          completeInput = true;
          clearTimeout(idle);
          child.stdin.end();
        } catch {
          fail("io");
        }
      })();
    });
  }
}
