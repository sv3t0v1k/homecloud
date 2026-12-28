import { createHash } from "node:crypto";
import {
  CAPTURE_CHUNK_BYTES,
  parseCaptureCursor,
  classifyCaptureChunk,
  nextCaptureCursor,
  verifyCaptureChunkBytes,
} from "./nfs-append-capture-cursor";

const size = String(129 * 8 * 1024 ** 2 + 17);
const digest = "a".repeat(64);
const initial = { size, offset: "0", last: null };
const first = { offset: "0", bytes: 8 * 1024 ** 2, sha256: digest };
const second = { ...first, offset: String(first.bytes) };

describe("durable capture cursor (only after the writer fsync receipt)", () => {
  it("accepts a file above the old 1GiB limit and exact next 8MiB part", () => {
    expect(CAPTURE_CHUNK_BYTES).toBe(first.bytes);
    expect(classifyCaptureChunk(initial, first)).toBe("write");
    const confirmed = nextCaptureCursor(initial, first);
    expect(confirmed).toEqual({ size, offset: second.offset, last: first });
    expect(initial.offset).toBe("0");
    expect(classifyCaptureChunk(confirmed, first)).toBe("replay");
    expect(nextCaptureCursor(confirmed, first)).toEqual(confirmed);
    expect(classifyCaptureChunk(confirmed, second)).toBe("write");
  });
  it("rejects earlier, conflicting, or out-of-order receipts", () => {
    const confirmed = nextCaptureCursor(
      nextCaptureCursor(initial, first),
      second,
    );
    for (const bad of [
      first,
      { ...second, sha256: "b".repeat(64) },
      { ...first, offset: String(first.bytes * 3) },
      { ...first, offset: "1" },
      { ...first, bytes: 1 },
    ]) {
      expect(() => classifyCaptureChunk(confirmed, bad)).toThrow();
    }
  });
  it("allows exactly the short last part and its last ACK retry, never extra content", () => {
    const offset = String(129 * first.bytes);
    const before = {
      size,
      offset,
      last: { ...first, offset: String(128 * first.bytes) },
    };
    const final = { offset, bytes: 17, sha256: digest };
    expect(classifyCaptureChunk(before, final)).toBe("write");
    expect(() =>
      classifyCaptureChunk(before, { ...final, bytes: 18 }),
    ).toThrow();
    const done = nextCaptureCursor(before, final);
    expect(done.offset).toBe(size);
    expect(classifyCaptureChunk(done, final)).toBe("replay");
    expect(() =>
      classifyCaptureChunk(done, { ...final, offset: size }),
    ).toThrow();
  });
  it.each([
    { ...initial, offset: "00" },
    { ...initial, size: "9007199254740992" },
    { ...initial, offset: "1" },
    { ...initial, offset: String(first.bytes), last: null },
    { ...initial, offset: "0", last: first },
    { ...initial, size: "0" },
    { ...initial, offset: String(first.bytes), last: { ...first, bytes: 1 } },
    { ...initial, offset: String(first.bytes * 2), last: first },
    {
      ...initial,
      offset: String(first.bytes),
      last: { ...first, sha256: "A".repeat(64) },
    },
    { ...initial, unexpected: true },
  ])("fails closed on corrupted durable state: %j", (input) => {
    expect(() => parseCaptureCursor(input)).toThrow();
  });
  it("requires actual matching body length and SHA, including replay", () => {
    const good = Buffer.from("synthetic bytes");
    const part = {
      offset: "0",
      bytes: good.length,
      sha256: createHash("sha256").update(good).digest("hex"),
    };
    expect(verifyCaptureChunkBytes(part, good)).toBeUndefined();
    expect(() =>
      verifyCaptureChunkBytes(part, Buffer.from("synthetic byte!")),
    ).toThrow();
    expect(() => verifyCaptureChunkBytes(part, good.subarray(1))).toThrow();
    expect(() =>
      verifyCaptureChunkBytes({ ...part, sha256: "0".repeat(64) }, good),
    ).toThrow();
  });
});
