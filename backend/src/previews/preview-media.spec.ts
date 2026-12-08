import { NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { PreviewMedia } from "./preview-media";
import { previewMime, previewDemuxer } from "./isolated-preview/contract";
import { PreviewSource } from "./preview-sources";
import sharp from "sharp";

// Структурные fixtures проверяют только идентификацию контейнера.
// Реальное декодирование квалифицируется отдельно в Linux AMD64.
function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, payload]);
}

function bmff(major: string, compatible: string[]): Buffer {
  return Buffer.concat([
    box("ftyp", Buffer.concat([
      Buffer.from(major, "latin1"),
      Buffer.alloc(4),
      ...compatible.map(brand => Buffer.from(brand, "latin1")),
    ])),
    box("moov", Buffer.from([0])),
    box("mdat", Buffer.from([0])),
  ]);
}

function ebml(docType: string, duplicate = false): Buffer {
  const element = Buffer.concat([
    Buffer.from([0x42, 0x82, 0x80 | docType.length]),
    Buffer.from(docType),
  ]);

  const header = duplicate
    ? Buffer.concat([element, element])
    : element;

  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | header.length]),
    header,
    Buffer.from([0x18, 0x53, 0x80, 0x67, 0x81, 0x00]),
  ]);
}

describe("Строгая идентификация медиаконтейнера", () => {
  it.each([
    ["isom", ["isom", "iso6", "iso2", "avc1", "mp41"]],
    ["mp42", ["isom", "mp42"]],
  ])("принимает MP4 с brand %s", (major, compatible) => {
    const data = bmff(major, compatible);
    expect(previewMime(data)).toBe("video/mp4");
    expect(previewDemuxer(data)).toBe("mov");
  });

  it("отличает QuickTime от MP4", () => {
    const data = bmff("qt  ", ["qt  "]);
    expect(previewMime(data)).toBe("video/quicktime");
    expect(previewDemuxer(data)).toBe("mov");
  });

  it.each([
    ["heic", ["heic", "isom"]],
    ["isom", ["isom"]],
    ["isom", ["mp41", "heic"]],
    ["isom", ["mp41", "qt  "]],
    ["qt  ", ["mp42"]],
    ["3gp4", ["mp41"]],
  ])("отклоняет недопустимые или смешанные brands %s", (major, compatible) => {
    expect(() => previewMime(bmff(major, compatible))).toThrow();
  });

  it("отклоняет усечённый, повторный и переполненный ftyp", () => {
    const valid = bmff("mp42", ["mp42"]);
    const oversized = Buffer.from(valid);
    oversized.writeUInt32BE(0xffffffff);

    const extended = Buffer.from(valid);
    extended.writeUInt32BE(1);

    for (const data of [
      valid.subarray(0, 11),
      valid.subarray(0, valid.length - 1),
      oversized,
      extended,
      Buffer.concat([valid, box("ftyp", Buffer.from("qt  "))]),
    ]) {
      expect(() => previewMime(data)).toThrow();
    }
  });

  it("принимает только точный WebM DocType", () => {
    expect(previewMime(ebml("webm"))).toBe("video/webm");
    expect(previewDemuxer(ebml("webm"))).toBe("matroska");

    for (const data of [
      ebml("matroska"),
      ebml("WEBM"),
      ebml("webm", true),
      ebml("webm").subarray(0, 8),
      ebml("webm").subarray(0, 12),
      ebml("webm").subarray(0, -1),
      Buffer.from("1a45dfa3ff", "hex"),
      Buffer.from("1a45dfa301ffffffffffffff", "hex"),
      Buffer.from("1a45dfa300", "hex"),
    ]) {
      expect(() => previewMime(data)).toThrow();
    }
  });

  it("принимает неизвестный размер streaming Segment, но не Header", () => {
    const data = ebml("webm");
    data[data.length - 2] = 0xff;
    expect(previewMime(data)).toBe("video/webm");

    data[4] = 0xff;
    expect(() => previewMime(data)).toThrow();
  });
});

