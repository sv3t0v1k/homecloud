// Контракт не содержит пользовательских путей, MIME, опций или команд.
export const PREVIEW_SOCKET = "/run/homecloud-preview/worker.sock";
export const INPUT_LIMIT = 5 * 1024 * 1024;
export const OUTPUT_LIMIT = 1024 * 1024;
export const DEADLINE_MS = 10_000;
export const HEALTH_DEADLINE_MS = 1_500;
export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function exactBytes(data: Buffer, offset: number, expected: string): boolean {
  return data.subarray(offset, offset + expected.length).equals(Buffer.from(expected, "ascii"));
}

export function previewHeader(magic: "HCP1" | "HCR1" | "HCH1" | "HCA1", length: number): Buffer {
  const header = Buffer.alloc(8);
  header.write(magic, 0, "ascii");
  header.writeUInt32BE(length, 4);
  return header;
}

export function assertPreviewPng(data: Buffer): void {
  if (
    data.length < 45 || data.length > OUTPUT_LIMIT ||
    !data.subarray(0, 8).equals(PNG_SIGNATURE) ||
    data.readUInt32BE(8) !== 13 || !exactBytes(data, 12, "IHDR") ||
    data.readUInt32BE(16) < 1 || data.readUInt32BE(16) > 640 ||
    data.readUInt32BE(20) < 1 || data.readUInt32BE(20) > 640 ||
    !data.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))
  ) throw new Error("Preview unavailable");
  // Проверка контейнера без декодирования IDAT в основном backend.
  // FFmpeg выдаёт только 8-bit RGB PNG без interlace/анимации/метаданных пользователя.
  if (!data.subarray(24, 29).equals(Buffer.from([8, 2, 0, 0, 0]))) throw new Error("Preview unavailable");
  let offset = 8;
  let seenData = false;
  let endedData = false;
  let chunks = 0;
  while (offset < data.length) {
    if (++chunks > 256 || offset + 12 > data.length) throw new Error("Preview unavailable");
    const length = data.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > data.length || data.readUInt32BE(end - 4) !== crc32(data.subarray(offset + 4, end - 4))) {
      throw new Error("Preview unavailable");
    }
    if (exactBytes(data, offset + 4, "IHDR")) {
      if (offset !== 8 || length !== 13) throw new Error("Preview unavailable");
    } else if (exactBytes(data, offset + 4, "pHYs")) {
      if (seenData || length !== 9) throw new Error("Preview unavailable");
    } else if (exactBytes(data, offset + 4, "IDAT")) {
      if (endedData || length === 0) throw new Error("Preview unavailable");
      seenData = true;
    } else if (exactBytes(data, offset + 4, "IEND")) {
      if (!seenData || length !== 0 || end !== data.length) throw new Error("Preview unavailable");
      endedData = true;
    } else throw new Error("Preview unavailable");
    offset = end;
  }
  if (!endedData) throw new Error("Preview unavailable");
}

export function previewDemuxer(data: Buffer): string {
  if (data.subarray(0, 8).equals(PNG_SIGNATURE)) return "png_pipe";
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return "jpeg_pipe";
  if (exactBytes(data, 0, "RIFF") && exactBytes(data, 8, "WEBP")) return "webp_pipe";
  if (exactBytes(data, 0, "GIF87a") || exactBytes(data, 0, "GIF89a")) return "gif";
  if (data.length >= 12 && exactBytes(data, 4, "ftyp")) return "mov";
  if (data.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))) return "matroska";
  throw new Error("Preview unavailable");
}
