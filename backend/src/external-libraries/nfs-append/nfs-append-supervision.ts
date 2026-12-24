import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
// Only internal metadata transport and process lifetime contract, no routes,
// driver registration or streaming body support in this isolated slice.
export type AppendWorkerAction = "stage" | "inspect" | "link" | "reconcile";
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
    !isUuid(c.ownerId) ||
    !isUuid(c.generationId) ||
    typeof c.sourceIdentity !== "string" ||
    !source.test(c.sourceIdentity) ||
    typeof c.revision !== "string" ||
    !/^[1-9][0-9]{0,18}$/.test(c.revision) ||
    BigInt(c.revision) > 9223372036854775807n ||
    (c.action !== "stage" &&
      c.action !== "inspect" &&
      c.action !== "link" &&
      c.action !== "reconcile") ||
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
  readonly #spentClaims = new Set<string>();
  readonly #highWater = new Map<string, bigint>();
  // Bound memory without forgetting spent receipts. A future host must
  // drain/retire this generation before the bound, never evict a live fence.
  readonly #maxClaims = 100_000;
  hasActive(operationId: string): boolean {
    return this.#active.has(operationId);
  }
  async run(
    input: AppendWorkerClaim,
    spec: AppendChildSpec,
    timeoutMs: number,
  ): Promise<ReapedAppendChild> {
    const claim = parseAppendWorkerClaim(input);
    if (
      claim.generationId !== this.generationId ||
      this.#active.has(claim.operationId) ||
      this.#spentClaims.has(claim.claimId) ||
      (this.#highWater.get(claim.operationId) ?? 0n) >=
        BigInt(claim.revision) ||
      this.#spentClaims.size >= this.#maxClaims ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 300_000 ||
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
    this.#spentClaims.add(claim.claimId);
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
      return witness({
        claim,
        exitCode: null,
        signal: null,
        failure: "spawn",
        stdout: "",
      });
    }
    return new Promise((resolve) => {
      let failure: ReapedAppendChild["failure"] = null;
      const chunks: Buffer[] = [];
      let bytes = 0;
      function fail(reason: NonNullable<ReapedAppendChild["failure"]>) {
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
        clearTimeout(timer);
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
      child.stdin.end(spec.input);
    });
  }
}
