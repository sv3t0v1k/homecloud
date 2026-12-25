import { isAppendOwnerId } from "./nfs-append-owner";
import type { Socket } from "node:net";
import type { Writable } from "node:stream";
import {
  parseAppendReservation,
  parseAppendPublishIntent,
  parseAppendConflictDiscard,
  type AppendConflictDiscard,
  type AppendReservation,
  type AppendPublishIntent,
} from "./nfs-append-intent";
import {
  parseAppendWorkerClaim,
  type AppendWorkerClaim,
  type AppendWorkerAction,
} from "./nfs-append-supervision";
import {
  parseNfsAppendProfile,
  type NfsAppendProfileV3,
  type NfsAppendSource,
} from "./nfs-append-profile";

export const WRITER_SOCKET = "/run/homecloud-nfs-append/writer.sock";
export const FRAME_MAX = 16 * 1024;
export const PIPE_CHUNK = 64 * 1024;
// Leave both local handshakes and foreground HTTP overhead inside the
// retained signed owner upload transport (245s).
export const WRITER_TOTAL_MS = 220_000;
export const WRITER_IDLE_MS = 15_000;
export const HANDSHAKE_MS = 5000;
export type WireErrorCode =
  "busy" | "stale" | "invalid" | "unavailable" | "outcome-unknown";
