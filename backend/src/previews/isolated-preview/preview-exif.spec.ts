import { assertPreviewPng, removePreviewExif } from "./contract";

function chunk(type: string, value: Buffer) {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(value.length);
  const bytes = Buffer.concat([Buffer.from(type, "ascii"), value]);
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([size, bytes, checksum]);
}
const signature = Buffer.from("89504e470d0a1a0a", "hex");
const ihdr = chunk("IHDR", Buffer.from("00000001000000010802000000", "hex"));
const idat = chunk("IDAT", Buffer.from("789c63606060000000040001", "hex"));
const iend = chunk("IEND", Buffer.alloc(0));
const exif = chunk("eXIf", Buffer.from("49492a0008000000000000000000", "hex"));
const clean = Buffer.concat([signature, ihdr, idat, iend]);

it("strips EXIF only inside the worker, preserving the pixels and strict receiver", () => {
  const incoming = Buffer.concat([signature, ihdr, exif, idat, iend]);
  expect(() => assertPreviewPng(incoming)).toThrow();
  expect(removePreviewExif(incoming)).toEqual(clean);
  expect(() => assertPreviewPng(removePreviewExif(incoming))).not.toThrow();
  expect(removePreviewExif(clean)).toBe(clean);
});

it("still rejects damaged EXIF and other unexpected chunks", () => {
  const damaged = Buffer.from(exif);
  damaged[9] ^= 0x80;
  for (const extra of [damaged, chunk("tEXt", Buffer.from("secret")), exif.subarray(0, -3)]) {
    expect(() => removePreviewExif(Buffer.concat([signature, ihdr, extra, idat, iend]))).toThrow();
  }
});
