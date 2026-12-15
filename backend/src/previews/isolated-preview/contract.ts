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
  inspectPreviewPng(data, false);
}

/** Worker-only cleanup of FFmpeg's copied EXIF. The RPC receiver stays strict. */
export function removePreviewExif(data: Buffer): Buffer {
  const exif = inspectPreviewPng(data, true);
  return exif ? Buffer.concat([data.subarray(0, exif[0]), data.subarray(exif[1])]) : data;
}

function inspectPreviewPng(data: Buffer, removeExif: boolean): [number, number] | undefined {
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
  let exif: [number, number] | undefined;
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
    } else if (removeExif && exactBytes(data, offset + 4, "eXIf")) {
      if (exif || seenData || offset === 8 || length < 8) throw new Error("Preview unavailable");
      exif = [offset, end];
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
  return exif;
}

type PreviewMime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif"
  | "video/mp4"
  | "video/quicktime"
  | "video/webm";

const MP4_BRANDS = new Set([
  "isom", "iso2", "iso3", "iso4", "iso5",
  "iso6", "iso7", "iso8", "iso9",
  "mp41", "mp42", "avc1", "avc3",
]);

const HEADER_LIMIT = 4096;
const MAX_BMFF_BOXES = 4096;
const MAX_EBML_ELEMENTS = 64;

function unsupported(): never {
  throw new Error("Preview unavailable");
}

// Проверяются границы верхнеуровневых box.
// Вложенные структуры и кодеки анализируются только sandbox decoder.
function bmffBox(data: Buffer, offset: number) {
  if (offset + 8 > data.length) unsupported();

  const type = data.toString("latin1", offset + 4, offset + 8);
  let length = data.readUInt32BE(offset);
  let header = 8;

  if (length === 1) {
    if (offset + 16 > data.length) unsupported();

    // Весь допустимый вход меньше 2^32.
    if (data.readUInt32BE(offset + 8) !== 0) unsupported();

    length = data.readUInt32BE(offset + 12);
    header = 16;
  } else if (length === 0) {
    // Только последний mdat может занимать остаток файла.
    if (type !== "mdat") unsupported();
    length = data.length - offset;
  }

  if (length < header || length > data.length - offset) {
    unsupported();
  }

  return {
    type,
    payload: offset + header,
    end: offset + length,
  };
}

function bmffMime(data: Buffer): PreviewMime {
  const first = bmffBox(data, 0);

  if (first.type !== "ftyp" ||
      first.end > HEADER_LIMIT ||
      first.end - first.payload < 8 ||
      (first.end - first.payload - 8) % 4 !== 0) {
    unsupported();
  }

  const major = data.toString(
    "latin1", first.payload, first.payload + 4,
  );

  const brands = [major];

  // После major brand следует minor version (4 байта).
  for (let offset = first.payload + 8; offset < first.end; offset += 4) {
    brands.push(data.toString("latin1", offset, offset + 4));
  }

  let mime: PreviewMime;

  if (major === "qt  ") {
    if (!brands.every(brand => brand === "qt  ")) unsupported();
    mime = "video/quicktime";
  } else {
    if (!brands.every(brand => MP4_BRANDS.has(brand))) unsupported();

    // Generic ISOBMFF brand сам по себе не доказывает MP4.
    if (!brands.includes("mp41") && !brands.includes("mp42")) {
      unsupported();
    }

    mime = "video/mp4";
  }

  let moov = false;
  let mdat = false;
  let count = 0;

  for (let offset = first.end; offset < data.length;) {
    if (++count > MAX_BMFF_BOXES) unsupported();

    const box = bmffBox(data, offset);

    // Повторная декларация типа не допускается.
    if (box.type === "ftyp") unsupported();

    if (box.type === "moov") {
      if (moov || box.end === box.payload) unsupported();
      moov = true;
    }

    if (box.type === "mdat" && box.end > box.payload) {
      mdat = true;
    }

    offset = box.end;
  }

  if (!moov || !mdat) unsupported();

  return mime;
}

