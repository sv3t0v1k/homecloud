import { ServiceUnavailableException } from "@nestjs/common";
import sharp from "sharp";
import { PreviewsService } from "./previews.service";
import { PreviewMedia } from "./preview-media";
import { PreviewSource } from "./preview-sources";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("Thumbnail cancellation across isolated processing stages", () => {
  let png: Buffer;
  const source: PreviewSource = { userId: 1, fileId: 1, generation: "generation", sha256: "sha", binding: "binding", visibility: "0", restoreEpoch: "epoch", mimeType: "image/png", data: Buffer.from("89504e470d0a1a0a", "hex") };
  beforeAll(async () => {
    png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
  });

  it("does not replace an aborted active renderer until it actually settles", async () => {
    const decode = deferred<Buffer>();
    const bothStarted = deferred<void>();
    let decodeCalls = 0;
    const signals: AbortSignal[] = [];
    const media = new PreviewMedia({
      async capture(userId, fileId) { return { ...source, userId, fileId }; },
      async recheck() {},
    }, async (_data, signal) => {
      decodeCalls++;
      signals.push(signal!);
      if (decodeCalls === 2) bothStarted.resolve();
      return decode.promise;
    });
    const service = new PreviewsService({} as never, {} as never, media);
    const controller = new AbortController();
    const first = service.getThumbnail(1, 1, controller.signal, "1").catch(error => error);
    const second = service.getThumbnail(1, 2, undefined, "1");
    await bothStarted.promise;
    const third = service.getThumbnail(1, 3, undefined, "1");
    controller.abort();
    expect(await first).toBeInstanceOf(ServiceUnavailableException);
    expect(signals[0].aborted).toBe(true);
    expect(decodeCalls).toBe(2);
    decode.resolve(png);
    await expect(second).resolves.toEqual(png);
    await expect(third).resolves.toEqual(png);
    expect(decodeCalls).toBe(3);
    await expect(service.getThumbnail(1, 4, undefined, "1")).resolves.toEqual(png);
  });

  it("does not dispatch a renderer after cancellation during capture", async () => {
    const readStarted = deferred<void>();
    const captured = deferred<PreviewSource>();
    const render = jest.fn(async () => png);
    const media = new PreviewMedia({
      async capture() { readStarted.resolve(); return captured.promise; },
      async recheck() {},
    }, render);
    const service = new PreviewsService({} as never, {} as never, media);
    const controller = new AbortController();
    const job = service.getThumbnail(1, 1, controller.signal, "1");
    const assertion = (async () => {
      await expect(job).rejects.toBeInstanceOf(ServiceUnavailableException);
    })();
    await readStarted.promise;
    controller.abort();
    captured.resolve(source);
    await assertion;
    expect(render).not.toHaveBeenCalled();
  });

  it("does not cancel a shared renderer while another subscriber is live", async () => {
    const decode = deferred<Buffer>();
    const started = deferred<void>();
    let workerSignal: AbortSignal | undefined;
    const render = jest.fn(async (_data: Buffer, signal?: AbortSignal) => {
      workerSignal = signal; started.resolve(); return decode.promise;
    });
    const recheck = jest.fn(async () => {});
    const media = new PreviewMedia({ async capture() { return { ...source }; }, recheck }, render);
    const service = new PreviewsService({} as never, {} as never, media);
    const controller = new AbortController();
    const cancelled = service.getThumbnail(1, 1, controller.signal, "1").catch(error => error);
    const live = service.getThumbnail(1, 1, undefined, "1");
    await started.promise;
    controller.abort();
    expect(await cancelled).toBeInstanceOf(ServiceUnavailableException);
    expect(workerSignal?.aborted).toBe(false);
    decode.resolve(png);
    await expect(live).resolves.toEqual(png);
    expect(render).toHaveBeenCalledTimes(1);
    expect(recheck).toHaveBeenCalledTimes(1);
  });
});
