import { NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { PreviewMedia } from "./preview-media";
import { PreviewSource } from "./preview-sources";
import sharp from "sharp";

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
  it('дедуплицирует одинаковые работы и проверяет допуск каждого подписчика', async () => {
    await Promise.all(Array.from({ length: 20 }, () => media.get(1, 10, undefined, "1")));
    expect(renders).toBe(1); expect(rechecks).toBe(20);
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
