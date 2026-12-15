import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import sharp from "sharp";
import { readSharePresentation, normalizeShareCover, setShareDefault, saveShareCover } from "./share-appearance";
import { EntityManager } from "typeorm";
import * as decoder from "../previews/isolated-preview/client";

describe("share cover boundary", () => {
  const valid = () => sharp({
    create: { width: 800, height: 600, channels: 3, background: "#9fbe63" },
  }).jpeg().withMetadata({ density: 96 }).toBuffer();
  beforeEach(async () => {
    const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: "green" } }).png().toBuffer();
    jest.spyOn(decoder, "renderIsolatedPreview").mockResolvedValue(png);
  });
  afterEach(() => jest.restoreAllMocks());
  it("delegates the JPEG to the isolated worker, returns only its bounded PNG", async () => {
    const normalized = await normalizeShareCover("data:image/jpeg;base64," + (await valid()).toString("base64"));
    const description = await sharp(normalized).metadata();
    expect(description.format).toBe("png");
    expect(decoder.renderIsolatedPreview).toHaveBeenCalledWith(expect.any(Buffer));
    expect(description.exif).toBeUndefined();
    expect(normalized.length).toBeLessThanOrEqual(1024 * 1024);
  });
  it("refuses other media, trailing junk and invalid base64", async () => {
    const disguised = await sharp({ create: { width: 1, height: 1, channels: 3, background: "red" } }).png().toBuffer();
    await expect(normalizeShareCover("data:image/jpeg;base64," + disguised.toString("base64"))).rejects.toBeInstanceOf(BadRequestException);
    await expect(normalizeShareCover("data:image/jpeg;base64,aa@!")).rejects.toBeInstanceOf(BadRequestException);
    await expect(normalizeShareCover("https://example.test/cover.jpg")).rejects.toBeInstanceOf(BadRequestException);
    await expect(normalizeShareCover("data:image/jpeg;base64," + "A".repeat(90000))).rejects.toBeInstanceOf(BadRequestException);
  });
  it("refuses to fall back to a local decoder when the worker fails or returns invalid data", async () => {
    const input = "data:image/jpeg;base64," + (await valid()).toString("base64");
    jest.mocked(decoder.renderIsolatedPreview).mockRejectedValueOnce(new Error("worker unavailable"));
    await expect(normalizeShareCover(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
    jest.mocked(decoder.renderIsolatedPreview).mockResolvedValueOnce(Buffer.from("invalid"));
    await expect(normalizeShareCover(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
  it("uses bay when admin has not selected a preset and preserves a custom cover", async () => {
    const cover = await normalizeShareCover("data:image/jpeg;base64," + (await valid()).toString("base64"));
    const query = jest.fn().mockResolvedValue([{ preset: null, cover }]);
    const manager = { query } as unknown as EntityManager;
    await expect(readSharePresentation(manager, 17)).resolves.toEqual({
      systemCover: "bay", coverImage: "data:image/png;base64," + cover.toString("base64"),
    });
    expect(query).toHaveBeenCalledWith(expect.any(String), [17]);
  });
  it("rejects unexpected preset values even when called outside HTTP", async () => {
    const query = jest.fn().mockResolvedValue([]);
    const manager = { query } as unknown as EntityManager;
    await expect(setShareDefault(manager, "unknown")).rejects.toBeInstanceOf(BadRequestException);
    expect(query).not.toHaveBeenCalled();
    await expect(setShareDefault(manager, "graphite")).resolves.toEqual({ defaultCover: "graphite" });
    expect(query).toHaveBeenCalledWith(expect.any(String), ["graphite"]);
  });
  it("stores images only for a specific share", async () => {
    const query = jest.fn().mockResolvedValue([]);
    const manager = { query } as unknown as EntityManager;
    const cover = await normalizeShareCover("data:image/jpeg;base64," + (await valid()).toString("base64"));
    await saveShareCover(manager, 51, cover);
    expect(query).toHaveBeenCalledWith(expect.any(String), [51, cover]);
  });
});
