import { BadRequestException, NotFoundException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { isSessionVersion, sessionVersionMatches } from "../auth/session-token";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { Repository } from "typeorm";
import { FileEntity } from "../entities/file.entity";
import { StorageService } from "../storage/storage.service";
import { assertVisibleAncestors } from "../files/file-visibility";
import { INPUT_LIMIT } from "./isolated-preview/contract";

export type PreviewSource = {
  userId: number; fileId: number; generation: string; sha256: string;
  binding: string; visibility: string; restoreEpoch: string; mimeType: string; data: Buffer;
};

type Subscriber = { deliver(source?: PreviewSource, error?: unknown): void };
type SourceJob = {
  key: string; userId: number; fileId: number; controller: AbortController;
  subscribers: Set<Subscriber>; running: boolean; timer: ReturnType<typeof setTimeout>;
};

export class PreviewSources {
  // Производные и задачи не сохраняются в backup. Штатный restore останавливает backend;
  // новый процесс/экземпляр создаёт новую эпоху и не может выдать прежние производные.
  private readonly restoreEpoch = randomUUID();
  private readonly pending = new Map<string, SourceJob>();
  private readonly queue: SourceJob[] = [];
  private active = false;

  constructor(private readonly files: Repository<FileEntity>, private readonly storage: StorageService) {}

  async capture(userId: number, fileId: number, signal?: AbortSignal): Promise<PreviewSource> {
    this.assertActive(signal);
    const key = `${userId}:${fileId}`;
    let job = this.pending.get(key);
    if (!job) {
      // Один I/O worker; не более 16 ожидающих. Нет фонового обхода legacy.
      if (this.pending.size >= 17) throw new ServiceUnavailableException("Preview unavailable");
      job = { key, userId, fileId, controller: new AbortController(), subscribers: new Set(), running: false,
        timer: setTimeout(() => this.cancel(job!), 10_000) };
      this.pending.set(key, job);
      this.queue.push(job);
    }
    if (job.controller.signal.aborted) throw new ServiceUnavailableException("Preview unavailable");
    const shared = job;
    return new Promise<PreviewSource>((resolve, reject) => {
      const subscriber: Subscriber = {
        deliver: (source, error) => {
          shared.subscribers.delete(subscriber);
          signal?.removeEventListener("abort", cancel);
          if (error || !source || signal?.aborted) reject(error ?? new ServiceUnavailableException("Preview unavailable"));
          else resolve(source);
        },
      };
      const cancel = () => {
        subscriber.deliver(undefined, new ServiceUnavailableException("Preview unavailable"));
        if (!shared.subscribers.size) this.cancel(shared);
      };
      shared.subscribers.add(subscriber);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      this.pump();
    });
  }

  private cancel(job: SourceJob): void {
    job.controller.abort();
    for (const subscriber of [...job.subscribers]) subscriber.deliver(undefined, new ServiceUnavailableException("Preview unavailable"));
    if (!job.running) {
      const index = this.queue.indexOf(job);
      if (index >= 0) this.queue.splice(index, 1);
      clearTimeout(job.timer);
      this.pending.delete(job.key);
    }
  }

  private pump(): void {
    if (this.active) return;
    const job = this.queue.shift();
    if (!job) return;
    this.active = true; job.running = true;
    const deliver = (source?: PreviewSource, error?: unknown) => {
      // Следующий capture обязан получить свежую авторизацию, а не присоединиться
      // к уже завершённому результату в промежутке до finally.
      if (this.pending.get(job.key) === job) this.pending.delete(job.key);
      for (const subscriber of [...job.subscribers]) subscriber.deliver(source, error);
    };
    void this.read(job.userId, job.fileId, job.controller.signal).then(
      source => deliver(source), error => deliver(undefined, error),
    ).finally(() => {
      clearTimeout(job.timer);
      if (this.pending.get(job.key) === job) this.pending.delete(job.key);
      this.active = false; this.pump();
    });
  }

  async recheck(
    source: PreviewSource,
    signal: AbortSignal | undefined,
    sessionVersion: string,
  ): Promise<void> {
    if (!isSessionVersion(sessionVersion)) throw new UnauthorizedException();
    const current = await this.capture(source.userId, source.fileId, signal);

    if (source.restoreEpoch !== this.restoreEpoch ||
      current.generation !== source.generation ||
      current.sha256 !== source.sha256 ||
      current.binding !== source.binding ||
      current.visibility !== source.visibility ||
      current.mimeType !== source.mimeType) {
      throw new NotFoundException("Preview unavailable");
    }

    // Отдельный admission каждого подписчика.
    // COMMIT является точкой линеаризации допуска ответа.
    // Декодирование и передача PNG выполняются вне блокировок.
    try {
      await this.files.manager.transaction(async manager => {
        this.assertActive(signal);

        await manager.query("SET LOCAL lock_timeout='1500ms'");
        await manager.query("SET LOCAL statement_timeout='2500ms'");
        await manager.query("SET LOCAL idle_in_transaction_session_timeout='3000ms'");

        const [owner] = await manager.query(
          'SELECT "previewVisibilityVersion", "sessionVersion" FROM users WHERE id=$1 AND "isActive"=true FOR SHARE',
          [source.userId],
        );

        if (!owner ||
          String(owner.previewVisibilityVersion) !== source.visibility) {
          throw new NotFoundException("Preview unavailable");
        }

        if (!sessionVersionMatches(sessionVersion, owner.sessionVersion)) {
          throw new UnauthorizedException();
        }

        const [file]: FileEntity[] = await manager.query(
          'SELECT * FROM files WHERE id=$1 AND "userId"=$2 AND "isDeleted"=false AND "isFolder"=false FOR SHARE',
          [source.fileId, source.userId],
        );

        if (!file ||
          file.contentGeneration !== source.generation ||
          file.contentSha256 !== source.sha256 ||
          String(file.contentSize) !== String(source.data.length) ||
          file.previewBinding !== source.binding ||
          (file.mimeType ?? "") !== source.mimeType) {
          throw new NotFoundException("Preview unavailable");
        }

        await assertVisibleAncestors(
          manager, source.userId, file.parentId ?? null,
        );

        this.assertActive(signal);
      });
    } catch (error) {
      if (error instanceof NotFoundException ||
        error instanceof UnauthorizedException ||
        error instanceof ServiceUnavailableException) throw error;

      throw new ServiceUnavailableException("Preview unavailable");
    }
  }

  private assertActive(signal?: AbortSignal) {
    if (signal?.aborted) throw new ServiceUnavailableException("Preview unavailable");
  }

  private readChunk(
    fd: number, data: Buffer, offset: number,
  ): Promise<number> {
    return new Promise<number>((resolve, reject) => fs.read(
      fd, data, offset, Math.min(256 * 1024, data.length - offset), offset,
      (error, bytes) => error ? reject(error) : resolve(bytes),
    ));
  }

  private async read(
    userId: number, fileId: number, signal: AbortSignal,
  ): Promise<PreviewSource> {
    try {
      // Первая транзакция: допуск и снимок метаданных.
      // Файловые операции не выполняются под SQL-блокировками.
      const snapshot = await this.files.manager.transaction(async manager => {
        this.assertActive(signal);

        await manager.query("SET LOCAL lock_timeout='1500ms'");
        await manager.query("SET LOCAL statement_timeout='2500ms'");
        await manager.query("SET LOCAL idle_in_transaction_session_timeout='3000ms'");

        const [owner] = await manager.query(
          'SELECT "previewVisibilityVersion" FROM users WHERE id=$1 AND "isActive"=true FOR SHARE',
          [userId],
        );

        if (!owner) throw new NotFoundException("File not found");
        this.assertActive(signal);

        const [file]: FileEntity[] = await manager.query(
          'SELECT * FROM files WHERE id=$1 AND "userId"=$2 AND "isDeleted"=false AND "isFolder"=false FOR SHARE',
          [fileId, userId],
        );

        if (!file) throw new NotFoundException("File not found");

        await assertVisibleAncestors(manager, userId, file.parentId ?? null);
        this.assertActive(signal);

        return {
          file: { ...file },
          visibility: String(owner.previewVisibilityVersion),
        };
      });

      const { file, visibility } = snapshot;
      this.assertActive(signal);

      // Чтение и проверка физического содержимого вне транзакции.
      let fd: number;

      try {
        fd = this.storage.openReadOnlyFileSecure(
          this.storage.resolveFilePath(file),
        );
      } catch {
        throw new NotFoundException("File not found");
      }

      let data: Buffer;
      let binding: string;

      try {
        const before = fs.fstatSync(fd, { bigint: true });

        if (!before.isFile() || before.nlink !== 1n ||
          before.size <= 0n ||
          before.size > BigInt(INPUT_LIMIT) ||
          String(file.size) !== String(before.size)) {
          throw new BadRequestException("Preview exceeds limits");
        }

        data = Buffer.alloc(Number(before.size));

        let offset = 0;
        const started = Date.now();

        while (offset < data.length) {
          this.assertActive(signal);

          const count = await this.readChunk(fd, data, offset);

          // Не освобождаем FD или I/O-слот до завершения чтения.
          this.assertActive(signal);

          if (!count) {
            throw new BadRequestException("Preview changed");
          }

          offset += count;

          const delay = Math.ceil(
            offset * 1000 / (16 * 1024 * 1024),
          ) - (Date.now() - started);

          if (delay > 0) {
            await new Promise(resolve => setTimeout(resolve, delay));
          }
        }

        this.assertActive(signal);

        const after = fs.fstatSync(fd, { bigint: true });

        const identify = (stat: fs.BigIntStats) => JSON.stringify([
          String(stat.dev),
          String(stat.ino),
          String(stat.size),
          String(stat.mtimeNs),
          String(stat.ctimeNs),
          String(stat.nlink),
          file.storageLocationId ?? null,
          file.relativeObjectKey ?? file.storagePath,
        ]);

        binding = identify(before);

        if (identify(after) !== binding) {
          throw new BadRequestException("Preview changed");
        }

        // Повторное защищённое открытие обнаруживает подмену пути.
        let current: number;

        try {
          current = this.storage.openReadOnlyFileSecure(
            this.storage.resolveFilePath(file),
          );
        } catch {
          throw new NotFoundException("File not found");
        }

        try {
          if (identify(fs.fstatSync(current, { bigint: true })) !== binding) {
            throw new BadRequestException("Preview changed");
          }
        } finally {
          fs.closeSync(current);
        }
      } finally {
        fs.closeSync(fd);
      }

      const sha256 = createHash("sha256").update(data).digest("hex");

      this.assertActive(signal);

      // Вторая транзакция: повторная авторизация и регистрация.
      return await this.files.manager.transaction(async manager => {
        this.assertActive(signal);

        await manager.query("SET LOCAL lock_timeout='1500ms'");
        await manager.query("SET LOCAL statement_timeout='2500ms'");
        await manager.query("SET LOCAL idle_in_transaction_session_timeout='3000ms'");

        const [owner] = await manager.query(
          'SELECT "previewVisibilityVersion" FROM users WHERE id=$1 AND "isActive"=true FOR SHARE',
          [userId],
        );

        if (!owner ||
          String(owner.previewVisibilityVersion) !== visibility) {
          throw new NotFoundException("Preview unavailable");
        }

        const [current]: FileEntity[] = await manager.query(
          'SELECT * FROM files WHERE id=$1 AND "userId"=$2 AND "isDeleted"=false AND "isFolder"=false FOR UPDATE',
          [fileId, userId],
        );

        const fields = [
          "storagePath", "storageLocationId", "relativeObjectKey",
          "parentId", "mimeType", "checksum", "contentGeneration",
          "contentSha256", "contentSize", "previewBinding",
        ] as const;

        if (!current ||
          String(current.size) !== String(file.size) ||
          fields.some(key => current[key] !== file[key])) {
          throw new NotFoundException("Preview unavailable");
        }

        await assertVisibleAncestors(
          manager, userId, current.parentId ?? null,
        );

        this.assertActive(signal);

        // Зарегистрированный SHA нельзя менять при внешней подмене.
        if ((current.contentSha256 &&
          current.contentSha256 !== sha256) ||
          (current.contentSize !== null &&
            current.contentSize !== undefined &&
            String(current.contentSize) !== String(data.length))) {
          throw new BadRequestException("Preview changed");
        }

        const generation = current.contentGeneration ?? randomUUID();

        await manager.query(
          `UPDATE files SET
            "contentGeneration"=$1,
            "contentSha256"=$2,
            "contentSize"=$3,
            "previewBinding"=$4
          WHERE id=$5 AND "userId"=$6`,
          [generation, sha256, String(data.length), binding, fileId, userId],
        );

        this.assertActive(signal);

        return {
          userId, fileId, generation, sha256, binding, visibility,
          restoreEpoch: this.restoreEpoch,
          mimeType: current.mimeType ?? "",
          data,
        };
      });
    } catch (error) {
      if (error instanceof BadRequestException ||
        error instanceof NotFoundException ||
        error instanceof ServiceUnavailableException) {
        throw error;
      }

      throw new ServiceUnavailableException("Preview unavailable");
    }
  }
}
