import { NotFoundException, UnsupportedMediaTypeException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { fstatSync, readSync } from "node:fs";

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

export function inspectViewerContent(fd: number, generation: string | null) {
  const snapshot = viewerFingerprint(fd, generation);
  const mimeType = detectViewerMime(fd, snapshot.size);
  if (viewerFingerprint(fd, generation).identity !== snapshot.identity) {
    throw new NotFoundException("Viewer content unavailable");
  }
  return { ...snapshot, mimeType };
}