export class AppendWriterError extends Error {
  constructor(readonly code: WireErrorCode) {
    super("NFS append writer: " + code);
  }
}
export function check(value: unknown): asserts value {
  if (!value) throw new AppendWriterError("invalid");
}
export function exact(value: unknown, keys: string[]): Record<string, unknown> {
  check(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((k) => Object.hasOwn(value, k)),
  );
  return value as Record<string, unknown>;
}
export function uuid(s: unknown): s is string {
  return (
    typeof s === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      s,
    )
  );
}
export function encodeFrame(value: unknown): Buffer {
  const b = Buffer.from(JSON.stringify(value), "utf8");
  check(b.length > 0 && b.length <= FRAME_MAX);
  const out = Buffer.allocUnsafe(4 + b.length);
  out.writeUInt32BE(b.length);
  b.copy(out, 4);
  return out;
}
export function decodeFrame(bytes: Buffer): unknown {
  // Protocol payloads contain non-ASCII names, never replacement decoding.
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parsed: unknown = JSON.parse(raw);
  check(JSON.stringify(parsed) === raw); // no duplicate keys or ambiguous serialization
  return parsed;
}
export function writeOne(stream: Writable, bytes: Buffer): Promise<void> {
  return new Promise((ok, no) =>
    stream.write(bytes, (err) => (err ? no(err) : ok())),
  );
}
// Single consumer for the entire socket (never swap 'data' listeners across
// frame/body boundaries). Keep at most one socket high-water buffer and one
// bounded copy. The consumer must either prove EOF or destroy its connection.
export class FrameReader {
  private wake: (() => void) | undefined;
  private failed = false;
  constructor(readonly socket: Socket) {
    const wake = () => {
      const w = this.wake;
      this.wake = undefined;
      w?.();
    };
    socket
      .on("readable", wake)
      .on("end", wake)
      .on("close", wake)
      .on("error", () => {
        this.failed = true;
        wake();
      });
  }
  async take(max: number): Promise<Buffer | null> {
    for (;;) {
      if (this.failed) throw new AppendWriterError("unavailable");
      const n = Math.min(max, this.socket.readableLength);
      const b: unknown = this.socket.read(n);
      if (b !== null) {
        check(Buffer.isBuffer(b) && b.length > 0 && b.length <= max);
        return b;
      }
      if (this.socket.readableEnded) return null;
      if (this.socket.destroyed) throw new AppendWriterError("unavailable");
      check(!this.wake);
      await new Promise<void>((r) => {
        this.wake = r;
      });
    }
  }
  private async bytes(n: number) {
    const b = Buffer.allocUnsafe(n);
    let at = 0;
    while (at < n) {
      const p = await this.take(n - at);
      check(p);
      p.copy(b, at);
      at += p.length;
    }
    return b;
  }
  async frame(): Promise<unknown> {
    const n = (await this.bytes(4)).readUInt32BE(0);
    check(n > 0 && n <= FRAME_MAX);
    return decodeFrame(await this.bytes(n));
  }
  async eof(): Promise<void> {
    check((await this.take(1)) === null);
  }
  async *body(
    bytes: number,
    channelId: string,
    claimId: string,
  ): AsyncGenerator<Buffer> {
    let left = bytes;
    while (left > 0) {
      const b = await this.take(Math.min(PIPE_CHUNK, left));
      check(b);
      left -= b.length;
      yield b;
    }
    // A disconnected socket/FIN at exactly the byte boundary is *not* an
    // application end marker. No child stdin EOF (therefore no LINK/reconcile
    // entry and no valid prepared receipt) until the pinned sender finished.
    const end = exact(await this.frame(), [
      "v",
      "type",
      "channelId",
      "claimId",
    ]);
    check(
      end.v === 1 &&
        end.type === "end" &&
        end.channelId === channelId &&
        end.claimId === claimId,
    );
    await this.eof();
  }
}
export interface WriterAdmission {
  readonly operationId: string;
  readonly ownerId: string;
  readonly sourceIdentity: string;
  readonly action: AppendWorkerAction;
}
export function parseAdmission(value: unknown): WriterAdmission {
  const r = exact(value, [
    "operationId",
    "ownerId",
    "sourceIdentity",
    "action",
  ]);
  check(
    uuid(r.operationId) &&
      isAppendOwnerId(r.ownerId) &&
      typeof r.sourceIdentity === "string" &&
      /^nfs-append-v1:[0-9a-f]{64}$/.test(r.sourceIdentity) &&
      (r.action === "stage" ||
        r.action === "inspect" ||
        r.action === "link" ||
        r.action === "reconcile" ||
        r.action === "discard-conflict"),
  );
  return {
    operationId: r.operationId,
    ownerId: r.ownerId,
    sourceIdentity: r.sourceIdentity,
    action: r.action,
  };
}
export function bindAdmission(a: WriterAdmission, c: AppendWorkerClaim) {
  check(
    a.operationId === c.operationId &&
      a.ownerId === c.ownerId &&
      a.sourceIdentity === c.sourceIdentity &&
      a.action === c.action,
  );
}
export function checkedRequest(
  p: NfsAppendSource,
  c: unknown,
  payload: unknown,
): {
  claim: AppendWorkerClaim;
  payload: AppendPublishIntent | AppendReservation | AppendConflictDiscard;
  bytes: number;
} {
  const claim = parseAppendWorkerClaim(c);
  const action = claim.action;
  const discard =
    action === "discard-conflict"
      ? parseAppendConflictDiscard(p, payload)
      : null;
  const intent =
    discard?.intent ??
    (action === "link" || action === "reconcile"
      ? parseAppendPublishIntent(p, payload)
      : null);
  const r = intent
    ? intent.prepared.reservation
    : parseAppendReservation(p, payload);
  check(
    claim.sourceIdentity === p.identity &&
      r.operationId === claim.operationId &&
      r.ownerId === claim.ownerId &&
      (discard?.discardDigest ?? intent?.intentDigest ?? null) ===
        claim.intentDigest,
  );
  return {
    claim,
    payload: discard ?? intent ?? r,
    bytes: action === "stage" ? Number(r.size) : 0,
  };
}
export interface EnrolledWriter {
  readonly raw: NfsAppendProfileV3;
  readonly source: NfsAppendSource;
}
export function enrolledSources(
  rawEnv: string | undefined,
): ReadonlyMap<string, EnrolledWriter> {
  check(typeof rawEnv === "string" && Buffer.byteLength(rawEnv) <= 64 * 1024);
  const rows: unknown = JSON.parse(rawEnv);
  check(Array.isArray(rows) && rows.length >= 1 && rows.length <= 32);
  const map = new Map<string, EnrolledWriter>(),
    keys = new Set<string>();
  for (const raw of rows) {
    const source = parseNfsAppendProfile(raw);
    check(!keys.has(source.key) && !map.has(source.identity));
    keys.add(source.key);
    map.set(source.identity, { source, raw: Object.freeze({ ...raw }) });
  }
  return map;
}
