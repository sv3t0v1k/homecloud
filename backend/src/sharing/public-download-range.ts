export type RangeParseResult =
  | { type: "none" }
  | { type: "range"; start: number; end: number }
  | { type: "unsatisfiable" };

/**
 * Parse an HTTP `Range` header (bytes unit, single range only) against a
 * resource of `fileSize` bytes.
 *
 * - "none"          -> no/invalid-to-parse Range -> whole file (HTTP 200).
 * - { start, end }  -> inclusive byte range -> HTTP 206.
 * - "unsatisfiable" -> range present but invalid or not satisfiable -> HTTP 416.
 *
 * `expiresAt`-style null-safe rule: an absent header yields "none". Empty /
 * non-bytes-unit / multiple-range headers fall through to "unsatisfiable".
 */
export function parseRangeHeader(
  rangeHeader: string | undefined,
  fileSize: number,
): RangeParseResult {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0)
    return { type: "unsatisfiable" };
  if (!rangeHeader || rangeHeader.trim() === "") return { type: "none" };

  // Only a single `bytes=start-end` range is accepted. Multiple ranges,
  // non-bytes units or unparseable values are treated as unsatisfiable (416),
  // mirroring nginx semantics where absent/empty -> 200 full, malformed -> 416.
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return { type: "unsatisfiable" };

  const startStr = match[1];
  const endStr = match[2];

  let start: number;
  let end: number;

  if (startStr === "") {
    // Suffix range: bytes=-N (last N bytes)
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { type: "unsatisfiable" };
    }
    if (suffix >= fileSize) {
      start = 0;
      end = fileSize - 1;
    } else {
      start = fileSize - suffix;
      end = fileSize - 1;
    }
  } else {
    start = Number(startStr);
    end = endStr === "" ? fileSize - 1 : Number(endStr);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return { type: "unsatisfiable" };
    }
  }

  if (start < 0 || end < 0) return { type: "unsatisfiable" };
  if (start > end) return { type: "unsatisfiable" };
  if (fileSize === 0) return { type: "unsatisfiable" };
  if (start >= fileSize) return { type: "unsatisfiable" };
  if (end >= fileSize) end = fileSize - 1; // clamp trailing bytes beyond EOF

  return { type: "range", start, end };
}
