import { PreviewIoTestFixture } from "./preview-io-test-fixture";
import { BadRequestException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import sharp from "sharp";
import { PreviewsService } from "./previews.service";
import { PreviewMedia } from "./preview-media";
import { PreviewSources } from "./preview-sources";

// Real descriptor reads + orchestration. The transaction adapter is synthetic;
// real PostgreSQL capture and real isolated decoder have separate native suites.
describe("Thumbnail source limits and isolated output admission", () => {
  let root: string;
  let imagePath: string;
  let service: PreviewsService;
  let file: Record<string, unknown>;
  let secureOpen: jest.Mock;
  let render: jest.Mock;
  let query: jest.Mock;
  let ancestorsVisible: boolean;
  let png: Buffer;

  beforeAll(async () => {
    png = await sharp({ create: { width: 20, height: 12, channels: 3, background: "#234567" } }).png().toBuffer();
  });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-thumbnail-"));
    imagePath = path.join(root, "image.png");
    fs.writeFileSync(imagePath, png);
    file = { id: 1, userId: 1, isDeleted: false, isFolder: false, mimeType: "image/png", parentId: null, storagePath: imagePath, size: png.length };
    ancestorsVisible = true;
    secureOpen = jest.fn((absolute: string) => fs.openSync(absolute,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK));
    query = jest.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.startsWith("SET LOCAL")) return [];
      if (sql.startsWith('SELECT "previewVisibilityVersion"')) return [{ previewVisibilityVersion: "0", sessionVersion: "1" }];
      if (sql.startsWith("SELECT * FROM files")) return values[1] === file.userId && !file.isDeleted ? [{ ...file }] : [];
      if (sql.includes("WITH RECURSIVE ancestor_chain")) return [{ visible: ancestorsVisible }];
      if (sql.startsWith("UPDATE files SET")) {
        [file.contentGeneration, file.contentSha256, file.contentSize, file.previewBinding] = values;
        return [];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const repo = { manager: { transaction: (run: (manager: unknown) => Promise<unknown>) => run({ query }) } };
    const storage = { resolveFilePath: () => imagePath, openReadOnlyFileSecure: secureOpen };
    const io = new PreviewIoTestFixture(storage);

    Object.assign(storage, {
      readPreviewSnapshot: io.readPreviewSnapshot.bind(io),
    });

    render = jest.fn(async () => png);
    service = new PreviewsService(repo as never, storage as never,
      new PreviewMedia(new PreviewSources(repo as never, storage as never), render));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("rejects input above 5 MiB before a decoder can run", async () => {
    fs.truncateSync(imagePath, 5 * 1024 * 1024 + 1);
    file.size = fs.statSync(imagePath).size;
    await expect(service.getThumbnail(1, 1, undefined, "1")).rejects.toBeInstanceOf(BadRequestException);
    expect(render).not.toHaveBeenCalled();
  });

  it.each(["video/mp4", "video/webm"])("offers bounded viewer thumbnail only to an authorized oversized %s", async mimeType => {
    fs.truncateSync(imagePath, 5 * 1024 * 1024 + 1);
    file.size = fs.statSync(imagePath).size;
    file.mimeType = mimeType;
    await expect(service.getThumbnail(1, 1, undefined, "1")).rejects.toMatchObject({
      response: { code: "VIDEO_THUMBNAIL_RANGE_REQUIRED" },
    });
    expect(render).not.toHaveBeenCalled();
    await expect(service.getThumbnail(2, 1, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    file.parentId = 42; ancestorsVisible = false;
    await expect(service.getThumbnail(1, 1, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("returns only validated bounded PNG bytes from the renderer", async () => {
    const output = await service.getThumbnail(1, 1, undefined, "1");
    expect(await sharp(output).metadata()).toMatchObject({ format: "png", width: 20, height: 12 });
    expect(output.length).toBeLessThanOrEqual(1024 * 1024);
    expect(render).toHaveBeenCalledWith(png, expect.any(AbortSignal));
    expect(secureOpen).toHaveBeenCalledTimes(4); // capture + authorization/identity recheck
  });

  it("rejects renderer output exceeding the 640-pixel ceiling", async () => {
    render.mockResolvedValueOnce(await sharp({ create: { width: 641, height: 1, channels: 3, background: "red" } }).png().toBuffer());
    await expect(service.getThumbnail(1, 1, undefined, "1")).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("rejects oversized renderer output", async () => {
    render.mockResolvedValueOnce(Buffer.alloc(1024 * 1024 + 1));
    await expect(service.getThumbnail(1, 1, undefined, "1")).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("rejects malformed or raw source bytes in place of PNG output", async () => {
    fs.writeFileSync(imagePath, Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("corrupt image")]));
    file.size = fs.statSync(imagePath).size;
    render.mockImplementationOnce(async (input: Buffer) => input);
    await expect(service.getThumbnail(1, 1, undefined, "1")).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
  it("rejects a MIME/header mismatch before entering the renderer", async () => {
    fs.writeFileSync(imagePath, "not an image");
    file.size = fs.statSync(imagePath).size;
    await expect(service.getThumbnail(1, 1, undefined, "1")).rejects.toBeInstanceOf(BadRequestException);
    expect(render).not.toHaveBeenCalled();
  });

  it("rejects a symlink without following it", async () => {
    const target = path.join(root, "actual.png");
    fs.renameSync(imagePath, target);
    fs.symlinkSync(target, imagePath);
    await expect(service.getThumbnail(1, 1, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    expect(render).not.toHaveBeenCalled();
  });

  it("fails closed when secure open is unavailable", async () => {
    secureOpen.mockImplementationOnce(() => { throw new Error("secure open unavailable"); });
    await expect(service.getThumbnail(1, 1, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    expect(secureOpen).toHaveBeenCalledWith(imagePath);
    expect(render).not.toHaveBeenCalled();
  });

  it("refuses images below an invisible ancestor before opening storage", async () => {
    file.parentId = 42;
    ancestorsVisible = false;
    await expect(service.getThumbnail(1, 1, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    expect(secureOpen).not.toHaveBeenCalled();
  });

  it("binds capture authorization to the requested owner", async () => {
    await expect(service.getThumbnail(2, 1, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('"userId"=$2'), [1, 2]);
    expect(secureOpen).not.toHaveBeenCalled();
  });
});
