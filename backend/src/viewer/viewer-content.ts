import {
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { fstatSync, readSync } from "node:fs";

export const MAX_VIEWER_IMAGE_BYTES = 128 * 1024 ** 2;
export const MAX_VIEWER_IMAGE_PIXELS = 64_000_000;
export const MAX_VIEWER_IMAGE_EDGE = 16_384;

export const MAX_VIEWER_ANIMATION_FRAMES = 512;
export const MAX_VIEWER_ANIMATION_PIXELS = 512_000_000;
export const MAX_VIEWER_GIF_BYTES = 32 * 1024 ** 2;

const MAX_CONTAINER_CHUNKS = 32_768;
const MAX_GIF_BLOCKS = 140_000;
const GIF_READ_WINDOW = 64 * 1024;

const MAX_JPEG_HEADER_BYTES = 1024 * 1024;
const MAX_JPEG_SEGMENTS = 4096;

export function viewerFingerprint(fd: number, generation: string | null) {
  const stat = fstatSync(fd, { bigint: true });
  const size = Number(stat.size);
  if (!stat.isFile() || !Number.isSafeInteger(size) || size < 0) {
    throw new NotFoundException("Viewer content unavailable");
  }

  // Bind historical objects to the same filesystem object and change times.
  const identity = createHash("sha256")
    .update(JSON.stringify([
      generation, String(stat.dev), String(stat.ino), String(stat.size),
      String(stat.mtimeNs), String(stat.ctimeNs),
    ]))
    .digest("hex");
  return { identity, size };
}

function readBounded(fd: number, position: number, length: number) {
  const bytes = Buffer.alloc(length);
  let lengthRead = 0;
  while (lengthRead < length) {
    const count = readSync(fd, bytes, lengthRead, length - lengthRead, position + lengthRead);
    if (count === 0) break;
    lengthRead += count;
  }
  return bytes.subarray(0, lengthRead);
}

function hasPdfTrailer(fd: number, size: number) {
  const tailOffset = Math.max(0, size - 2048);
  const tail = readBounded(fd, tailOffset, size - tailOffset).toString("latin1");
  const trailer = /startxref[ \t\r\n]+([0-9]+)[ \t\r\n]+%%EOF[ \t\r\n]*$/.exec(tail);
  if (!trailer) return false;

  const offset = Number(trailer[1]);
  if (!Number.isSafeInteger(offset) || offset < 9 || offset >= tailOffset + trailer.index) {
    return false;
  }
  const xref = readBounded(fd, offset, Math.min(64, size - offset)).toString("latin1");
  return /^(?:xref[ \t\r\n]|[0-9]+[ \t]+[0-9]+[ \t]+obj[ \t\r\n<])/.test(xref);
}

function detectViewerMime(fd: number, size: number) {
  const header = readBounded(fd, 0, Math.min(32, size));
  const ascii = header.toString("latin1");

  if (/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(ascii) && hasPdfTrailer(fd, size)) {
    return "application/pdf";
  }

  if (ascii.startsWith("\x89PNG\r\n\x1a\n") && size >= 45 && header.length >= 24 &&
      header.readUInt32BE(8) === 13 && ascii.slice(12, 16) === "IHDR" &&
      header.readUInt32BE(16) > 0 && header.readUInt32BE(20) > 0 &&
      readBounded(fd, size - 12, 12).toString("hex") === "0000000049454e44ae426082") {
    return "image/png";
  }

  if (size >= 8 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff &&
      header[3] >= 0xc0 && header[3] <= 0xfe &&
      readBounded(fd, size - 2, 2).toString("hex") === "ffd9") {
    return "image/jpeg";
  }

  if (size >= 14 && header.length >= 10 && /^GIF8[79]a/.test(ascii) &&
      header.readUInt16LE(6) > 0 && header.readUInt16LE(8) > 0 &&
      readBounded(fd, size - 1, 1)[0] === 0x3b) {
    return "image/gif";
  }

  if (header.length >= 21 && ascii.startsWith("RIFF") &&
      /^WEBPVP8[ LX]/.test(ascii.slice(8)) &&
      header.readUInt32LE(4) === size - 8 &&
      header.readUInt32LE(16) > 0 && header.readUInt32LE(16) <= size - 20) {
    return "image/webp";
  }

  throw new UnsupportedMediaTypeException("Unsupported viewer format");
}


function invalidImage(): never {
  throw new UnsupportedMediaTypeException("Unsupported image structure");
}

function assertImageDimensions(width: number, height: number) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0
  ) invalidImage();

  if (
    width > MAX_VIEWER_IMAGE_EDGE ||
    height > MAX_VIEWER_IMAGE_EDGE ||
    width * height > MAX_VIEWER_IMAGE_PIXELS
  ) {
    throw new PayloadTooLargeException("Image exceeds viewer dimensions");
  }
}

