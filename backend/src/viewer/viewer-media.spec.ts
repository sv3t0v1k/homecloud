import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { fileTypeFromBuffer } from "../uploads/file-type.loader";

import {
  inspectViewerOriginal,
  MAX_MEDIA_PROBE_BYTES,
} from "./viewer-media";

jest.mock("../uploads/file-type.loader", () => ({
  fileTypeFromBuffer: jest.fn(),
}));

const detector = jest.mocked(fileTypeFromBuffer);

type Detection = NonNullable<
  Awaited<ReturnType<typeof fileTypeFromBuffer>>
>;

function mp4() {
  const bytes = Buffer.alloc(24);

  bytes.writeUInt32BE(24, 0);
  bytes.write("ftyp", 4);
  bytes.write("isom", 8);
  bytes.write("isom", 16);
  bytes.write("mp42", 20);

  return bytes;
}

function webm() {
  const bytes = Buffer.alloc(32);

  bytes.writeUInt32BE(0x1a45dfa3);

  return bytes;
}

function ogg() {
  const bytes = Buffer.alloc(32);

  bytes.write("OggS");

  return bytes;
}

function wave() {
  const bytes = Buffer.alloc(44);

  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVE", 8);

  return bytes;
}

function flac() {
  const bytes = Buffer.alloc(32);

  bytes.write("fLaC");

  return bytes;
}

function mp3() {
  return Buffer.from([
    0xff, 0xfb, 0x90, 0x64,
    0, 0, 0, 0,
  ]);
}

describe("Viewer media admission", () => {
  let directory: string;
  let filename: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "homecloud-media-"),
    );

    filename = path.join(directory, "original");

    detector.mockReset();
  });

  afterEach(() => {
    fs.rmSync(directory, {
      recursive: true,
      force: true,
    });
  });

  async function inspect(
    bytes: Buffer,
    size = bytes.length,
  ) {
    fs.writeFileSync(filename, bytes);

    if (size !== bytes.length) {
      fs.truncateSync(filename, size);
    }

    const fd = fs.openSync(filename, "r");

    try {
      return await inspectViewerOriginal(
        fd,
        "fixture-generation",
      );
    } finally {
      fs.closeSync(fd);
    }
  }

  const allowed = [
    [mp4(), "mp4", "video/mp4", "video/mp4"],
    [mp4(), "m4a", "audio/x-m4a", "audio/mp4"],
    [webm(), "webm", "video/webm", "video/webm"],
    [ogg(), "opus", "audio/opus", "audio/ogg"],
    [ogg(), "opus", "audio/ogg; codecs=opus", "audio/ogg"],
    [ogg(), "ogg", "audio/ogg", "audio/ogg"],
    [ogg(), "ogv", "video/ogg", "video/ogg"],
    [wave(), "wav", "audio/vnd.wave", "audio/wav"],
    [flac(), "flac", "audio/flac", "audio/flac"],
    [mp3(), "mp3", "audio/mpeg", "audio/mpeg"],
  ] as const;

  it.each(allowed)(
    "admits media family %j with detected extension %s",
    async (bytes, ext, mime, expected) => {
      detector.mockResolvedValue({
        ext,
        mime,
      } as Detection);

      const result = await inspect(bytes);

      expect(result.mimeType).toBe(expected);
      expect(result.size).toBe(bytes.length);
      expect(result.identity).toMatch(/^[a-f0-9]{64}$/);

      expect(detector).toHaveBeenCalledTimes(1);
    },
  );

  it("reads at most 4100 bytes of a sparse 5 GiB media file", async () => {
    detector.mockResolvedValue({
      ext: "mp4",
      mime: "video/mp4",
    });

    const size = 5 * 1024 ** 3;

    const result = await inspect(mp4(), size);

    expect(result.size).toBe(size);

    expect(detector).toHaveBeenCalledTimes(1);

    expect(detector.mock.calls[0][0].byteLength)
      .toBe(MAX_MEDIA_PROBE_BYTES);
  });

  it.each([
    "<html><script>alert(1)</script></html>",
    "<svg xmlns='http://www.w3.org/2000/svg'/>",
    "alert('JS')",
    "%PDF-1.7\ntruncated",
    "PK\x03\x04archive",
    "",
  ])("rejects non-media before invoking file-type: %s", async payload => {
    await expect(
      inspect(Buffer.from(payload)),
    ).rejects.toThrow("Unsupported viewer format");

    expect(detector).not.toHaveBeenCalled();
  });

  it("rejects a malformed ftyp box before classification", async () => {
    const bytes = mp4();

    bytes.writeUInt32BE(4096, 0);

    await expect(inspect(bytes))
      .rejects.toThrow("Unsupported viewer format");

    expect(detector).not.toHaveBeenCalled();
  });

  it("rejects a truncated RIFF declaration", async () => {
    const bytes = wave();

    bytes.writeUInt32LE(4096, 4);

    await expect(inspect(bytes))
      .rejects.toThrow("Unsupported viewer format");

    expect(detector).not.toHaveBeenCalled();
  });

  it.each([
    "text/html",
    "image/svg+xml",
    "application/octet-stream",
    "video/quicktime",
    "image/avif",
    "audio/mpeg",
  ])("rejects an unapproved or mismatched MP4 MIME: %s", async mime => {
    detector.mockResolvedValue({
      ext: "mp4",
      mime,
    } as Detection);

    await expect(inspect(mp4()))
      .rejects.toThrow("Unsupported viewer format");
  });

  it.each([
    "audio/ogg; codecs=unknown",
    "audio/ogg; charset=utf-8",
    "audio/ogg; codecs=opus; unexpected=true",
    "text/html",
  ])("rejects an unapproved Ogg MIME: %s", async mime => {
    detector.mockResolvedValue({
      ext: "opus",
      mime,
    } as Detection);

    await expect(inspect(ogg()))
      .rejects.toThrow("Unsupported viewer format");
  });

  it("rejects when classification is inconclusive", async () => {
    detector.mockResolvedValue(undefined);

    await expect(inspect(mp4()))
      .rejects.toThrow("Unsupported viewer format");
  });

  it("fails closed when the detector throws", async () => {
    detector.mockRejectedValue(
      new Error("invalid container"),
    );

    await expect(inspect(mp4()))
      .rejects.toThrow("Unsupported viewer format");
  });

  it("rejects a filesystem mutation during asynchronous classification", async () => {
    detector.mockImplementation(async () => {
      fs.appendFileSync(filename, Buffer.from([0]));

      return {
        ext: "mp4",
        mime: "video/mp4",
      };
    });

    await expect(inspect(mp4()))
      .rejects.toThrow("Viewer content unavailable");
  });

  it("preserves the existing PDF admission without invoking file-type", async () => {
    const bytes = Buffer.from(
      "%PDF-1.7\nxref\n0 1\n0000000000 65535 f \n" +
      "trailer\n<< /Size 1 >>\nstartxref\n9\n%%EOF\n",
    );

    const result = await inspect(bytes);

    expect(result.mimeType).toBe("application/pdf");
    expect(detector).not.toHaveBeenCalled();
  });
});
