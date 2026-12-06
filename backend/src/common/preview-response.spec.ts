import { omitPreviewIdentity } from "./preview-response";

describe("Изоляция внутренних метаданных предпросмотра", () => {
  const identity = {
    contentGeneration: "generation",
    contentSha256: "a".repeat(64),
    contentSize: "100",
    previewBinding: "/storage/internal-object",
    previewVisibilityVersion: "7",
  };

  const serialize = (value: unknown) =>
    JSON.parse(JSON.stringify(value, omitPreviewIdentity));

  it("исключает внутренние поля из ответа файла", () => {
    expect(serialize({
      id: 1, name: "photo.png", size: "100", ...identity,
    })).toEqual({
      id: 1, name: "photo.png", size: "100",
    });
  });

  it("фильтрует вложенные сущности и массивы", () => {
    expect(serialize({
      success: true,
      data: [{ file: { id: 1, ...identity } }],
    })).toEqual({
      success: true,
      data: [{ file: { id: 1 } }],
    });
  });

  it("исключает даже nullable поля", () => {
    expect(serialize({
      id: 1,
      contentGeneration: null,
      previewBinding: null,
    })).toEqual({ id: 1 });
  });

  it("не изменяет исходные данные backend", () => {
    const source = { ...identity };
    serialize(source);
    expect(source).toEqual(identity);
  });

  it("сохраняет существующий формат Date и Buffer", () => {
    const source = {
      createdAt: new Date("2026-01-01T00:00:00Z"),
      data: Buffer.from([1, 2, 3]),
    };
    expect(serialize(source)).toEqual(
      JSON.parse(JSON.stringify(source)),
    );
  });

  it("сохраняет прежние публичные метаданные файла", () => {
    const source = {
      id: 1,
      name: "file.bin",
      mimeType: "application/octet-stream",
      size: "100",
      checksum: "existing-checksum",
    };
    expect(serialize(source)).toEqual(source);
  });
});
