import { createHash } from "node:crypto";
import { PreviewIoTestFixture } from "./preview-io-test-fixture";
import { BadRequestException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import sharp from "sharp";
import { PreviewsService } from "./previews.service";
import { PreviewMedia, PREVIEW_IMAGE_MIMES, PREVIEW_VIDEO_MIMES } from "./preview-media";
import { PreviewSource, PreviewSources } from "./preview-sources";
import { StorageService } from "../storage/storage.service";

// Минимальные структурные fixtures для проверки dispatch.
// Реальные медиаданные проверяются native IPC и HTTP API.
function videoFixture(mime: string): Buffer {
  if (mime === "video/webm") {
    return Buffer.from(
      "1a45dfa3874282847765626d185380678100",
      "hex",
    );
  }

  if (mime === "video/mp4") {
    return Buffer.from(
      "00000014667479706d703432000000006d703432" +
      "000000096d6f6f7600" +
      "000000096d64617400",
      "hex",
    );
  }

  if (mime === "video/quicktime") {
    return Buffer.from(
      "0000001466747970717420200000000071742020" +
      "000000096d6f6f7600" +
      "000000096d64617400",
      "hex",
    );
  }

  throw new Error("Unsupported video fixture");
}

// Здесь проверяется маршрутизация и выдача; декодирование выполняет отдельный
// worker и квалифицируется реальными native IPC/FFmpeg tests.
describe("PreviewsService — isolated media dispatch", () => {
  let png: Buffer;
  let mimeType: string;
  let source: PreviewSource;
  let capture: jest.Mock;
  let recheck: jest.Mock;
  let render: jest.Mock;
  let findOne: jest.Mock;
  let transaction: jest.Mock;
  let storage: { resolveFilePath: jest.Mock; openReadOnlyFileSecure: jest.Mock };
  let service: PreviewsService;
  let transactionActive: boolean;
  let decodeTransactions: boolean[];

  beforeAll(async () => {
    png = await sharp({ create: { width: 20, height: 12, channels: 3, background: "#123456" } }).png().toBuffer();
  });
  beforeEach(() => {
    mimeType = "image/png";
    source = { userId: 1, fileId: 10, generation: "generation", sha256: "sha", binding: "binding", visibility: "0", restoreEpoch: "epoch", mimeType, data: Buffer.from("89504e470d0a1a0a", "hex") };
    transactionActive = false;
    decodeTransactions = [];
    findOne = jest.fn(async () => ({ id: 10, userId: 1, isDeleted: false, isFolder: false, parentId: null, mimeType }));
    transaction = jest.fn(async callback => {
      transactionActive = true;
      try { return await callback({ findOne, query: async (sql: string, params?: unknown[]) => sql.includes("SELECT pg_backend_pid()") ? [{ pid: 4321, marker: params?.[0] }] : [{ id: 1, visible: true, sessionVersion: "1", previewVisibilityVersion: "0" }] }); }
      finally { transactionActive = false; }
    });
    capture = jest.fn(async () => ({ ...source, mimeType, data: mimeType.startsWith("video/")
      ? videoFixture(mimeType)
      : mimeType === "image/jpeg" ? Buffer.from("ffd8ff", "hex")
      : mimeType === "image/webp" ? Buffer.from("RIFF0000WEBP")
      : mimeType === "image/gif" ? Buffer.from("GIF89a") : source.data }));
    recheck = jest.fn(async () => {});
    render = jest.fn(async () => { decodeTransactions.push(transactionActive); return png; });
    storage = { resolveFilePath: jest.fn(), openReadOnlyFileSecure: jest.fn() };
    service = new PreviewsService({ manager: { transaction } } as never, storage as never,
      new PreviewMedia({ capture, recheck }, render));
  });

  it.each([...PREVIEW_IMAGE_MIMES, ...PREVIEW_VIDEO_MIMES])("returns bounded PNG media DTO for %s", async mime => {
    mimeType = mime;
    const result = await service.getPreview(1, 10, undefined, "1");
    expect(result).toMatchObject({ type: PREVIEW_VIDEO_MIMES.includes(mime) ? "video" : "image", mimeType: "image/png", content: png });
    expect(Buffer.isBuffer(result.content)).toBe(true);
    expect(capture).toHaveBeenCalledWith(1, 10, expect.any(AbortSignal));
    expect(render).toHaveBeenCalledWith(expect.any(Buffer), expect.any(AbortSignal));
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(decodeTransactions).toEqual([false]);
    expect(storage.openReadOnlyFileSecure).not.toHaveBeenCalled();
  });

  it.each([
    ["video/mp4", "00000000667479706d703432"],
    ["video/quicktime", "00000000667479706d703432"],
    ["video/webm", "1a45dfa3"],
  ])("rejects legacy magic-only fixture for %s", async (mime, hex) => {
    mimeType = mime;
    capture.mockResolvedValueOnce({
      ...source,
      mimeType,
      data: Buffer.from(hex, "hex"),
    });

    await expect(service.getPreview(1, 10, undefined, "1"))
      .rejects.toBeInstanceOf(BadRequestException);

    expect(render).not.toHaveBeenCalled();
    expect(recheck).not.toHaveBeenCalled();
  });

  it("returns PNG bytes from the shared thumbnail media boundary", async () => {
    await expect(service.getThumbnail(1, 10, undefined, "1")).resolves.toEqual(png);
    expect(render).toHaveBeenCalledTimes(1);
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("propagates capture input-limit refusal without decoding", async () => {
    capture.mockRejectedValueOnce(new BadRequestException("Preview exceeds limits"));
    await expect(service.getThumbnail(1, 10, undefined, "1")).rejects.toBeInstanceOf(BadRequestException);
    expect(render).not.toHaveBeenCalled();
  });

  it.each([new NotFoundException(), new ServiceUnavailableException()])("fails closed when source capture fails: %p", async error => {
    capture.mockRejectedValueOnce(error);
    await expect(service.getThumbnail(1, 10, undefined, "1")).rejects.toBe(error);
    expect(render).not.toHaveBeenCalled();
  });

  it("denies the completed output if authorization is revoked before recheck", async () => {
    recheck.mockRejectedValueOnce(new NotFoundException());
    await expect(service.getPreview(1, 10, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("maps decoder errors to a sanitized unavailable response", async () => {
    render.mockRejectedValueOnce(new Error("/private/source decoder stderr"));
    await expect(service.getPreview(1, 10, undefined, "1")).rejects.toMatchObject({ status: 503, message: "Preview unavailable" });
    expect(recheck).not.toHaveBeenCalled();
  });

  it("rejects unsupported MIME without invoking the isolated renderer", async () => {
    mimeType = "application/pdf";
    await expect(service.getPreview(1, 10, undefined, "1")).resolves.toMatchObject({ type: "unsupported", mimeType: "text/plain" });
    expect(capture).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
  });

  it("rejects deleted metadata without opening storage", async () => {
    findOne.mockResolvedValueOnce(null);
    await expect(service.getPreview(1, 10, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.openReadOnlyFileSecure).not.toHaveBeenCalled();
  });

  it("rejects invisible text ancestry before opening storage", async () => {
    mimeType = "text/plain";
    findOne.mockResolvedValueOnce({ id: 10, userId: 1, isDeleted: false, isFolder: false, parentId: 42, mimeType });
    transaction.mockImplementationOnce(async callback => callback({ findOne,
      query: async (sql: string, params?: unknown[]) => sql.includes("SELECT pg_backend_pid()") ? [{ pid: 4321, marker: params?.[0] }] : sql.includes("WITH RECURSIVE ancestor_chain") ? [{ visible: false }] : [{ id: 1, sessionVersion: "1", previewVisibilityVersion: "0" }],
    }));
    await expect(service.getPreview(1, 10, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.openReadOnlyFileSecure).not.toHaveBeenCalled();
  });
});

describe("PreviewsService logical placement with the real storage resolver", () => {
  let root: string;
  let storage: StorageService;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-preview-placement-"));
    storage = new StorageService(new ConfigService({ STORAGE_PATH: root }));
    jest.spyOn(storage, "openReadOnlyFileSecure").mockImplementation(absolute =>
      fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK));

    const io = new PreviewIoTestFixture(storage);

    jest.spyOn(storage, "readPreviewSnapshot")
      .mockImplementation(io.readPreviewSnapshot.bind(io));
  });
  afterEach(async () => {
    await storage.onModuleDestroy();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reads logical text placement and refuses a mismatched storage bridge", async () => {
    const target = path.join(root, "text.txt");
    fs.writeFileSync(target, "logical preview");
    const file = { id: 1, userId: 1, isDeleted: false, isFolder: false, mimeType: "text/plain", size: Buffer.byteLength("logical preview"), ...storage.placementForPath(target) };
    const findOne = jest.fn().mockResolvedValue(file);
    const repo = { manager: { transaction: async (run: (manager: unknown) => Promise<unknown>) => run({ findOne, query: async (sql: string, params?: unknown[]) => sql.includes("SELECT pg_backend_pid()") ? [{ pid: 4321, marker: params?.[0] }] : [{ id: 1, visible: true, sessionVersion: "1", previewVisibilityVersion: "0" }] }) } };
    const service = new PreviewsService(repo as never, storage);
    expect(await service.getPreview(1, 1, undefined, "1")).toMatchObject({ content: "logical preview", type: "text" });
    file.storagePath = path.join(root, "other.txt");
    fs.writeFileSync(file.storagePath, "wrong");
    await expect(service.getPreview(1, 1, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
  });

  function registeredText(bytes: Buffer) {
    const target = path.join(root, "text.txt");
    fs.writeFileSync(target, bytes);

    const file = {
      id: 1,
      userId: 1,
      isDeleted: false,
      isFolder: false,
      mimeType: "text/plain",
      size: bytes.length,
      contentSize: String(bytes.length),
      contentSha256: createHash("sha256")
        .update(bytes).digest("hex"),
      ...storage.placementForPath(target),
    };

    const repo = {
      manager: {
        transaction: async (
          run: (manager: unknown) => Promise<unknown>,
        ) => run({
          findOne: async () => ({ ...file }),
          query: async (sql: string, params?: unknown[]) =>
            sql.includes("SELECT pg_backend_pid()")
              ? [{ pid: 4321, marker: params?.[0] }]
              : [{
                  id: 1,
                  sessionVersion: "1",
                  previewVisibilityVersion: "0",
                }],
        }),
      },
    };

    return { service: new PreviewsService(repo as never, storage), target };
  }

  it.each([
    ["empty", () => Buffer.alloc(0), "", false],
    ["truncated UTF-8", () => Buffer.concat([
      Buffer.alloc(5 * 1024 * 1024 - 1, 65),
      Buffer.from("🙂"),
    ]), "A".repeat(5 * 1024 * 1024 - 1), true],
    ["UTF-8 BOM and line breaks", () => Buffer.from("\uFEFFПривет\r\n東京\t🙂\n"), "Привет\r\n東京\t🙂\n", false],
    ["malformed UTF-8", () => Buffer.from([0x61, 0xf0, 0x9f]), null, false],
    ["UTF-16", () => Buffer.from("\uFEFFПривет", "utf16le"), null, false],
    ["binary data", () => Buffer.from([0x41, 0x00, 0x42]), null, false],
  ] as const)(
    "preserves bounded text preview contract: %s",
    async (_scenario, makeBytes, content, truncated) => {
      const { service } = registeredText(makeBytes());
      const expected = content === null
        ? { type: "unsupported", reason: "invalid-text" }
        : { type: "text", content, truncated };

      await expect(service.getPreview(1, 1, undefined, "1"))
        .resolves.toMatchObject(expected);
    },
  );

  it("rejects replaced text when its registered digest changes", async () => {
    const { service, target } = registeredText(Buffer.from("original"));
    await expect(service.getPreview(1, 1, undefined, "1"))
      .resolves.toMatchObject({ type: "text", content: "original" });

    fs.writeFileSync(target, "replaced");

    await expect(service.getPreview(1, 1, undefined, "1"))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it("refuses mismatched image placement through real source capture", async () => {
    const target = path.join(root, "image.png");
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    fs.writeFileSync(target, png);
    const file = { id: 1, userId: 1, mimeType: "image/png", size: png.length, contentGeneration: "00000000-0000-4000-8000-000000000001", ...storage.placementForPath(target) };
    const repo = { manager: { transaction: async (run: (manager: unknown) => Promise<unknown>) => run({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.startsWith("SELECT * FROM files")) return [file];
        if (sql.includes("previewVisibilityVersion")) {
          return [{
            previewVisibilityVersion: "0",
            sessionVersion: "1",
          }];
        }
        if (sql.startsWith("UPDATE files SET")) {
          Object.assign(file, {
            contentGeneration: params?.[0],
            contentSha256: params?.[1],
            contentSize: params?.[2],
            previewBinding: params?.[3],
          });
        }
        return [];
      },
    }) } };
    const render = jest.fn(async () => png);
    const media = new PreviewMedia(new PreviewSources(repo as never, storage), render);
    const service = new PreviewsService(repo as never, storage, media);
    await expect(service.getThumbnail(1, 1, undefined, "1")).resolves.toEqual(png);
    file.storagePath = path.join(root, "other.png");
    await expect(service.getThumbnail(1, 1, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    expect(render).toHaveBeenCalledTimes(1);
  });
});
