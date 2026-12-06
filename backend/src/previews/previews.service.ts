import {
  Injectable,
  Optional,
  NotFoundException,
  UnauthorizedException,
  BadRequestException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { randomUUID } from "node:crypto";
import * as fs from "fs";
import { FileEntity } from "../entities/file.entity";
import { assertVisibleAncestors } from "../files/file-visibility";
import { StorageService } from "../storage/storage.service";
import { PreviewMedia, PREVIEW_IMAGE_MIMES, PREVIEW_VIDEO_MIMES } from "./preview-media";
import { PreviewSources } from "./preview-sources";
import { isSessionVersion, sessionVersionMatches } from "../auth/session-token";



@Injectable()
export class PreviewsService {
  private readonly logger = new Logger(PreviewsService.name);
  private readonly maxPreviewBytes = 5 * 1024 * 1024;

  private activeThumbnails = 0;
  private readonly thumbnailWaiters: Array<() => void> = [];

  private readonly media: PreviewMedia;

  private assertThumbnailActive(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new ServiceUnavailableException("Thumbnail request cancelled");
    }
  }

  private async withThumbnailSlot<T>(
    run: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    this.assertThumbnailActive(signal);

    if (this.activeThumbnails >= 2) {
      if (this.thumbnailWaiters.length >= 8) {
        throw new ServiceUnavailableException("Thumbnail service is busy");
      }

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout>;

        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
        };

        const remove = () => {
          const index = this.thumbnailWaiters.indexOf(wake);
          if (index >= 0) this.thumbnailWaiters.splice(index, 1);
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
          remove();
          cleanup();
          reject(
            new ServiceUnavailableException("Thumbnail request cancelled"),
          );
        };

        const expire = () => {
          if (settled) return;
          settled = true;
          remove();
          cleanup();
          reject(
            new ServiceUnavailableException(
              "Thumbnail queue wait timed out",
            ),
          );
        };

        timer = setTimeout(expire, 5_000);
        this.thumbnailWaiters.push(wake);
        signal?.addEventListener("abort", cancel, { once: true });

        if (signal?.aborted) cancel();
      });
    } else {
      this.activeThumbnails += 1;
    }

    try {
      this.assertThumbnailActive(signal);
      const result = await run();
      this.assertThumbnailActive(signal);
      return result;
    } finally {
      // An active operation retains its slot until it actually settles.
      const next = this.thumbnailWaiters.shift();
      if (next) next();
      else this.activeThumbnails -= 1;
    }
  }

  constructor(
    @InjectRepository(FileEntity)
    private fileRepository: Repository<FileEntity>,
    private storageService: StorageService,
    @Optional() media?: PreviewMedia,
  ) {
    this.media = media ?? new PreviewMedia(new PreviewSources(fileRepository, storageService));
  }

  private async registerThumbnailSqlCancellation(
    manager: import("typeorm").EntityManager,
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (!signal) return () => {};
    this.assertThumbnailActive(signal);

    // SET LOCAL creates a transaction-scoped cancellation identity.
    // A recycled pool connection cannot match an earlier identity.
    const marker = `hc-thumbnail:${randomUUID()}`;
    const rows: Array<{ pid: number; marker: string }> =
      await manager.query(
        `SELECT pg_backend_pid() AS pid,
                set_config('application_name', $1, true) AS marker`,
        [marker],
      );

    const pid = Number(rows[0]?.pid);
    if (
      rows.length !== 1 ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      rows[0].marker !== marker
    ) {
      throw new ServiceUnavailableException(
        "Thumbnail database session unavailable",
      );
    }

    const onAbort = () => {
      // Never release the worker slot here. The original SQL and
      // TypeORM transaction must settle before slot release.
      void this.fileRepository.manager.query(
        `SELECT pg_cancel_backend(pid) AS cancelled
         FROM pg_stat_activity
         WHERE pid = $1
           AND application_name = $2
           AND usename = current_user
           AND state = 'active'`,
        [pid, marker],
      ).catch(() => {
        // Existing lock_timeout remains the fail-safe.
        this.logger.warn(
          "Failed to request thumbnail SQL cancellation",
        );
      });
    };

    signal.addEventListener("abort", onAbort, { once: true });

    if (signal.aborted) {
      signal.removeEventListener("abort", onAbort);
      this.assertThumbnailActive(signal);
    }

    return () => signal.removeEventListener("abort", onAbort);
  }

  async getThumbnail(userId: number, fileId: number, signal: AbortSignal | undefined, sessionVersion: string): Promise<Buffer> {
    if (!isSessionVersion(sessionVersion)) throw new UnauthorizedException();
    return (await this.media.get(userId, fileId, signal, sessionVersion)).png;
  }

  private async readSecurePreviewBytes(
    filePath: string,
    isText: boolean,
    signal?: AbortSignal,
  ): Promise<{ data: Buffer; truncated: boolean }> {
    this.assertThumbnailActive(signal);
    // Descriptor-based confinement is mandatory. No pathname fallback.
    let fd: number;
    try {
      fd = this.storageService.openReadOnlyFileSecure(filePath);
    } catch {
      throw new NotFoundException("File not found on storage");
    }

    try {
      const before = fs.fstatSync(fd);

      if (
        !before.isFile() ||
        before.nlink !== 1 ||
        !Number.isSafeInteger(before.size) ||
        before.size < 0
      ) {
        throw new BadRequestException("Invalid preview file");
      }

      if (!isText && before.size > this.maxPreviewBytes) {
        throw new BadRequestException(
          "Image exceeds maximum preview size",
        );
      }

      const length = Math.min(before.size, this.maxPreviewBytes);
      const data = Buffer.alloc(length);
      let offset = 0;

      while (offset < length) {
        this.assertThumbnailActive(signal);
        const bytesRead = await new Promise<number>((resolve, reject) => {
          fs.read(
            fd,
            data,
            offset,
            Math.min(length - offset, 256 * 1024),
            offset,
            (error, count) => {
              if (error) reject(error);
              else resolve(count);
            },
          );
        });

        this.assertThumbnailActive(signal);
        if (bytesRead <= 0) {
          throw new BadRequestException("Preview changed during reading");
        }

        offset += bytesRead;
      }

      this.assertThumbnailActive(signal);
      const after = fs.fstatSync(fd);
      if (
        after.size !== before.size ||
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs
      ) {
        throw new BadRequestException("Preview changed during reading");
      }

      return {
        data,
        truncated: isText && before.size > this.maxPreviewBytes,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  async getPreview(
    userId: number,
    fileId: number,
    signal: AbortSignal | undefined,
    sessionVersion: string,
  ): Promise<{ type: string; content: string | Buffer; mimeType: string }> {
    if (!isSessionVersion(sessionVersion)) throw new UnauthorizedException();
    const deadline = new AbortController();
    const onAbort = () => deadline.abort();
    if (signal?.aborted) deadline.abort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(onAbort, 10_000);
    try {
      const result = await this.withThumbnailSlot(async () => {
        return this.fileRepository.manager.transaction(async manager => {
          await manager.query("SET LOCAL lock_timeout = '1500ms'");
          await manager.query("SET LOCAL statement_timeout = '2500ms'");
          const disableCancellation = await this.registerThumbnailSqlCancellation(manager, deadline.signal);
          try {
            const owner: Array<{ id: number }> = await manager.query(
              'SELECT id FROM users WHERE id=$1 AND "isActive"=TRUE FOR SHARE', [userId],
            );
            this.assertThumbnailActive(deadline.signal);
            if (owner.length !== 1) throw new NotFoundException("File not found");
            const [session] = await manager.query(
              'SELECT "sessionVersion" FROM users WHERE id=$1',
              [userId],
            );
            if (!sessionVersionMatches(sessionVersion, session?.sessionVersion)) {
              throw new UnauthorizedException();
            }
            const file = await manager.findOne(FileEntity, { where: { id: fileId, userId, isDeleted: false } });
            if (!file || file.isFolder) throw new NotFoundException("File not found");
            await assertVisibleAncestors(manager, userId, file.parentId ?? null);
            this.assertThumbnailActive(deadline.signal);
            const mimeType = file.mimeType || "";
            if ([...PREVIEW_IMAGE_MIMES, ...PREVIEW_VIDEO_MIMES].includes(mimeType)) {
              // Только авторизация/маршрутизация. Транзакция завершится ДО изолированного decoder.
              return { type: "media", content: "", mimeType };
            }
            const isText = mimeType.startsWith("text/") ||
              ["application/json", "application/javascript", "application/xml"].includes(mimeType);
            if (!isText) return { type: "unsupported", content: "Preview not available for this file type.", mimeType: "text/plain" };
            let filePath: string;
            try { filePath = this.storageService.resolveFilePath(file); }
            catch { throw new NotFoundException("File not found"); }
            const { data, truncated } = await this.readSecurePreviewBytes(filePath, true, deadline.signal);
            this.assertThumbnailActive(deadline.signal);
            return { type: "text", content: data.toString("utf8") + (truncated ? "\n... (truncated)" : ""), mimeType };
          } finally { disableCancellation(); }
        });
      }, deadline.signal);
      if (result.type !== "media") return result;
      const rendered = await this.media.get(userId, fileId, deadline.signal, sessionVersion);
      this.assertThumbnailActive(deadline.signal);
      return { type: PREVIEW_VIDEO_MIMES.includes(rendered.mimeType) ? "video" : "image",
        content: rendered.png, mimeType: "image/png" };
    } catch (error) {
      this.assertThumbnailActive(deadline.signal);
      const code = (error as { driverError?: { code?: string }; code?: string })?.driverError?.code ??
        (error as { code?: string })?.code;
      if (code === "55P03" || code === "57014") throw new ServiceUnavailableException("Preview unavailable");
      if (error instanceof UnauthorizedException || error instanceof NotFoundException || error instanceof ServiceUnavailableException || error instanceof BadRequestException) throw error;
      throw new BadRequestException("Preview unavailable");
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
  }

  async getFileInfo(userId: number, fileId: number): Promise<FileEntity> {
    const file = await this.fileRepository.findOne({
      where: { id: fileId, userId },
    });
    if (!file) {
      throw new NotFoundException("File not found");
    }
    return file;
  }
}