function jpegDimensions(fd: number, size: number) {
  // Read a bounded header only, never compressed image data in full.
  const data = readBounded(
    fd, 0, Math.min(size, MAX_JPEG_HEADER_BYTES),
  );

  let offset = 2;

  for (let count = 0; count < MAX_JPEG_SEGMENTS; count++) {
    if (offset >= data.length || data[offset++] !== 0xff) {
      invalidImage();
    }

    // JPEG permits marker fill bytes.
    while (offset < data.length && data[offset] === 0xff) offset++;

    if (offset >= data.length) invalidImage();

    const marker = data[offset++];

    // Dimensions must appear before the first scan.
    if (
      marker < 0xc0 ||
      (marker >= 0xd0 && marker <= 0xda) ||
      offset + 2 > data.length
    ) invalidImage();

    const length = data.readUInt16BE(offset);

    if (length < 2 || offset + length > data.length) invalidImage();

    // Baseline, extended sequential and progressive JPEG.
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 8) invalidImage();

      const components = data[offset + 7];

      if (components < 1 || components > 4 ||
          length !== 8 + 3 * components) invalidImage();

      return {
        width: data.readUInt16BE(offset + 5),
        height: data.readUInt16BE(offset + 3),
      };
    }

    // Reject unsupported SOF variants rather than skipping them.
    if (marker >= 0xc0 && marker <= 0xcf &&
        marker !== 0xc4 && marker !== 0xcc) invalidImage();

    offset += length;
  }

  return invalidImage();
}

function webpDimensions(header: Buffer) {
  if (header.length < 25) return invalidImage();

  const chunk = header.toString("ascii", 12, 16);
  const length = header.readUInt32LE(16);

  if (chunk === "VP8X") {
    if (length !== 10 || header.length < 30) return invalidImage();

    return {
      width: 1 + header.readUIntLE(24, 3),
      height: 1 + header.readUIntLE(27, 3),
    };
  }

  if (chunk === "VP8L") {
    if (length < 5 || header[20] !== 0x2f) return invalidImage();

    const bits = header.readUInt32LE(21);

    if ((bits >>> 29) !== 0) return invalidImage();

    return {
      width: 1 + (bits & 0x3fff),
      height: 1 + ((bits >>> 14) & 0x3fff),
    };
  }

  if (chunk === "VP8 ") {
    if (
      length < 10 ||
      header.length < 30 ||
      (header[20] & 1) !== 0 ||
      header.subarray(23, 26).toString("hex") !== "9d012a"
    ) return invalidImage();

    return {
      width: header.readUInt16LE(26) & 0x3fff,
      height: header.readUInt16LE(28) & 0x3fff,
    };
  }

  return invalidImage();
}


function exactRead(fd: number, position: number, length: number, end: number) {
  if (
    !Number.isSafeInteger(position) ||
    !Number.isSafeInteger(length) ||
    position < 0 ||
    length < 0 ||
    position > end ||
    length > end - position
  ) return invalidImage();

  const bytes = readBounded(fd, position, length);
  if (bytes.length !== length) return invalidImage();

  return bytes;
}

function assertAnimationBudget(
  frames: number, width: number, height: number,
) {
  if (!Number.isSafeInteger(frames) || frames < 1) invalidImage();

  if (
    frames > MAX_VIEWER_ANIMATION_FRAMES ||
    frames * width * height > MAX_VIEWER_ANIMATION_PIXELS
  ) {
    throw new PayloadTooLargeException("Animation exceeds viewer budget");
  }
}

function assertFrame(
  x: number, y: number, width: number, height: number,
  canvasWidth: number, canvasHeight: number,
) {
  assertImageDimensions(width, height);

  if (
    x < 0 || y < 0 ||
    x + width > canvasWidth ||
    y + height > canvasHeight
  ) invalidImage();
}

