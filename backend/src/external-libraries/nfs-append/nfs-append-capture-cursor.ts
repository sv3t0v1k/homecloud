import { createHash } from "node:crypto";

// A protocol-specific pure transition. The caller must persist the result
// under the existing exclusive worker claim, after a proven durable fsync;
// neither a browser request nor a timeout is that receipt.
export const CAPTURE_CHUNK_BYTES = 8 * 1024 ** 2;
export interface CapturePart {
  readonly offset: string;
  readonly bytes: number;
  readonly sha256: string;
}
export interface CaptureCursor {
  readonly size: string;
  readonly offset: string;
  readonly last: CapturePart | null;
}
function invalid(): never {
  throw Error("NFS append capture cursor unavailable");
}
function record(
  input: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(input, key))
  )
    invalid();
  return input as Record<string, unknown>;
}
function decimal(input: unknown): string {
  if (
    typeof input !== "string" ||
    !/^(0|[1-9][0-9]{0,15})$/.test(input) ||
    !Number.isSafeInteger(Number(input))
  )
    invalid();
  return input;
}
function parsePart(input: unknown): CapturePart {
  const p = record(input, ["offset", "bytes", "sha256"]);
  const offset = decimal(p.offset);
  if (
    Number(offset) % CAPTURE_CHUNK_BYTES !== 0 ||
    typeof p.bytes !== "number" ||
    !Number.isSafeInteger(p.bytes) ||
    p.bytes < 1 ||
    p.bytes > CAPTURE_CHUNK_BYTES ||
    typeof p.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(p.sha256)
  )
    invalid();
  return Object.freeze({ offset, bytes: p.bytes, sha256: p.sha256 });
}
function validForSize(part: CapturePart, size: number): boolean {
  const offset = Number(part.offset);
  return (
    offset < size && part.bytes === Math.min(CAPTURE_CHUNK_BYTES, size - offset)
  );
}
export function parseCaptureCursor(input: unknown): CaptureCursor {
  const c = record(input, ["size", "offset", "last"]);
  const size = decimal(c.size),
    offset = decimal(c.offset);
  const total = Number(size),
    confirmed = Number(offset);
  if (
    total < 1 ||
    confirmed > total ||
    (confirmed !== total && confirmed % CAPTURE_CHUNK_BYTES !== 0)
  )
    invalid();
  const last = c.last === null ? null : parsePart(c.last);
  if (
    confirmed === 0
      ? last !== null
      : last === null ||
        !validForSize(last, total) ||
        Number(last.offset) + last.bytes !== confirmed
  )
    invalid();
  return Object.freeze({ size, offset, last });
}
function classify(
  cursor: CaptureCursor,
  part: CapturePart,
): "write" | "replay" {
  if (!validForSize(part, Number(cursor.size))) invalid();
  if (part.offset === cursor.offset) return "write";
  const last = cursor.last;
  if (
    last &&
    last.offset === part.offset &&
    last.bytes === part.bytes &&
    last.sha256 === part.sha256
  )
    return "replay";
  return invalid();
}
export function classifyCaptureChunk(
  cursor: unknown,
  part: unknown,
): "write" | "replay" {
  return classify(parseCaptureCursor(cursor), parsePart(part));
}
export function nextCaptureCursor(
  cursor: unknown,
  part: unknown,
): CaptureCursor {
  const current = parseCaptureCursor(cursor),
    receipt = parsePart(part);
  if (classify(current, receipt) === "replay") return current;
  return parseCaptureCursor({
    size: current.size,
    offset: String(Number(receipt.offset) + receipt.bytes),
    last: receipt,
  });
}
export function verifyCaptureChunkBytes(part: unknown, body: unknown): void {
  const expected = parsePart(part);
  if (
    !Buffer.isBuffer(body) ||
    body.length !== expected.bytes ||
    createHash("sha256").update(body).digest("hex") !== expected.sha256
  )
    invalid();
}