// Здесь проверяется orchestration/cache, не доказательства файловой/процессной изоляции.
// Для последних используются реальные PostgreSQL и native runtime-наборы.
describe("Ограниченный кеш и выдача изолированного предпросмотра", () => {
  let png: Buffer;
  let source: PreviewSource;
  let allowed: boolean;
  let renders: number;
  let captures: number;
  let rechecks: number;
  let media: PreviewMedia;
  beforeAll(async () => { png = await sharp({ create: { width: 20, height: 12, channels: 3, background: '#123456' } }).png().toBuffer(); });
  beforeEach(() => {
    source = { userId: 1, fileId: 10, generation: 'generation1', sha256: 'hash1', binding: 'binding1',
      visibility: '0', restoreEpoch: 'epoch1', mimeType: 'image/png', data: png };
    allowed = true; renders = 0; captures = 0; rechecks = 0;
    media = new PreviewMedia({
      async capture() { captures++; if (!allowed) throw new NotFoundException(); return { ...source }; },
      async recheck(snapshot) { rechecks++; if (!allowed || snapshot.generation !== source.generation || snapshot.visibility !== source.visibility) throw new NotFoundException(); },
    }, async () => { renders++; return png; });
  });
  it('кеширует только PNG и повторяет допуск для каждого cache hit', async () => {
    expect((await media.get(1, 10, undefined, "1")).png).toEqual(png);
    expect((await media.get(1, 10, undefined, "1")).png).toEqual(png);
    expect(renders).toBe(1); expect(captures).toBe(2); expect(rechecks).toBe(2);
    allowed = false;
    await expect(media.get(1, 10, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
  });
  it('замена, visibility и restore epoch исключают прежний кеш', async () => {
    await media.get(1, 10, undefined, "1");
    source = { ...source, generation: 'generation2', sha256: 'hash2' }; await media.get(1, 10, undefined, "1");
    source = { ...source, visibility: '1' }; await media.get(1, 10, undefined, "1");
    source = { ...source, restoreEpoch: 'epoch2' }; await media.get(1, 10, undefined, "1");
    expect(renders).toBe(4);
  });
  it('ограничивает подписчиков и независимо допускает каждого принятого', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => media.get(1, 10, undefined, "1")),
    );

    const accepted = results.filter(result => result.status === "fulfilled");
    const refused = results.filter(result => result.status === "rejected");

    expect(accepted).toHaveLength(16);
    expect(refused).toHaveLength(4);

    for (const result of refused) {
      if (result.status === "rejected") {
        expect(result.reason).toMatchObject({ status: 503 });
      }
    }

    expect(renders).toBe(1);
    expect(rechecks).toBe(16);

    // После завершения нет утечки subscriber slots.
    await expect(media.get(1, 10, undefined, "1")).resolves.toMatchObject({ png });
    expect(rechecks).toBe(17);
    expect(renders).toBe(1);
  });

  it('ограничивает общую очередь до capture и восстанавливает ёмкость после ошибки', async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });

    let blocked = true;
    const capture = jest.fn(async () => {
      if (blocked) {
        await hold;
        throw new NotFoundException();
      }

      return { ...source };
    });

    media = new PreviewMedia(
      { capture, async recheck() {} },
      async () => png,
    );

    const pending = Array.from({ length: 32 }, (_, index) =>
      media.get(1, index + 1, undefined, "1"),
    );

    const observed = Promise.allSettled(pending);

    try {
      await expect(media.get(1, 33, undefined, "1"))
        .rejects.toMatchObject({ status: 503 });

      expect(capture).toHaveBeenCalledTimes(32);
    } finally {
      release();
      await observed;
    }

    for (const result of await observed) {
      expect(result).toMatchObject({
        status: "rejected",
        reason: { status: 404 },
      });
    }

    blocked = false;

    await expect(media.get(1, 10, undefined, "1"))
      .resolves.toMatchObject({ png });
  });

  it('ограничивает незавершённые cache hits до независимого admission', async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });

    let blocked = false;

    const capture = jest.fn(async () => ({ ...source }));

    const recheck = jest.fn(async () => {
      if (blocked) await hold;
    });

    const render = jest.fn(async () => png);

    media = new PreviewMedia({ capture, recheck }, render);

    await media.get(1, 10, undefined, "1");
    blocked = true;

    const pending = Array.from({ length: 32 }, () =>
      media.get(1, 10, undefined, "1"),
    );

    const observed = Promise.allSettled(pending);

    try {
      await new Promise(resolve => setImmediate(resolve));

      expect(recheck).toHaveBeenCalledTimes(33);

      await expect(media.get(1, 10, undefined, "1"))
        .rejects.toMatchObject({ status: 503 });

      expect(capture).toHaveBeenCalledTimes(33);
      expect(render).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await observed;
    }

    expect((await observed).every(result =>
      result.status === "fulfilled",
    )).toBe(true);

    blocked = false;

    await media.get(1, 10, undefined, "1");

    expect(recheck).toHaveBeenCalledTimes(34);
    expect(render).toHaveBeenCalledTimes(1);
  });
  it('не выдаёт результат после отзыва во время обработки', async () => {
    media = new PreviewMedia({ async capture() { return { ...source }; }, async recheck() { throw new NotFoundException(); } }, async () => png);
    await expect(media.get(1, 10, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
  });
  it('не принимает произвольный binary/string вместо PNG', async () => {
    media = new PreviewMedia({ async capture() { return source; }, async recheck() {} }, async () => Buffer.from('not PNG'));
    await expect(media.get(1, 10, undefined, "1")).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
  it('отказывает неподдерживаемому MIME без вызова декодера', async () => {
    source.mimeType = 'application/pdf';
    await expect(media.get(1, 10, undefined, "1")).rejects.toMatchObject({ status: 400 }); expect(renders).toBe(0);
  });
  it('не принимает изображение с video MIME за видеоконтейнер', async () => {
    source.mimeType = 'video/mp4'; source.data = png;
    await expect(media.get(1, 10, undefined, "1")).rejects.toMatchObject({ status: 400 });
    expect(renders).toBe(0);
  });
  it.each([
    ["video/mp4", bmff("qt  ", ["qt  "])],
    ["video/quicktime", bmff("mp42", ["mp42"])],
    ["video/webm", ebml("matroska")],
    ["video/webm", bmff("mp42", ["mp42"])],
    ["video/mp4", ebml("webm")],
  ])("отказывает несоответствующему контейнеру для %s до decoder", async (mime, data) => {
    source.mimeType = mime;
    source.data = data;
    await expect(media.get(1, 10, undefined, "1")).rejects.toMatchObject({ status: 400 });
    expect(renders).toBe(0);
    expect(rechecks).toBe(0);
  });

  it('отмена одного подписчика сохраняет работу для живого', async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    media = new PreviewMedia({ async capture() { return { ...source }; }, async recheck() {} }, async () => { await hold; return png; });
    const controller = new AbortController();
    const cancelled = media.get(1, 10, controller.signal, "1").catch(error => error);
    const live = media.get(1, 10, undefined, "1"); await new Promise(resolve => setImmediate(resolve));
    controller.abort(); release();
    expect(await cancelled).toMatchObject({ status: 503 }); expect((await live).png).toEqual(png);
  });
  it('два decoder job, восемь queued и отказ одиннадцатому', async () => {
    let release!: () => void; const hold = new Promise<void>(resolve => { release = resolve; });
    let running = 0; let max = 0;
    media = new PreviewMedia({ async capture(userId, fileId) { return { ...source, userId, fileId }; }, async recheck() {} }, async () => {
      running++; max = Math.max(max, running); await hold; running--; return png;
    });
    const first = Array.from({ length: 10 }, (_, index) => media.get(1, index + 1, undefined, "1"));
    await new Promise(resolve => setImmediate(resolve));
    await expect(media.get(1, 11, undefined, "1")).rejects.toBeInstanceOf(ServiceUnavailableException);
    release(); await Promise.all(first); expect(max).toBe(2);
  });
  it('TTL истекает без повторного использования старого PNG', async () => {
    const now = jest.spyOn(Date, 'now'); now.mockReturnValue(1000);
    try { await media.get(1, 10, undefined, "1"); now.mockReturnValue(62000); await media.get(1, 10, undefined, "1"); expect(renders).toBe(2); }
    finally { now.mockRestore(); }
  });
});
