import { BadRequestException, NotFoundException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { hasActiveAuthFamily } from "../auth/auth-family";
import type { UserInfo } from "../auth/jwt.strategy";
import { isSessionVersion, sessionVersionMatches } from "../auth/session-token";
import { randomUUID } from "node:crypto";
import { Repository } from "typeorm";
import { FileEntity } from "../entities/file.entity";
import { StorageService } from "../storage/storage.service";
import { assertVisibleAncestors } from "../files/file-visibility";
import { INPUT_LIMIT } from "./isolated-preview/contract";

export type PreviewSource = {
  userId: number; fileId: number; generation: string; sha256: string;
  binding: string; visibility: string; restoreEpoch: string; mimeType: string; data: Buffer; name?: string;
};

const MAX_SOURCE_SUBSCRIBERS = 16;
const MAX_ACTIVE_ADMISSIONS = 4;
const MAX_QUEUED_ADMISSIONS = 12;
const ADMISSION_QUEUE_TIMEOUT_MS = 5000;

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
  private activeAdmissions = 0;
  private readonly admissionWaiters: Array<() => void> = [];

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
    if (job.controller.signal.aborted ||
        job.subscribers.size >= MAX_SOURCE_SUBSCRIBERS) {
      throw new ServiceUnavailableException("Preview unavailable");
    }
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

  // Слот удерживается до завершения фактического admission,
  // включая повторное чтение и SQL COMMIT/ROLLBACK.
  // Отмена клиента не освобождает выполняющуюся SQL-транзакцию раньше времени.
  private async withAdmissionSlot(
    run: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    this.assertActive(signal);

    if (this.activeAdmissions >= MAX_ACTIVE_ADMISSIONS) {
      if (this.admissionWaiters.length >= MAX_QUEUED_ADMISSIONS) {
        throw new ServiceUnavailableException("Preview unavailable");
      }

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout>;

        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
        };

        const wake = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };

        const cancel = () => {
          if (settled) return;
          settled = true;

          const index = this.admissionWaiters.indexOf(wake);
          if (index >= 0) this.admissionWaiters.splice(index, 1);

          cleanup();
          reject(new ServiceUnavailableException("Preview unavailable"));
        };

        timer = setTimeout(cancel, ADMISSION_QUEUE_TIMEOUT_MS);
        this.admissionWaiters.push(wake);
        signal?.addEventListener("abort", cancel, { once: true });

        if (signal?.aborted) cancel();
      });
    } else {
      this.activeAdmissions++;
    }

    try {
      this.assertActive(signal);
      await run();
      this.assertActive(signal);
    } finally {
      // FIFO: передаём уже занятый слот следующему waiter.
      const next = this.admissionWaiters.shift();

      if (next) next();
      else this.activeAdmissions--;
    }
  }

  async recheck(
    source: PreviewSource,
    signal: AbortSignal | undefined,
    sessionVersion: string,
    officeActor?: UserInfo,
  ): Promise<void> {
    if (!isSessionVersion(sessionVersion)) throw new UnauthorizedException();

    // Допуск не дедуплицируется: у каждого запроса своя версия сессии.
    await this.withAdmissionSlot(
      () => this.recheckAdmitted(source, signal, sessionVersion, officeActor),
      signal,
    );
  }

  private async recheckAdmitted(
    source: PreviewSource,
    signal: AbortSignal | undefined,
    sessionVersion: string,
    officeActor?: UserInfo,
  ): Promise<void> {
    const current = await this.capture(source.userId, source.fileId, signal);

    this.assertActive(signal);

    if (source.restoreEpoch !== this.restoreEpoch ||
      current.generation !== source.generation ||
      current.sha256 !== source.sha256 ||
      current.binding !== source.binding ||
      current.visibility !== source.visibility ||
      current.mimeType !== source.mimeType || (officeActor && current.name !== source.name)) {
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

        if (officeActor && (officeActor.userId !== source.userId ||
            (officeActor.authFamilyId ? !await hasActiveAuthFamily(manager, source.userId, officeActor.authFamilyId) :
            !(await manager.query('SELECT id FROM users WHERE id=$1 AND NOT "legacyAccessRevoked"', [source.userId])).length))) {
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
          (file.mimeType ?? "") !== source.mimeType || (officeActor && file.name !== source.name)) {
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

      // The isolated decoder receives a complete bounded input; never enlarge
      // it to hold ordinary videos. The UI can request one native-range frame
      // only for authorized, oversized formats supported by the existing viewer.
      if (!file.isFolder && ["video/mp4", "video/webm"].includes(file.mimeType ?? "") &&
          /^[0-9]{1,19}$/.test(String(file.size)) && BigInt(file.size) > BigInt(INPUT_LIMIT)) {
        throw new BadRequestException({
          code: "VIDEO_THUMBNAIL_RANGE_REQUIRED",
          message: "Video thumbnail requires native viewer",
        });
      }

      // Все операции с хранилищем выполняются вне event loop
      // и вне SQL-транзакции, в общей ограниченной I/O lane.
      const { data, binding, sha256 } =
        await this.storage.readPreviewSnapshot(
          file, "media", signal,
        );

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
          userId, fileId, generation, sha256, binding, visibility, name: current.name,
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