function assertGifStructure(
  fd: number, size: number, width: number, height: number,
) {
  if (size > MAX_VIEWER_GIF_BYTES) {
    throw new PayloadTooLargeException("GIF exceeds viewer size budget");
  }

  // Bounded sliding window. Compressed raster data is never decoded.
  let windowStart = -1;
  let window = Buffer.alloc(0);

  function take(position: number, length: number): Buffer {
    if (position < 0 || length < 0 || position + length > size) {
      return invalidImage();
    }

    if (
      position < windowStart ||
      position + length > windowStart + window.length
    ) {
      windowStart = position;
      window = readBounded(
        fd, position, Math.min(GIF_READ_WINDOW, size - position),
      );
    }

    const offset = position - windowStart;
    const bytes = window.subarray(offset, offset + length);

    if (bytes.length !== length) return invalidImage();
    return bytes;
  }

  const logical = take(0, 13);
  const flags = logical[10];

  let position = 13;

  if (flags & 0x80) {
    position += 3 * (2 ** ((flags & 7) + 1));
  }

  let frames = 0;
  let blocks = 0;

  function chargeBlock() {
    if (++blocks > MAX_GIF_BLOCKS) {
      throw new PayloadTooLargeException("GIF exceeds structure budget");
    }
  }

  function skipSubBlocks() {
    while (true) {
      chargeBlock();

      const length = take(position++, 1)[0];

      if (length === 0) return;

      position += length;
      if (position > size) invalidImage();
    }
  }

  while (position < size) {
    chargeBlock();

    const marker = take(position++, 1)[0];

    if (marker === 0x3b) {
      if (position !== size || frames === 0) invalidImage();
      return;
    }

    if (marker === 0x21) {
      const label = take(position++, 1)[0];

      // Plain-text rendering blocks are not supported by this viewer.
      if (label === 0x01) invalidImage();

      skipSubBlocks();
      continue;
    }

    if (marker !== 0x2c) invalidImage();

    const descriptor = take(position, 9);
    position += 9;

    assertFrame(
      descriptor.readUInt16LE(0),
      descriptor.readUInt16LE(2),
      descriptor.readUInt16LE(4),
      descriptor.readUInt16LE(6),
      width,
      height,
    );

    assertAnimationBudget(++frames, width, height);

    if (descriptor[8] & 0x80) {
      position += 3 * (2 ** ((descriptor[8] & 7) + 1));
    }

    const lzwSize = take(position++, 1)[0];

    if (lzwSize < 2 || lzwSize > 8) invalidImage();

    skipSubBlocks();
  }

  invalidImage();
}

function assertPngStructure(
  fd: number, size: number, width: number, height: number,
) {
  let position = 8;
  let chunks = 0;
  let expectedFrames = 0;
  let frames = 0;
  let seenData = false;
  let sequence = 0;
  let ended = false;

  while (position < size) {
    if (++chunks > MAX_CONTAINER_CHUNKS) {
      throw new PayloadTooLargeException("PNG exceeds structure budget");
    }

    const header = exactRead(fd, position, 8, size);
    const length = header.readUInt32BE(0);
    const kind = header.toString("latin1", 4, 8);
    const payload = position + 8;
    const next = payload + length + 4;

    if (next > size) invalidImage();

    switch (kind) {
      case "IHDR":
        if (position !== 8 || length !== 13) invalidImage();
        break;

      case "acTL": {
        if (seenData || expectedFrames || length !== 8) invalidImage();

        expectedFrames = exactRead(fd, payload, 8, next)
          .readUInt32BE(0);

        assertAnimationBudget(expectedFrames, width, height);
        break;
      }

      case "fcTL": {
        if (!expectedFrames || length !== 26) invalidImage();

        const frame = exactRead(fd, payload, 26, next);

        if (
          frame.readUInt32BE(0) !== sequence++ ||
          ++frames > expectedFrames
        ) invalidImage();

        assertFrame(
          frame.readUInt32BE(12),
          frame.readUInt32BE(16),
          frame.readUInt32BE(4),
          frame.readUInt32BE(8),
          width,
          height,
        );

        if (!seenData && (
          frames !== 1 ||
          frame.readUInt32BE(4) !== width ||
          frame.readUInt32BE(8) !== height ||
          frame.readUInt32BE(12) !== 0 ||
          frame.readUInt32BE(16) !== 0
        )) invalidImage();

        if (frame[24] > 2 || frame[25] > 1) invalidImage();
        break;
      }

      case "IDAT":
        seenData = true;
        break;

      case "fdAT":
        if (!expectedFrames || !frames || !seenData || length < 4) {
          invalidImage();
        }

        if (
          exactRead(fd, payload, 4, next).readUInt32BE(0) !== sequence++
        ) invalidImage();

        break;

      case "IEND":
        if (
          !seenData ||
          length !== 0 ||
          next !== size ||
          frames !== expectedFrames
        ) invalidImage();

        ended = true;
        break;
    }

    position = next;
  }

  if (!ended) invalidImage();
}