// EBML VINT: максимум 4 байта для ID и 8 для размера.
// BigInt исключает потерю точности на 56-битном размере.
function ebmlVint(
  data: Buffer,
  offset: number,
  limit: number,
  id: boolean,
) {
  if (offset >= limit) unsupported();

  const first = data[offset];
  if (first === 0) unsupported();

  let marker = 0x80;
  let width = 1;

  while (!(first & marker)) {
    marker >>= 1;
    width++;
  }

  if (width > (id ? 4 : 8) || offset + width > limit) {
    unsupported();
  }

  let value = BigInt(id ? first : first & (marker - 1));

  for (let index = 1; index < width; index++) {
    value = (value << 8n) | BigInt(data[offset + index]);
  }

  const unknown = !id &&
    value === (1n << BigInt(7 * width)) - 1n;

  return { value, next: offset + width, unknown };
}

function webmMime(data: Buffer): PreviewMime {
  const size = ebmlVint(data, 4, data.length, false);

  if (size.unknown ||
      size.value > BigInt(HEADER_LIMIT) ||
      size.value > BigInt(data.length - size.next)) {
    unsupported();
  }

  const end = size.next + Number(size.value);
  const seen = new Set<bigint>();

  let docType = false;
  let count = 0;

  for (let offset = size.next; offset < end;) {
    if (++count > MAX_EBML_ELEMENTS) unsupported();

    const element = ebmlVint(data, offset, end, true);
    const length = ebmlVint(data, element.next, end, false);

    if (length.unknown ||
        length.value > BigInt(end - length.next)) {
      unsupported();
    }

    const next = length.next + Number(length.value);

    // Стандартные поля EBML Header, Void и CRC-32.
    if (element.value === 0xecn) {
      // Void может повторяться.
    } else {
      if (seen.has(element.value)) unsupported();
      seen.add(element.value);

      switch (element.value) {
        case 0x4282n: // DocType
          if (length.value !== 4n ||
              !exactBytes(data, length.next, "webm")) {
            unsupported();
          }

          docType = true;
          break;

        case 0x4286n:
        case 0x42f7n:
        case 0x42f2n:
        case 0x42f3n:
        case 0x4287n:
        case 0x4285n:
          if (length.value < 1n || length.value > 8n) {
            unsupported();
          }
          break;

        case 0xbfn: // CRC-32
          if (length.value !== 4n) unsupported();
          break;

        default:
          unsupported();
      }
    }

    offset = next;
  }

  if (!docType) unsupported();

  // Header должен описывать следующий Segment,
  // а не быть самостоятельной сигнатурой без тела.
  const segment = ebmlVint(data, end, data.length, true);

  if (segment.value !== 0x18538067n) unsupported();

  const body = ebmlVint(data, segment.next, data.length, false);
  const remaining = data.length - body.next;

  if (remaining < 1 ||
      (!body.unknown && body.value !== BigInt(remaining))) {
    unsupported();
  }

  return "video/webm";
}

// Определение MIME не использует имя файла и метаданные клиента.
export function previewMime(data: Buffer): PreviewMime {
  if (data.length < 1 || data.length > INPUT_LIMIT) unsupported();

  if (data.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";

  if (data.length >= 3 && data[0] === 255 &&
      data[1] === 216 && data[2] === 255) return "image/jpeg";

  if (exactBytes(data, 0, "RIFF") &&
      exactBytes(data, 8, "WEBP")) return "image/webp";

  if (exactBytes(data, 0, "GIF87a") ||
      exactBytes(data, 0, "GIF89a")) return "image/gif";

  if (data.length >= 12 && exactBytes(data, 4, "ftyp")) {
    return bmffMime(data);
  }

  if (data.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))) {
    return webmMime(data);
  }

  return unsupported();
}

export function previewDemuxer(data: Buffer): string {
  const formats: Record<PreviewMime, string> = {
    "image/png": "png_pipe",
    "image/jpeg": "jpeg_pipe",
    "image/webp": "webp_pipe",
    "image/gif": "gif",
    "video/mp4": "mov",
    "video/quicktime": "mov",
    "video/webm": "matroska",
  };

  return formats[previewMime(data)];
}
