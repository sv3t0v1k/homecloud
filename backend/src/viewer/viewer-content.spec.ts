import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from "@nestjs/common";
import sharp from "sharp";
import {
  inspectViewerContent,
  MAX_VIEWER_ANIMATION_FRAMES,
  MAX_VIEWER_GIF_BYTES,
  MAX_VIEWER_IMAGE_BYTES,
  MAX_VIEWER_IMAGE_EDGE,
  MAX_VIEWER_IMAGE_PIXELS,
} from "./viewer-content";

const pdfPrefix = "%PDF-1.7\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\n";
const pdfTail = "startxref\n9\n%%EOF\n";

describe("Viewer content identity", () => {
  let directory: string;
  let filename: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "homecloud-viewer-"));
    filename = path.join(directory, "document");
  });

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("uses the descriptor signature and supports sparse files beyond 4 GiB", () => {
    fs.writeFileSync(filename, pdfPrefix + pdfTail);
    const size = 5 * 1024 ** 3;
    fs.truncateSync(filename, size);
    const writing = fs.openSync(filename, "r+");
    try {
      fs.writeSync(writing, pdfTail, size - pdfTail.length);
    } finally {
      fs.closeSync(writing);
    }
    const fd = fs.openSync(filename, "r");
    try {
      expect(inspectViewerContent(fd, null)).toMatchObject({
        mimeType: "application/pdf",
        size,
      });
      expect(inspectViewerContent(fd, "new-generation").identity)
        .not.toBe(inspectViewerContent(fd, null).identity);
    } finally {
      fs.closeSync(fd);
    }
  });

  it.each(["<svg xmlns='http://www.w3.org/2000/svg'/>", "<html>example</html>", "alert('JS')", "%PDF-1.7\ntruncated"])(
    "rejects active content regardless of claimed MIME: %s",
    (payload) => {
      fs.writeFileSync(filename, payload);
      const fd = fs.openSync(filename, "r");
      try {
        expect(() => inspectViewerContent(fd, null)).toThrow("Unsupported viewer format");
      } finally {
        fs.closeSync(fd);
      }
    },
  );


  function inspectBytes(bytes: Buffer) {
    fs.writeFileSync(filename, bytes);
    const fd = fs.openSync(filename, "r");

    try {
      return inspectViewerContent(fd, null);
    } finally {
      fs.closeSync(fd);
    }
  }

  function fixtureImage() {
    return sharp({
      create: {
        width: 32,
        height: 24,
        channels: 3,
        background: "#587d65",
      },
    });
  }

  it.each([
    "jpeg",
    "png",
    "gif",
    "webp",
  ] as const)("accepts real encoded %s files", async format => {
    const bytes = await fixtureImage().toFormat(format).toBuffer();

    expect(inspectBytes(bytes)).toMatchObject({
      mimeType: `image/${format}`,
      size: bytes.length,
    });
  });

  it("accepts progressive JPEG with metadata", async () => {
    const bytes = await fixtureImage()
      .jpeg({ progressive: true })
      .withMetadata()
      .toBuffer();

    expect(inspectBytes(bytes).mimeType).toBe("image/jpeg");
  });

  it("accepts lossless WebP", async () => {
    const bytes = await fixtureImage()
      .webp({ lossless: true })
      .toBuffer();

    expect(inspectBytes(bytes).mimeType).toBe("image/webp");
  });

  it("accepts WebP with an extended alpha canvas", async () => {
    const bytes = await sharp({
      create: {
        width: 32,
        height: 24,
        channels: 4,
        background: { r: 50, g: 100, b: 150, alpha: 0.5 },
      },
    }).webp().toBuffer();

    expect(inspectBytes(bytes).mimeType).toBe("image/webp");
  });

  it("allows a declared 48 megapixel PNG canvas", async () => {
    // Synthetic header only: proves admission policy, not decoding.
    const bytes = await fixtureImage().png().toBuffer();

    bytes.writeUInt32BE(8000, 16);
    bytes.writeUInt32BE(6000, 20);

    expect(inspectBytes(bytes).mimeType).toBe("image/png");
  });

  it("rejects a PNG above the pixel budget", async () => {
    const bytes = await fixtureImage().png().toBuffer();

    bytes.writeUInt32BE(8000, 16);
    bytes.writeUInt32BE(
      Math.floor(MAX_VIEWER_IMAGE_PIXELS / 8000) + 1,
      20,
    );

    expect(() => inspectBytes(bytes)).toThrow(PayloadTooLargeException);
  });

  it("rejects a PNG above the edge budget", async () => {
    const bytes = await fixtureImage().png().toBuffer();

    bytes.writeUInt32BE(MAX_VIEWER_IMAGE_EDGE + 1, 16);

    expect(() => inspectBytes(bytes)).toThrow(PayloadTooLargeException);
  });

  it("rejects a GIF with excessive logical canvas dimensions", async () => {
    const bytes = await fixtureImage().gif().toBuffer();

    bytes.writeUInt16LE(16000, 6);
    bytes.writeUInt16LE(16000, 8);

    expect(() => inspectBytes(bytes)).toThrow(PayloadTooLargeException);
  });

  it("rejects a JPEG with excessive SOF dimensions", async () => {
    const bytes = await fixtureImage().jpeg().toBuffer();
    const marker = bytes.indexOf(Buffer.from([0xff, 0xc0]));

    expect(marker).toBeGreaterThan(0);

    bytes.writeUInt16BE(16000, marker + 5);
    bytes.writeUInt16BE(16000, marker + 7);

    expect(() => inspectBytes(bytes)).toThrow(PayloadTooLargeException);
  });

  it("rejects a JPEG without a usable SOF header", () => {
    const bytes = Buffer.from("ffd8ffc00002ffd9", "hex");

    expect(() => inspectBytes(bytes)).toThrow(UnsupportedMediaTypeException);
  });

  it("rejects excessive VP8X canvas dimensions", () => {
    // Synthetic container header: no image decoder is invoked.
    const bytes = Buffer.alloc(30);

    bytes.write("RIFF", 0);
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write("WEBPVP8X", 8);
    bytes.writeUInt32LE(10, 16);
    bytes.writeUIntLE(15999, 24, 3);
    bytes.writeUIntLE(15999, 27, 3);

    expect(() => inspectBytes(bytes)).toThrow(PayloadTooLargeException);
  });

  it("rejects image files beyond the encoded size budget", async () => {
    const bytes = await fixtureImage().png().toBuffer();
    const trailer = bytes.subarray(-12);

    fs.writeFileSync(filename, bytes);

    const size = MAX_VIEWER_IMAGE_BYTES + 1;
    fs.truncateSync(filename, size);

    const writing = fs.openSync(filename, "r+");

    try {
      fs.writeSync(writing, trailer, 0, trailer.length, size - trailer.length);
    } finally {
      fs.closeSync(writing);
    }

    const fd = fs.openSync(filename, "r");

    try {
      expect(() => inspectViewerContent(fd, null))
        .toThrow(PayloadTooLargeException);
    } finally {
      fs.closeSync(fd);
    }
  });


  // Container fixtures exercise admission, not pixel decoding.
  function gifFixture(frames = 2) {
    const header = Buffer.from(
      "47494638396101000100800000000000ffffff",
      "hex",
    );

    const frame = Buffer.from(
      "21f90401000000002c0000000001000100000202440100",
      "hex",
    );

    return Buffer.concat([
      header,
      ...Array.from({ length: frames }, () => frame),
      Buffer.from([0x3b]),
    ]);
  }

  it("accepts a bounded multi-frame GIF", () => {
    expect(inspectBytes(gifFixture()).mimeType).toBe("image/gif");
  });

  it("rejects a GIF frame outside its logical canvas", () => {
    const bytes = gifFixture();

    const frameOffset = 19 + 8;

    expect(bytes[frameOffset]).toBe(0x2c);

    bytes.writeUInt16LE(2, frameOffset + 5);

    expect(() => inspectBytes(bytes))
      .toThrow(UnsupportedMediaTypeException);
  });

  it("rejects a GIF with excessive frame count", () => {
    expect(() => inspectBytes(
      gifFixture(MAX_VIEWER_ANIMATION_FRAMES + 1),
    )).toThrow(PayloadTooLargeException);
  });

  it("rejects a GIF exceeding the structure size budget", () => {
    fs.writeFileSync(filename, gifFixture());

    const size = MAX_VIEWER_GIF_BYTES + 1;

    fs.truncateSync(filename, size);

    const writing = fs.openSync(filename, "r+");

    try {
      fs.writeSync(writing, Buffer.from([0x3b]), 0, 1, size - 1);
    } finally {
      fs.closeSync(writing);
    }

    const fd = fs.openSync(filename, "r");

    try {
      expect(() => inspectViewerContent(fd, null))
        .toThrow(PayloadTooLargeException);
    } finally {
      fs.closeSync(fd);
    }
  });

  function pngChunk(kind: string, payload: Buffer) {
    const bytes = Buffer.alloc(payload.length + 12);

    bytes.writeUInt32BE(payload.length, 0);
    bytes.write(kind, 4);
    payload.copy(bytes, 8);

    // CRC is intentionally omitted: this is a structure fixture.
    return bytes;
  }

  async function apngFixture(frameWidth = 32, frames = 1) {
    const original = await fixtureImage().png().toBuffer();

    const control = Buffer.alloc(8);
    control.writeUInt32BE(frames, 0);

    const frame = Buffer.alloc(26);
    frame.writeUInt32BE(frameWidth, 4);
    frame.writeUInt32BE(24, 8);

    return Buffer.concat([
      original.subarray(0, 33),
      pngChunk("acTL", control),
      pngChunk("fcTL", frame),
      original.subarray(33),
    ]);
  }

  it("accepts an APNG container within its frame budget", async () => {
    expect(inspectBytes(await apngFixture()).mimeType).toBe("image/png");
  });

  it("rejects an APNG frame outside its canvas", async () => {
    const bytes = await apngFixture(33);

    expect(() => inspectBytes(bytes))
      .toThrow(UnsupportedMediaTypeException);
  });

  it("rejects an APNG with excessive declared frame count", async () => {
    const bytes = await apngFixture(
      32, MAX_VIEWER_ANIMATION_FRAMES + 1,
    );

    expect(() => inspectBytes(bytes))
      .toThrow(PayloadTooLargeException);
  });

  it("rejects an APNG frame count mismatch", async () => {
    const bytes = await apngFixture(32, 2);

    expect(() => inspectBytes(bytes))
      .toThrow(UnsupportedMediaTypeException);
  });

  function riffChunk(kind: string, payload: Buffer) {
    const bytes = Buffer.alloc(
      8 + payload.length + (payload.length & 1),
    );

    bytes.write(kind, 0);
    bytes.writeUInt32LE(payload.length, 4);
    payload.copy(bytes, 8);

    return bytes;
  }

  async function animatedWebpFixture(
    frameWidth = 32,
    canvasWidth = 32,
  ) {
    const image = await fixtureImage()
      .webp({ lossless: true })
      .toBuffer();

    const extended = Buffer.alloc(10);

    extended[0] = 0x02;
    extended.writeUIntLE(canvasWidth - 1, 4, 3);
    extended.writeUIntLE(23, 7, 3);

    const frame = Buffer.alloc(16);

    frame.writeUIntLE(frameWidth - 1, 6, 3);
    frame.writeUIntLE(23, 9, 3);

    const body = Buffer.concat([
      Buffer.from("WEBP"),
      riffChunk("VP8X", extended),
      riffChunk("ANIM", Buffer.alloc(6)),
      riffChunk("ANMF", Buffer.concat([
        frame,
        image.subarray(12),
      ])),
    ]);

    const header = Buffer.alloc(8);

    header.write("RIFF", 0);
    header.writeUInt32LE(body.length, 4);

    return Buffer.concat([header, body]);
  }

  it("accepts a bounded animated WebP container", async () => {
    const bytes = await animatedWebpFixture();

    expect(inspectBytes(bytes).mimeType).toBe("image/webp");
  });

  it("rejects a WebP animation frame outside its canvas", async () => {
    const bytes = await animatedWebpFixture(33, 32);

    expect(() => inspectBytes(bytes))
      .toThrow(UnsupportedMediaTypeException);
  });

  it("rejects a WebP nested bitstream dimension mismatch", async () => {
    const bytes = await animatedWebpFixture(31, 32);

    expect(() => inspectBytes(bytes))
      .toThrow(UnsupportedMediaTypeException);
  });

  it("changes identity when a same-size historical object is replaced", () => {
    fs.writeFileSync(filename, pdfPrefix + pdfTail);
    const original = fs.openSync(filename, "r");
    fs.renameSync(filename, filename + ".old");
    fs.writeFileSync(filename, pdfPrefix.replace("1.7", "1.6") + pdfTail);
    const replacement = fs.openSync(filename, "r");
    try {
      expect(inspectViewerContent(original, null).identity)
        .not.toBe(inspectViewerContent(replacement, null).identity);
    } finally {
      fs.closeSync(original);
      fs.closeSync(replacement);
    }
  });
});