function assertWebpStructure(
  fd: number, size: number, width: number, height: number,
) {
  let chunks = 0;
  let frames = 0;
  let extended = false;
  let animated = false;
  let animationHeader = false;
  let staticImage = false;

  function chunk(position: number, end: number) {
    if (++chunks > MAX_CONTAINER_CHUNKS) {
      throw new PayloadTooLargeException("WebP exceeds structure budget");
    }

    const header = exactRead(fd, position, 8, end);
    const kind = header.toString("latin1", 0, 4);
    const length = header.readUInt32LE(4);
    const payload = position + 8;
    const dataEnd = payload + length;
    const next = dataEnd + (length & 1);

    if (next > end) return invalidImage();

    return { kind, length, payload, dataEnd, next };
  }

  function checkBitstream(
    position: number, end: number,
    expectedWidth: number, expectedHeight: number,
  ) {
    // Reuse the existing VP8/VP8L dimension parser.
    const header = Buffer.concat([
      Buffer.alloc(12),
      exactRead(fd, position, Math.min(20, end - position), end),
    ]);

    const actual = webpDimensions(header);

    assertImageDimensions(actual.width, actual.height);

    if (
      actual.width !== expectedWidth ||
      actual.height !== expectedHeight
    ) invalidImage();
  }

  for (let position = 12; position < size;) {
    const current = chunk(position, size);

    switch (current.kind) {
      case "VP8X": {
        if (position !== 12 || extended || current.length !== 10) {
          invalidImage();
        }

        const flags = exactRead(fd, current.payload, 10, current.dataEnd)[0];

        extended = true;
        animated = Boolean(flags & 0x02);

        break;
      }

      case "ANIM":
        if (!extended || !animated || animationHeader ||
            current.length !== 6) invalidImage();

        animationHeader = true;
        break;

      case "ANMF": {
        if (!animated || !animationHeader || current.length < 24) {
          invalidImage();
        }

        const frame = exactRead(
          fd, current.payload, 16, current.dataEnd,
        );

        const x = frame.readUIntLE(0, 3) * 2;
        const y = frame.readUIntLE(3, 3) * 2;
        const frameWidth = 1 + frame.readUIntLE(6, 3);
        const frameHeight = 1 + frame.readUIntLE(9, 3);

        assertFrame(x, y, frameWidth, frameHeight, width, height);
        assertAnimationBudget(++frames, width, height);

        let bitstream = false;

        for (
          let inner = current.payload + 16;
          inner < current.dataEnd;
        ) {
          const nested = chunk(inner, current.dataEnd);

          if (nested.kind === "VP8 " || nested.kind === "VP8L") {
            if (bitstream) invalidImage();

            checkBitstream(
              inner, nested.dataEnd, frameWidth, frameHeight,
            );

            bitstream = true;
          } else if (nested.kind !== "ALPH") {
            invalidImage();
          }

          inner = nested.next;
        }

        if (!bitstream) invalidImage();

        break;
      }

      case "VP8 ":
      case "VP8L":
        if (animated || staticImage) invalidImage();

        checkBitstream(position, current.dataEnd, width, height);
        staticImage = true;
        break;
    }

    position = current.next;
  }

  if (animated) {
    if (!animationHeader || !frames || staticImage) invalidImage();
  } else if (!staticImage || frames || animationHeader) {
    invalidImage();
  }
}

function assertImageAdmission(fd: number, size: number, mimeType: string) {
  if (size > MAX_VIEWER_IMAGE_BYTES) {
    throw new PayloadTooLargeException("Image exceeds viewer file size");
  }

  const header = readBounded(fd, 0, Math.min(size, 32));

  switch (mimeType) {
    case "image/png": {
      const width = header.readUInt32BE(16);
      const height = header.readUInt32BE(20);

      assertImageDimensions(width, height);
      assertPngStructure(fd, size, width, height);
      return;
    }

    case "image/gif": {
      const width = header.readUInt16LE(6);
      const height = header.readUInt16LE(8);

      assertImageDimensions(width, height);
      assertGifStructure(fd, size, width, height);
      return;
    }

    case "image/jpeg": {
      const { width, height } = jpegDimensions(fd, size);
      assertImageDimensions(width, height);
      return;
    }

    case "image/webp": {
      const { width, height } = webpDimensions(header);

      assertImageDimensions(width, height);
      assertWebpStructure(fd, size, width, height);
      return;
    }

    default:
      invalidImage();
  }
}

export function inspectViewerContent(fd: number, generation: string | null) {
  const snapshot = viewerFingerprint(fd, generation);
  const mimeType = detectViewerMime(fd, snapshot.size);

  if (mimeType.startsWith("image/")) {
    assertImageAdmission(fd, snapshot.size, mimeType);
  }

  if (viewerFingerprint(fd, generation).identity !== snapshot.identity) {
    throw new NotFoundException("Viewer content unavailable");
  }
  return { ...snapshot, mimeType };
}
