import { spawn, type ChildProcess } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import {
  NFS_METADATA_REPLY_LIMIT,
  NFS_MAX_READ_REPLY_BYTES,
  nfsReadReplyLimit,
} from "./nfs-worker-core";

export class NfsWorkerError extends Error {
  constructor(
    readonly code:
      | "NFS_BUSY"
      | "NFS_DEADLINE"
      | "NFS_CANCELLED"
      | "NFS_REQUEST_LIMIT"
      | "NFS_OUTPUT_LIMIT"
      | "NFS_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "NfsWorkerError";
  }
}
interface Limits {
  readonly timeoutMs: number;
  readonly maxRequestBytes: number;
  readonly maxReplyBytes: number;
  readonly maxReadReplyBytes?: number;
}
const productionLimits: Limits = {
  timeoutMs: 3000,
  maxRequestBytes: 16 * 1024,
  maxReplyBytes: NFS_METADATA_REPLY_LIMIT,
  maxReadReplyBytes: NFS_MAX_READ_REPLY_BYTES,
};

// Intended to be ONE shared instance for the future NFS adapter. No exported
// provider/registration yet. No queue, at most two total and one per source.
// A deadline is not proof a hard-NFS kernel wait has stopped.
export class NfsWorkerSupervisor {
  private readonly active = new Map<string, ChildProcess>();
  private readonly limits: Limits;
  constructor(
    private readonly entrypoint = join(__dirname, "nfs-worker-entry.js"),
    limits: Limits = productionLimits,
  ) {
    if (
      !isAbsolute(entrypoint) ||
      !Number.isSafeInteger(limits.timeoutMs) ||
      limits.timeoutMs < 1 ||
      limits.timeoutMs > 30_000 ||
      !Number.isSafeInteger(limits.maxRequestBytes) ||
      limits.maxRequestBytes < 1 ||
      limits.maxRequestBytes > 64 * 1024 ||
      !Number.isSafeInteger(limits.maxReplyBytes) ||
      limits.maxReplyBytes < 1 ||
      limits.maxReplyBytes > 1024 * 1024 ||
      (limits.maxReadReplyBytes !== undefined &&
        (!Number.isSafeInteger(limits.maxReadReplyBytes) ||
          limits.maxReadReplyBytes < 1 ||
          limits.maxReadReplyBytes > NFS_MAX_READ_REPLY_BYTES))
    )
      throw new RangeError("Invalid NFS worker limits");
    this.limits = Object.freeze({ ...limits });
  }
  get activeCount(): number {
    return this.active.size;
  }

  async run(
    source: string,
    request: unknown,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    if (signal?.aborted)
      throw new NfsWorkerError("NFS_CANCELLED", "NFS worker cancelled");
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(source))
      throw new NfsWorkerError("NFS_FAILED", "NFS worker failed");
    if (this.active.size >= 2 || this.active.has(source))
      throw new NfsWorkerError("NFS_BUSY", "NFS worker busy");
    let payload: Buffer;
    try {
      const serialized = JSON.stringify(request);
      if (typeof serialized !== "string") throw new Error("Invalid request");
      payload = Buffer.from(serialized, "utf8");
    } catch {
      throw new NfsWorkerError("NFS_FAILED", "NFS worker failed");
    }
    if (payload.length > this.limits.maxRequestBytes)
      throw new NfsWorkerError("NFS_REQUEST_LIMIT", "NFS request limit");
    // Derive the reply cap from the actual serialized internal read request,
    // not user-supplied output size; all other operations keep their old cap.
    const wire = JSON.parse(payload.toString("utf8")) as {
      op?: unknown;
      length?: unknown;
    } | null;
    const readLimit =
      wire?.op === "read" ? nfsReadReplyLimit(wire.length) : undefined;
    const replyLimit =
      readLimit === undefined
        ? this.limits.maxReplyBytes
        : Math.min(
            readLimit,
            this.limits.maxReadReplyBytes ?? this.limits.maxReplyBytes,
          );

    return new Promise<Buffer>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        // Fixed executable + internal entrypoint. No shell, DB credentials,
        // inherited environment, user-controlled executable or extra fd.
        child = spawn(process.execPath, [this.entrypoint], {
          cwd: dirname(this.entrypoint),
          env: { PATH: "/usr/bin:/bin", LANG: "C" },
          stdio: ["pipe", "pipe", "ignore"],
          shell: false,
        });
      } catch {
        reject(new NfsWorkerError("NFS_FAILED", "NFS worker failed"));
        return;
      }
      this.active.set(source, child);
      const output = Buffer.alloc(replyLimit);
      let length = 0,
        failed = false,
        closed = false;
      const fail = (error: NfsWorkerError) => {
        if (failed || closed) return;
        failed = true;
        clearTimeout(timer);
        reject(error);
        // The map stays occupied until the close/reap event even when SIGKILL
        // is not immediately deliverable to a hard-NFS syscall.
        try {
          child.kill("SIGKILL");
        } catch {
          /* retain occupancy */
        }
      };
      const abort = () =>
        fail(new NfsWorkerError("NFS_CANCELLED", "NFS worker cancelled"));
      const timer = setTimeout(
        () => fail(new NfsWorkerError("NFS_DEADLINE", "NFS worker deadline")),
        this.limits.timeoutMs,
      );
      signal?.addEventListener("abort", abort, { once: true });
      child.stdout?.on("data", (chunk: Buffer) => {
        if (failed || closed) return;
        if (length + chunk.length > replyLimit) {
          fail(new NfsWorkerError("NFS_OUTPUT_LIMIT", "NFS output limit"));
          return;
        }
        chunk.copy(output, length);
        length += chunk.length;
      });
      child.stdin?.on("error", () =>
        fail(new NfsWorkerError("NFS_FAILED", "NFS worker failed")),
      );
      child.on("error", () =>
        fail(new NfsWorkerError("NFS_FAILED", "NFS worker failed")),
      );
      child.on("close", (code, signalCode) => {
        closed = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (this.active.get(source) === child) this.active.delete(source);
        if (!failed) {
          if (code !== 0 || signalCode)
            reject(new NfsWorkerError("NFS_FAILED", "NFS worker failed"));
          else resolve(output.subarray(0, length));
        }
      });
      if (signal?.aborted) abort();
      if (!failed) {
        if (!child.stdin || !child.stdout)
          fail(new NfsWorkerError("NFS_FAILED", "NFS worker failed"));
        else child.stdin.end(payload);
      }
    });
  }
}
