import { BadRequestException, HttpException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { isSessionVersion } from "../auth/session-token";
import { PreviewSource, PreviewSources } from "./preview-sources";
import { assertPreviewPng, previewMime } from "./isolated-preview/contract";
import { renderIsolatedPreview } from "./isolated-preview/client";

export const PREVIEW_IMAGE_MIMES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
export const PREVIEW_VIDEO_MIMES = ["video/mp4", "video/webm", "video/quicktime"];
const SUPPORTED = [...PREVIEW_IMAGE_MIMES, ...PREVIEW_VIDEO_MIMES];
const MAX_MEDIA_REQUESTS = 32;
const MAX_MEDIA_SUBSCRIBERS = 16;
type Subscriber = { finish(output?: Buffer, error?: unknown): void };
type Job = { key: string; source: PreviewSource; controller: AbortController; running: boolean; subscribers: Set<Subscriber> };
type Entry = { png: Buffer; userId: number; fileId: number; state: string; expires: number };

// Singleton backend. Кеш и задания эфемерны и никогда не входят в backup/restore.
export class PreviewMedia {
  private readonly cache = new Map<string, Entry>();
  private bytes = 0;
  private readonly jobs = new Map<string, Job>();
  private readonly queue: Job[] = [];
  private active = 0;
  private requests = 0;

  constructor(private readonly sources: Pick<PreviewSources, "capture" | "recheck">,
    private readonly render: (data: Buffer, signal?: AbortSignal) => Promise<Buffer> = renderIsolatedPreview) {}

  async get(userId: number, fileId: number, signal: AbortSignal | undefined, sessionVersion: string): Promise<{ png: Buffer; mimeType: string }> {
    if (!isSessionVersion(sessionVersion)) throw new UnauthorizedException();

    // Общая граница включает capture, cache hit, decoder и final admission.
    if (signal?.aborted || this.requests >= MAX_MEDIA_REQUESTS) {
      throw new ServiceUnavailableException("Preview unavailable");
    }

    this.requests++;

    const deadline = new AbortController();
    const cancel = () => deadline.abort();
    const timer = setTimeout(cancel, 10_000);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      this.assertActive(deadline.signal);
      const source = await this.sources.capture(userId, fileId, deadline.signal);
      if (!SUPPORTED.includes(source.mimeType)) throw new BadRequestException("Preview format not supported");
      let actual: string;
      try { actual = previewMime(source.data); }
      catch { throw new BadRequestException("Preview format not supported"); }
      if (source.mimeType !== actual) throw new BadRequestException("Preview format mismatch");
      const state = `${source.restoreEpoch}:${source.visibility}`;
      const key = JSON.stringify([1, source.userId, source.fileId, source.generation, source.sha256, source.mimeType, state]);
      this.invalidate(source, key, state);
      let png: Buffer;
      const cached = this.cache.get(key);
      if (cached) {
        this.cache.delete(key); this.cache.set(key, cached);
        png = cached.png;
      } else {
        png = await this.subscribe(key, source, deadline.signal);
      }
      this.assertActive(deadline.signal);
      // Cache hit никогда не заменяет авторизацию/идентичность перед выдачей.
      await this.sources.recheck(source, deadline.signal, sessionVersion);
      this.assertActive(deadline.signal);
      return { png, mimeType: source.mimeType };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException("Preview unavailable");
    } finally {
      clearTimeout(timer); signal?.removeEventListener("abort", cancel);
      this.requests--;
    }
  }

  private invalidate(source: PreviewSource, key: string, state: string) {
    const now = Date.now();
    for (const [entryKey, entry] of this.cache) {
      if (entry.expires <= now || (entry.userId === source.userId && (
        entry.state !== state || (entry.fileId === source.fileId && entryKey !== key)
      ))) this.remove(entryKey);
    }
  }

  private remove(key: string) {
    const entry = this.cache.get(key);
    if (entry) { this.bytes -= entry.png.length; this.cache.delete(key); }
  }

  private remember(job: Job, png: Buffer) {
    this.remove(job.key);
    while (this.cache.size >= 128 || this.bytes + png.length > 32 * 1024 * 1024) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    this.cache.set(job.key, { png, userId: job.source.userId, fileId: job.source.fileId,
      state: `${job.source.restoreEpoch}:${job.source.visibility}`, expires: Date.now() + 60_000 });
    this.bytes += png.length;
  }

  private assertActive(signal: AbortSignal) {
    if (signal.aborted) throw new ServiceUnavailableException("Preview unavailable");
  }

  private subscribe(key: string, source: PreviewSource, signal: AbortSignal): Promise<Buffer> {
    this.assertActive(signal);
    let job = this.jobs.get(key);
    if (!job) {
      if (this.jobs.size >= 10) throw new ServiceUnavailableException("Preview unavailable");
      job = { key, source, controller: new AbortController(), running: false, subscribers: new Set() };
      this.jobs.set(key, job); this.queue.push(job);
    }
    if (job.controller.signal.aborted ||
        job.subscribers.size >= MAX_MEDIA_SUBSCRIBERS) {
      throw new ServiceUnavailableException("Preview unavailable");
    }
    const shared = job;
    return new Promise((resolve, reject) => {
      const subscriber: Subscriber = { finish: (output, error) => {
        shared.subscribers.delete(subscriber); signal.removeEventListener("abort", cancel);
        if (error || !output || signal.aborted) reject(error ?? new ServiceUnavailableException("Preview unavailable"));
        else resolve(output);
      } };
      const cancel = () => {
        subscriber.finish(undefined, new ServiceUnavailableException("Preview unavailable"));
        if (!shared.subscribers.size) {
          shared.controller.abort();
          if (!shared.running) {
            const index = this.queue.indexOf(shared); if (index >= 0) this.queue.splice(index, 1);
            if (this.jobs.get(key) === shared) this.jobs.delete(key);
          }
        }
      };
      shared.subscribers.add(subscriber);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      this.pump();
    });
  }

  private pump() {
    while (this.active < 2 && this.queue.length) {
      const job = this.queue.shift()!;
      job.running = true; this.active++;
      const deliver = (output?: Buffer, error?: unknown) => {
        if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
        for (const subscriber of [...job.subscribers]) subscriber.finish(output, error);
      };
      void Promise.resolve().then(() => this.render(job.source.data, job.controller.signal)).then(output => {
        this.assertActive(job.controller.signal); assertPreviewPng(output);
        this.remember(job, output); deliver(output);
      }).catch(() => deliver(undefined, new ServiceUnavailableException("Preview unavailable"))).finally(() => {
        if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
        this.active--; this.pump();
      });
    }
  }
}
