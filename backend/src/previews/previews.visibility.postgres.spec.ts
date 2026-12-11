import { PreviewIoTestFixture } from "./preview-io-test-fixture";
import { NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import sharp from "sharp";
import { DataSource } from "typeorm";

import { FileEntity } from "../entities/file.entity";
import { FolderEntity } from "../entities/folder.entity";
import { UserEntity } from "../entities/user.entity";
import { RefreshTokenEntity } from "../entities/refresh-token.entity";
import { ShareLinkEntity } from "../entities/share-link.entity";
import { UploadSessionEntity } from "../entities/upload-session.entity";
import { UploadChunkEntity } from "../entities/upload-chunk.entity";
import {
  StorageLocationEntity,
  LEGACY_STORAGE_LOCATION,
} from "../entities/storage-location.entity";
import {
  UploadWorkspaceEntity,
  LEGACY_UPLOAD_WORKSPACE,
} from "../entities/upload-workspace.entity";
import { StorageService } from "../storage/storage.service";
import { UsersService } from "../users/users.service";
import { FilesService } from "../files/files.service";
import { PreviewsService } from "./previews.service";
import { PreviewMedia } from "./preview-media";
import { PreviewSources } from "./preview-sources";
import { PreviewContentIdentity1792831800000 } from "../migrations/1792831800000-PreviewContentIdentity";

const databaseUrl = process.env.HOMECLOUD_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres("Thumbnail visibility — PostgreSQL", () => {
  const schema = `thumbnail_${randomUUID().replace(/-/g, "")}`;
  let admin: DataSource;
  let db: DataSource;
  let files: FilesService;
  let previews: PreviewsService;
  let owner: UserEntity;
  let other: UserEntity;
  let imageRoot: string;
  let imagePath: string;
  let imageBytes: Buffer;
  const textContent = "Текст для проверки\r\n";
  let render: jest.Mock;
  let sources: PreviewSources;
  let media: PreviewMedia;

  const storage = {
    resolveFilePath: (file: FileEntity) => file.storagePath,
    openReadOnlyFileSecure: (absolute: string) =>
      fs.openSync(
        absolute,
        fs.constants.O_RDONLY |
          fs.constants.O_NOFOLLOW |
          fs.constants.O_NONBLOCK,
      ),
  };

  const io = new PreviewIoTestFixture({
    resolveFilePath: file =>
      storage.resolveFilePath(file as FileEntity),
    openReadOnlyFileSecure: absolute =>
      storage.openReadOnlyFileSecure(absolute),
  });

  Object.assign(storage, {
    readPreviewSnapshot: io.readPreviewSnapshot.bind(io),
  });

  beforeAll(async () => {
    admin = new DataSource({ type: "postgres", url: databaseUrl });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);

    db = new DataSource({
      type: "postgres",
      url: databaseUrl,
      schema,
      synchronize: true,
      extra: { options: `-c search_path=${schema}` },
      entities: [
        StorageLocationEntity,
        UserEntity,
        FileEntity,
        FolderEntity,
        ShareLinkEntity,
        UploadWorkspaceEntity,
        UploadSessionEntity,
        UploadChunkEntity,
        RefreshTokenEntity,
      ],
    });
    await db.initialize();
    // synchronize creates columns but cannot install the production triggers.
    // Recreate these columns through the actual migration in this test schema.
    const migration = db.createQueryRunner();
    await migration.startTransaction();
    try {
      await migration.query('ALTER TABLE files DROP COLUMN "contentGeneration", DROP COLUMN "contentSha256", DROP COLUMN "contentSize", DROP COLUMN "previewBinding"');
      await migration.query('ALTER TABLE users DROP COLUMN "previewVisibilityVersion"');
      await new PreviewContentIdentity1792831800000().up(migration);
      await migration.commitTransaction();
    } catch (error) {
      await migration.rollbackTransaction();
      throw error;
    } finally { await migration.release(); }

    await db.getRepository(StorageLocationEntity)
      .save(LEGACY_STORAGE_LOCATION);
    await db.getRepository(UploadWorkspaceEntity)
      .save(LEGACY_UPLOAD_WORKSPACE);

    files = new FilesService(
      db.getRepository(FileEntity),
      db.getRepository(FolderEntity),
      storage as unknown as StorageService,
      new UsersService(db.getRepository(UserEntity)),
    );

    imageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hc-visible-"));
    imagePath = path.join(imageRoot, "image.png");
    imageBytes = await sharp({
      create: {
        width: 20,
        height: 12,
        channels: 3,
        background: "#234567",
      },
    }).png().toBuffer();
    fs.writeFileSync(imagePath, imageBytes);
    fs.writeFileSync(path.join(imageRoot, "notes.txt"), textContent);
  }, 30_000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.destroy();
    }
    if (imageRoot) {
      fs.rmSync(imageRoot, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    await db.query("TRUNCATE share_links, files, folders, users CASCADE");

    const users = db.getRepository(UserEntity);
    owner = await users.save({
      name: "Owner",
      email: `${randomUUID()}@example.test`,
      password: "hash",
      storageQuota: 100000,
      storageUsed: 0,
    });
    other = await users.save({
      name: "Other",
      email: `${randomUUID()}@example.test`,
      password: "hash",
      storageQuota: 100000,
      storageUsed: 0,
    });
    sources = new PreviewSources(db.getRepository(FileEntity), storage as unknown as StorageService);
    render = jest.fn(async () => imageBytes);
    media = new PreviewMedia(sources, render);
    previews = new PreviewsService(db.getRepository(FileEntity),
      storage as unknown as StorageService, media);
  });

  async function createFolder(
    userId: number,
    parentId: number | null = null,
  ) {
    const folders = db.getRepository(FolderEntity);
    const entries = db.getRepository(FileEntity);

    const folder = await folders.save(folders.create({
      name: `folder-${randomUUID()}`,
      userId,
      parentId,
    }));
    await entries.save(entries.create({
      name: folder.name,
      userId,
      parentId,
      folderId: folder.id,
      isFolder: true,
      isDeleted: false,
      size: 0,
    }));
    return folder;
  }

  async function createFixtureFile(
    parentId: number | null, name: string, mimeType: string, size: number,
  ) {
    const entries = db.getRepository(FileEntity);
    return entries.save(entries.create({
      name,
      userId: owner.id,
      parentId,
      mimeType,
      isFolder: false,
      isDeleted: false,
      size,
      storagePath: path.join(imageRoot, name),
      storageLocationId: LEGACY_STORAGE_LOCATION.id,
      relativeObjectKey: randomUUID(),
    }));
  }

  function createImage(parentId: number | null) {
    return createFixtureFile(parentId, "image.png", "image/png", imageBytes.length);
  }

  function createText() {
    return createFixtureFile(null, "notes.txt", "text/plain", Buffer.byteLength(textContent));
  }

  async function assertThumbnail(fileId: number) {
    const png = await previews.getThumbnail(owner.id, fileId, undefined, "1");
    expect(await sharp(png).metadata()).toMatchObject({
      format: "png",
      width: 20,
      height: 12,
    });
  }

  it("allows an image with active nested ancestors and mirrors", async () => {
    const root = await createFolder(owner.id);
    const nested = await createFolder(owner.id, root.id);
    const image = await createImage(nested.id);

    await assertThumbnail(image.id);
    await expect(previews.getThumbnail(other.id, image.id, undefined, "1"))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it("denies content when owner deactivation wins the lock", async () => {
    const image = await createImage(null);
    const updater = db.createQueryRunner();

    await updater.connect();
    const secureOpen = jest.spyOn(storage, "openReadOnlyFileSecure");

    try {
      await updater.startTransaction();

      await updater.query(
        "SELECT id FROM users WHERE id=$1 FOR UPDATE",
        [owner.id],
      );

      await updater.query(
        'UPDATE users SET "isActive"=FALSE WHERE id=$1',
        [owner.id],
      );

      // Requests have already entered the service, but authorization
      // must still be checked after the competing writer commits.
      const thumbnail = previews.getThumbnail(owner.id, image.id, undefined, "1").then(
        () => ({ allowed: true as const }),
        (error: unknown) => ({ allowed: false as const, error }),
      );

      const preview = previews.getPreview(owner.id, image.id, undefined, "1").then(
        () => ({ allowed: true as const }),
        (error: unknown) => ({ allowed: false as const, error }),
      );

      await updater.commitTransaction();

      const [thumbnailResult, previewResult] = await Promise.all([
        thumbnail,
        preview,
      ]);

      expect(thumbnailResult).toMatchObject({
        allowed: false,
        error: expect.any(NotFoundException),
      });

      expect(previewResult).toMatchObject({
        allowed: false,
        error: expect.any(NotFoundException),
      });

      // Denied requests must never open content from storage.
      expect(secureOpen).not.toHaveBeenCalled();
    } finally {
      try {
        if (updater.isTransactionActive) {
          await updater.rollbackTransaction();
        }
      } finally {
        await updater.release();
        secureOpen.mockRestore();
      }
    }
  }, 15_000);

  it.each([
    ["session", 401],
    ["deactivation", 404],
    ["deletion", 404],
    ["mime", 404],
    ["cancel", 503],
  ] as const)(
    "text preview releases SQL locks during I/O: %s",
    async (mutation, status) => {
      const text = await createText();

      const controller = new AbortController();

      let notify!: () => void;
      let release!: () => void;
      let descriptor = -1;

      const entered = new Promise<void>(
        resolve => { notify = resolve; },
      );

      const hold = new Promise<void>(
        resolve => { release = resolve; },
      );

      const original = io.readChunk.bind(io);

      const reader = jest.spyOn(io, "readChunk")
        .mockImplementationOnce(async (fd, data, offset) => {
          descriptor = fd;
          notify();
          await hold;
          return original(fd, data, offset);
        });

      const pending = previews.getPreview(
        owner.id, text.id, controller.signal, "1",
      );

      const observed = pending.then(
        result => ({ result }),
        error => ({ error }),
      );

      try {
        await entered;

        // Обе блокировки должны быть доступны до завершения I/O.
        await db.manager.transaction(async manager => {
          await manager.query("SET LOCAL lock_timeout='500ms'");
          await manager.query("SET LOCAL statement_timeout='1000ms'");

          await manager.query(
            'SELECT id FROM users WHERE id=$1 FOR UPDATE',
            [owner.id],
          );

          await manager.query(
            'SELECT id FROM files WHERE id=$1 FOR UPDATE',
            [text.id],
          );

          if (mutation === "session") {
            await manager.query(
              'UPDATE users SET "sessionVersion"=2 WHERE id=$1',
              [owner.id],
            );
          } else if (mutation === "deactivation") {
            await manager.query(
              'UPDATE users SET "isActive"=false WHERE id=$1',
              [owner.id],
            );
          } else if (mutation === "mime") {
            await manager.query(
              'UPDATE files SET "mimeType"=$1 WHERE id=$2',
              ["application/pdf", text.id],
            );
          } else {
            await manager.query(
              'UPDATE files SET "isDeleted"=true WHERE id=$1',
              [text.id],
            );
          }
        });

        if (mutation === "cancel") controller.abort();

        // Мутация уже закоммичена, а файловая операция
        // ещё удерживает исходный дескриптор.
        expect(fs.fstatSync(descriptor).isFile()).toBe(true);
        expect(reader).toHaveBeenCalledTimes(1);

        release();

        expect(await observed).toMatchObject({
          error: { status },
        });

        const renewedPreview = mutation === "session"
          ? await previews.getPreview(owner.id, text.id, undefined, "2")
          : undefined;
        const expected = mutation === "session"
          ? { type: "text", content: textContent, mimeType: "text/plain", truncated: false }
          : undefined;
        expect(renewedPreview).toEqual(expected);
      } finally {
        controller.abort();
        release();
        await Promise.allSettled([pending]);
        reader.mockRestore();
      }
    },
    15000,
  );

  it("отмена во время регистрационного COMMIT не выдаёт PNG", async () => {
    const image = await createImage(null);
    const blocker = db.createQueryRunner();
    const controller = new AbortController();

    let pending: Promise<Buffer> | undefined;

    await blocker.connect();

    try {
      const [identity] = await blocker.query(
        "SELECT pg_backend_pid() AS pid",
      );

      const key = Number(identity.pid);

      expect(Number.isSafeInteger(key)).toBe(true);
      expect(key).toBeGreaterThan(0);

      await db.query(`
        CREATE FUNCTION preview_qa_commit_gate()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(183012, ${key});
          RETURN NEW;
        END;
        $$
      `);

      await db.query(`
        CREATE CONSTRAINT TRIGGER preview_qa_commit_gate
        AFTER UPDATE ON files
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW
        WHEN (OLD."contentSha256" IS DISTINCT FROM NEW."contentSha256")
        EXECUTE FUNCTION preview_qa_commit_gate()
      `);

      await blocker.startTransaction();

      await blocker.query(
        "SELECT pg_advisory_xact_lock(183012, $1)",
        [key],
      );

      pending = previews.getThumbnail(
        owner.id, image.id, controller.signal, "1",
      );

      const observed = pending.then(
        result => ({ result }),
        error => ({ error }),
      );

      let committing = false;
      const deadline = Date.now() + 1200;

      while (Date.now() < deadline) {
        const [row] = await db.query(`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE $1::int = ANY(pg_blocking_pids(pid))
              AND upper(btrim(query)) = 'COMMIT'
          ) AS waiting
        `, [key]);

        if (row.waiting === true) {
          committing = true;
          break;
        }

        await new Promise(resolve => setTimeout(resolve, 10));
      }

      expect(committing).toBe(true);

      controller.abort();

      expect(await observed).toMatchObject({
        error: { status: 503 },
      });

      expect(render).not.toHaveBeenCalled();

      await blocker.commitTransaction();

      // FOR SHARE waits for the real registration COMMIT.
      const [registered] = await db.manager.transaction(manager =>
        manager.query(
          'SELECT "contentGeneration", "contentSha256" FROM files WHERE id=$1 FOR SHARE',
          [image.id],
        ),
      );

      expect(registered.contentGeneration).not.toBeNull();
      expect(registered.contentSha256).toMatch(/^[a-f0-9]{64}$/);

      // Registration may be irreversible; response admission is not.
      expect(render).not.toHaveBeenCalled();

      const state = sources as unknown as { active: boolean };

      const settledDeadline = Date.now() + 2000;

      while (state.active && Date.now() < settledDeadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }

      expect(state.active).toBe(false);

      await expect(previews.getThumbnail(
        owner.id, image.id, undefined, "1",
      )).resolves.toEqual(imageBytes);

      expect(render).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();

      if (blocker.isTransactionActive) {
        await blocker.rollbackTransaction();
      }

      await blocker.release();

      if (pending) await Promise.allSettled([pending]);

      await db.query(
        "DROP TRIGGER IF EXISTS preview_qa_commit_gate ON files",
      );

      await db.query(
        "DROP FUNCTION IF EXISTS preview_qa_commit_gate()",
      );
    }
  }, 15000);

  it("denies old preview of an individually deleted file", async () => {
    const image = await createImage(null);

    await expect(previews.getPreview(owner.id, image.id, undefined, "1"))
      .resolves.toMatchObject({ type: "image", mimeType: "image/png" });

    await files.removeFile(owner.id, image.id);

    await expect(previews.getPreview(owner.id, image.id, undefined, "1"))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it("denies old preview below a deleted ancestor", async () => {
    const root = await createFolder(owner.id);
    const nested = await createFolder(owner.id, root.id);
    const image = await createImage(nested.id);

    await files.removeFolder(owner.id, root.id);

    await expect(previews.getPreview(owner.id, image.id, undefined, "1"))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it("denies old preview when a legacy mirror is missing", async () => {
    const root = await createFolder(owner.id);
    const image = await createImage(root.id);

    await db.getRepository(FileEntity).delete({
      userId: owner.id,
      folderId: root.id,
      isFolder: true,
    });

    await expect(previews.getPreview(owner.id, image.id, undefined, "1"))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it("denies an image after deleting its ancestor, then permits restoration", async () => {
    const root = await createFolder(owner.id);
    const nested = await createFolder(owner.id, root.id);
    const image = await createImage(nested.id);

    await files.removeFolder(owner.id, root.id);

    expect(await db.getRepository(FileEntity)
      .findOneByOrFail({ id: image.id }))
      .toMatchObject({ isDeleted: false });

    await expect(previews.getThumbnail(owner.id, image.id, undefined, "1"))
      .rejects.toBeInstanceOf(NotFoundException);

    await files.restoreFolder(owner.id, root.id);
    await assertThumbnail(image.id);
  });

  it.each(["missing", "deleted", "mismatched"])(
    "denies a folder with a %s mirror",
    async (state) => {
      const root = await createFolder(owner.id);
      const image = await createImage(root.id);
      const entries = db.getRepository(FileEntity);
      const mirror = await entries.findOneByOrFail({
        userId: owner.id,
        folderId: root.id,
        isFolder: true,
      });

      if (state === "missing") {
        await entries.delete({ id: mirror.id });
      } else if (state === "deleted") {
        await entries.update(mirror.id, { isDeleted: true });
      } else {
        await entries.update(mirror.id, { parentId: root.id });
      }

      await expect(previews.getThumbnail(owner.id, image.id, undefined, "1"))
        .rejects.toBeInstanceOf(NotFoundException);
    },
  );

  it("denies cyclic ancestry", async () => {
    const root = await createFolder(owner.id);
    const nested = await createFolder(owner.id, root.id);
    const image = await createImage(nested.id);

    await db.getRepository(FolderEntity)
      .update(root.id, { parentId: nested.id });
    await db.getRepository(FileEntity)
      .update({ folderId: root.id, isFolder: true }, {
        parentId: nested.id,
      });

    await expect(previews.getThumbnail(owner.id, image.id, undefined, "1"))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it("denies ancestry crossing into another user's folder", async () => {
    const foreign = await createFolder(other.id);
    const root = await createFolder(owner.id);
    const image = await createImage(root.id);

    await db.getRepository(FolderEntity)
      .update(root.id, { parentId: foreign.id });
    await db.getRepository(FileEntity)
      .update({ folderId: root.id, isFolder: true }, {
        parentId: foreign.id,
      });

    await expect(previews.getThumbnail(owner.id, image.id, undefined, "1"))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it("bounds blocked text PostgreSQL reads after abort signal", async () => {
    const text = await createText();
    const blocker = db.createQueryRunner();
    let pending: Promise<unknown> | undefined;
    let controller: AbortController | undefined;

    await blocker.connect();
    const cancelSpy = jest.spyOn(db.manager, "query");

    try {
      await blocker.startTransaction();

      // Simulate a concurrent metadata writer holding FOR UPDATE.
      const locked = await blocker.query(
        "SELECT id FROM users WHERE id=$1 FOR UPDATE",
        [owner.id],
      );
      expect(locked).toHaveLength(1);

      controller = new AbortController();
      pending = previews.getPreview(owner.id, text.id, controller.signal, "1");

      const settled = pending.then(
        () => ({ ok: true as const, error: null }),
        (error: unknown) => ({ ok: false as const, error }),
      );

      // Observe the actual PostgreSQL lock wait before aborting.
      let blocked = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        const [row] = await db.query(
          `SELECT COUNT(*)::int AS total
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND wait_event_type = 'Lock'
             AND query LIKE '%users WHERE id=$1 AND "isActive"=TRUE FOR SHARE%'`,
        );
        if (Number(row.total) > 0) {
          blocked = true;
          break;
        }
        await new Promise<void>((resolve) =>
          setTimeout(resolve, 20),
        );
      }

      expect(blocked).toBe(true);
      controller.abort();

      // The slot must remain occupied until PostgreSQL settles.
      const state = previews as unknown as {
        activeThumbnails: number;
      };
      expect(state.activeThumbnails).toBe(1);

      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      expect(outcome.error)
        .toBeInstanceOf(ServiceUnavailableException);
      expect(state.activeThumbnails).toBe(0);

      const cancelIndex = cancelSpy.mock.calls.findIndex(
        ([sql]) => String(sql).includes("pg_cancel_backend(pid)"),
      );
      expect(cancelIndex).toBeGreaterThanOrEqual(0);

      const cancelResult = cancelSpy.mock.results[cancelIndex];
      expect(cancelResult.type).toBe("return");
      await expect(cancelResult.value).resolves.toEqual([
        { cancelled: true },
      ]);
    } finally {
      controller?.abort();
      if (blocker.isTransactionActive) {
        await blocker.rollbackTransaction();
      }
      await blocker.release();
      if (pending) await Promise.allSettled([pending]);
      cancelSpy.mockRestore();
    }

    // Pool connection and text-processing slot recover.
    await expect(previews.getPreview(owner.id, text.id, undefined, "1"))
      .resolves.toMatchObject({ type: "text", content: textContent });
  }, 20_000);

  it("bounds blocked preview and download authorization", async () => {
    const image = await createImage(null);
    const locker = db.createQueryRunner();

    await locker.connect();

    try {
      await locker.startTransaction();

      const locked: Array<{ id: number }> = await locker.query(
        "SELECT id FROM users WHERE id=$1 FOR UPDATE",
        [owner.id],
      );
      expect(locked).toHaveLength(1);

      await expect(previews.getPreview(owner.id, image.id, undefined, "1"))
        .rejects.toBeInstanceOf(ServiceUnavailableException);

      const access = jest.fn((file: FileEntity) => file.id);

      await expect(
        files.withVisibleContentFile(owner.id, image.id, access),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(access).not.toHaveBeenCalled();
    } finally {
      try {
        if (locker.isTransactionActive) {
          await locker.rollbackTransaction();
        }
      } finally {
        await locker.release();
      }
    }

    // Both routes must recover when the owner lock is released.
    await expect(previews.getPreview(owner.id, image.id, undefined, "1"))
      .resolves.toMatchObject({
        type: "image",
        mimeType: "image/png",
      });

    await expect(
      files.withVisibleContentFile(
        owner.id,
        image.id,
        (file) => file.id,
      ),
    ).resolves.toBe(image.id);
  }, 20_000);

  it.each(["file", "folder"])("rechecks %s deletion after capture while renderer holds no DB lock", async target => {
    const folder = target === "folder" ? await createFolder(owner.id) : null;
    const image = await createImage(folder?.id ?? null);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let notify!: () => void;
    const reached = new Promise<void>(resolve => { notify = resolve; });
    render.mockImplementationOnce(async () => { notify(); await hold; return imageBytes; });
    const thumbnail = previews.getThumbnail(owner.id, image.id, undefined, "1");
    const result = thumbnail.then(png => ({ png }), error => ({ error }));
    try {
      await reached;
      // Actual DB mutation must complete while isolated decode is still pending.
      // Authorization cannot be preserved by a long-running SQL transaction.
      if (folder) await files.removeFolder(owner.id, folder.id);
      else await files.removeFile(owner.id, image.id);
      release();
      expect(await result).toMatchObject({ error: expect.any(NotFoundException) });
      await expect(previews.getThumbnail(owner.id, image.id, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    } finally { release(); await Promise.allSettled([thumbnail]); }
  }, 20_000);

  it("does not reuse cached output after folder visibility changes and restoration", async () => {
    const root = await createFolder(owner.id);
    const image = await createImage(root.id);
    await assertThumbnail(image.id);
    await assertThumbnail(image.id);
    expect(render).toHaveBeenCalledTimes(1);
    const before = await db.getRepository(UserEntity).findOneByOrFail({ id: owner.id });
    await files.removeFolder(owner.id, root.id);
    await expect(previews.getThumbnail(owner.id, image.id, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    await files.restoreFolder(owner.id, root.id);
    const after = await db.getRepository(UserEntity).findOneByOrFail({ id: owner.id });
    expect(BigInt(after.previewVisibilityVersion)).toBeGreaterThan(BigInt(before.previewVisibilityVersion));
    await assertThumbnail(image.id);
    expect(render).toHaveBeenCalledTimes(2);
  });

  it("rejects cached PNG after the owner is deactivated", async () => {
    const image = await createImage(null);
    await assertThumbnail(image.id);
    await db.getRepository(UserEntity).update(owner.id, { isActive: false });
    await expect(previews.getThumbnail(owner.id, image.id, undefined, "1")).rejects.toBeInstanceOf(NotFoundException);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it.each(["thumbnail", "preview"])(
    "отказывает старой сессии после отзыва во время декодирования: %s",
    async route => {
      const image = await createImage(null);

      let release!: () => void;
      let notify!: () => void;

      const hold = new Promise<void>(resolve => {
        release = resolve;
      });
      const reached = new Promise<void>(resolve => {
        notify = resolve;
      });

      render.mockImplementationOnce(async () => {
        notify();
        await hold;
        return imageBytes;
      });

      const get = (version: string) =>
        route === "thumbnail"
          ? previews.getThumbnail(owner.id, image.id, undefined, version)
          : previews.getPreview(owner.id, image.id, undefined, version);

      const pending = get("1");
      const observed = pending.then(
        result => ({ result }),
        error => ({ error }),
      );

      try {
        await reached;

        await db.query(
          'UPDATE users SET "sessionVersion"=2 WHERE id=$1',
          [owner.id],
        );

        release();

        expect(await observed).toMatchObject({
          error: { status: 401 },
        });

        await expect(get("1")).rejects.toMatchObject({
          status: 401,
        });

        await expect(get("2")).resolves.toBeDefined();
        expect(render).toHaveBeenCalledTimes(1);
      } finally {
        release();
        await Promise.allSettled([pending]);
      }
    },
    15_000,
  );

  it.each(["thumbnail", "preview"])(
    "повторно проверяет версию сессии при cache hit: %s",
    async route => {
      const image = await createImage(null);

      const get = (version: string) =>
        route === "thumbnail"
          ? previews.getThumbnail(owner.id, image.id, undefined, version)
          : previews.getPreview(owner.id, image.id, undefined, version);

      await get("1");

      await db.query(
        'UPDATE users SET "sessionVersion"=2 WHERE id=$1',
        [owner.id],
      );

      await expect(get("1")).rejects.toMatchObject({
        status: 401,
      });

      await expect(get("2")).resolves.toBeDefined();
      expect(render).toHaveBeenCalledTimes(1);
    },
  );

  it("раздельно допускает подписчиков общей задачи с разными версиями сессии", async () => {
    const image = await createImage(null);

    let release!: () => void;
    let notify!: () => void;

    const hold = new Promise<void>(resolve => {
      release = resolve;
    });
    const reached = new Promise<void>(resolve => {
      notify = resolve;
    });

    render.mockImplementationOnce(async () => {
      notify();
      await hold;
      return imageBytes;
    });

    const stale = previews.getThumbnail(
      owner.id, image.id, undefined, "1",
    );

    const observed = stale.then(
      result => ({ result }),
      error => ({ error }),
    );

    let fresh: Promise<Buffer> | undefined;

    try {
      await reached;

      await db.query(
        'UPDATE users SET "sessionVersion"=2 WHERE id=$1',
        [owner.id],
      );

      fresh = previews.getThumbnail(
        owner.id, image.id, undefined, "2",
      );

      const observedFresh = fresh.then(
        result => ({ result }),
        error => ({ error }),
      );

      const state = media as unknown as {
        jobs: Map<string, {
          running: boolean;
          subscribers: Set<unknown>;
        }>;
      };

      // Дожидаемся фактического присоединения обоих подписчиков.
      const deadline = Date.now() + 5000;

      while (Date.now() < deadline) {
        const jobs = [...state.jobs.values()];
        if (jobs.length === 1 &&
            jobs[0].running &&
            jobs[0].subscribers.size === 2) break;

        await new Promise(resolve => setTimeout(resolve, 10));
      }

      const jobs = [...state.jobs.values()];

      expect(jobs).toHaveLength(1);
      expect(jobs[0].running).toBe(true);
      expect(jobs[0].subscribers.size).toBe(2);
      expect(render).toHaveBeenCalledTimes(1);

      release();

      expect(await observed).toMatchObject({
        error: { status: 401 },
      });

      expect(await observedFresh).toEqual({
        result: imageBytes,
      });

      expect(render).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await Promise.allSettled(
        fresh ? [stale, fresh] : [stale],
      );
    }
  }, 15_000);


  // P-H01: порядок конкурентного допуска.
  async function waitForLock(check: () => Promise<boolean>) {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await check()) return true;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return false;
  }

  it.each(["thumbnail", "preview"])(
    "отзыв сессии выигрывает финальный admission: %s",
    async route => {
      const image = await createImage(null);

      const get = () => route === "thumbnail"
        ? previews.getThumbnail(owner.id, image.id, undefined, "1")
        : previews.getPreview(owner.id, image.id, undefined, "1");

      await get();

      let release!: () => void;
      let notify!: () => void;

      const hold = new Promise<void>(resolve => {
        release = resolve;
      });
      const reached = new Promise<void>(resolve => {
        notify = resolve;
      });

      let captures = 0;

      const capture = sources.capture.bind(sources);
      const spy = jest.spyOn(sources, "capture")
        .mockImplementation(async (...args) => {
          const snapshot = await capture(...args);

          if (++captures === 2) {
            notify();
            await hold;
          }

          return snapshot;
        });

      const writer = db.createQueryRunner();

      await writer.connect();

      const pending = get();
      const observed = pending.then(
        result => ({ result }),
        error => ({ error }),
      );

      try {
        await reached;

        await writer.startTransaction();

        const [session] = await writer.query(
          "SELECT pg_backend_pid() AS pid",
        );

        await writer.query(
          'UPDATE users SET "sessionVersion"=2 WHERE id=$1',
          [owner.id],
        );

        release();

        const blocked = await waitForLock(async () => {
          const [row] = await db.query(
            `SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE $1::integer = ANY(pg_blocking_pids(pid))
                AND query LIKE $2
            ) AS blocked`,
            [
              session.pid,
              '%SELECT "previewVisibilityVersion", "sessionVersion"%',
            ],
          );

          return row.blocked === true;
        });

        expect(blocked).toBe(true);

        await writer.commitTransaction();

        expect(await observed).toMatchObject({
          error: { status: 401 },
        });

        expect(render).toHaveBeenCalledTimes(1);
      } finally {
        release();

        if (writer.isTransactionActive) {
          await writer.rollbackTransaction();
        }

        await writer.release();
        await Promise.allSettled([pending]);
        spy.mockRestore();
      }
    },
    15_000,
  );

  it.each(["thumbnail", "preview"])(
    "финальный admission выигрывает отзыв сессии: %s",
    async route => {
      const image = await createImage(null);

      const get = (version: string) => route === "thumbnail"
        ? previews.getThumbnail(owner.id, image.id, undefined, version)
        : previews.getPreview(owner.id, image.id, undefined, version);

      await get("1");

      let release!: () => void;
      let notify!: () => void;

      const hold = new Promise<void>(resolve => {
        release = resolve;
      });
      const reached = new Promise<void>(resolve => {
        notify = resolve;
      });

      const transaction = db.manager.transaction.bind(db.manager);

      type Manager = import("typeorm").EntityManager;

      const spy = jest.spyOn(db.manager, "transaction");

      spy.mockImplementation(((
        run: (manager: Manager) => Promise<unknown>,
      ) => transaction(async manager => {
        let admission = false;

        const query = manager.query.bind(manager);

        const querySpy = jest.spyOn(manager, "query")
          .mockImplementation(async (
            sql: string, params?: unknown[],
          ) => {
            const rows = await query(sql, params);

            if (sql.includes(
              'SELECT "previewVisibilityVersion", "sessionVersion"',
            )) {
              admission = true;
            }

            return rows;
          });

        try {
          const result = await run(manager);

          if (admission) {
            notify();
            await hold;
          }

          return result;
        } finally {
          querySpy.mockRestore();
        }
      })) as unknown as typeof db.manager.transaction);

      const writer = db.createQueryRunner();

      await writer.connect();
      await writer.startTransaction();

      const [session] = await writer.query(
        "SELECT pg_backend_pid() AS pid",
      );

      let write: Promise<unknown> | undefined;

      const pending = get("1");
      const observed = pending.then(
        result => ({ result }),
        error => ({ error }),
      );

      try {
        await reached;

        write = writer.query(
          'UPDATE users SET "sessionVersion"=2 WHERE id=$1',
          [owner.id],
        );

        // Не допускаем необработанный rejection при отказе теста.
        void write.catch(() => {});

        const blocked = await waitForLock(async () => {
          const [row] = await db.query(
            `SELECT cardinality(
              pg_blocking_pids($1::integer)
            ) > 0 AS blocked`,
            [session.pid],
          );

          return row.blocked === true;
        });

        expect(blocked).toBe(true);

        release();

        await write;
        await writer.commitTransaction();

        expect(await observed).toHaveProperty("result");

        spy.mockRestore();

        await expect(get("1")).rejects.toMatchObject({
          status: 401,
        });

        await expect(get("2")).resolves.toBeDefined();

        expect(render).toHaveBeenCalledTimes(1);
      } finally {
        release();

        await Promise.allSettled(
          [pending, ...(write ? [write] : [])],
        );

        if (writer.isTransactionActive) {
          await writer.rollbackTransaction();
        }

        await writer.release();
        spy.mockRestore();
      }
    },
    15_000,
  );

});
