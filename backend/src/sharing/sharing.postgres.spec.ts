import { AddTrashGeneration1792834600000 } from "../migrations/1792834600000-AddTrashGeneration";
import { CreateFileActivity1792833600000 } from "../migrations/1792833600000-CreateFileActivity";
import { ActiveSessionManagement1792833200000 } from "../migrations/1792833200000-ActiveSessionManagement";
import { StorageLocationEntity } from "../entities/storage-location.entity";
import { randomUUID } from "node:crypto";
import { ForbiddenException, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DataSource, QueryRunner } from "typeorm";
import { FileEntity } from "../entities/file.entity";
import { FolderEntity } from "../entities/folder.entity";
import { RefreshTokenEntity } from "../entities/refresh-token.entity";
import { ShareLinkEntity } from "../entities/share-link.entity";
import { UserEntity, UserRole } from "../entities/user.entity";
import { AddMissingIndexes1746825010000 } from "../migrations/1746825010000-AddMissingIndexes";
import { AddShareFailedAttempts1746825100000 } from "../migrations/1746825100000-AddShareFailedAttempts";
import { AddShareMaxDownloads1746825090000 } from "../migrations/1746825090000-AddShareMaxDownloads";
import { AddFileUploadId1746825080000 } from "../migrations/1746825080000-AddFileUploadId";
import { AddFileFolderIdMirrorLink1746825110000 } from "../migrations/1746825110000-AddFileFolderIdMirrorLink";
import { CreateFilesTable1746824920000 } from "../migrations/1746824920000-CreateFilesTable";
import { CreateFoldersTable1746824910000 } from "../migrations/1746824910000-CreateFoldersTable";
import { CreateRefreshTokensTable1746825000000 } from "../migrations/1746825000000-CreateRefreshTokensTable";
import { CreateShareLinksTable1746824930000 } from "../migrations/1746824930000-CreateShareLinksTable";
import { CreateUsersTable1746824900000 } from "../migrations/1746824900000-CreateUsersTable";
import { ShareLinksTokenUnique1746825040000 } from "../migrations/1746825040000-ShareLinksTokenUnique";
import { ShareLockedUntilTimestamptz1746825120000 } from "../migrations/1746825120000-ShareLockedUntilTimestamptz";
import { AddUserRolesAndSessionVersion1792831400000 } from "../migrations/1792831400000-AddUserRolesAndSessionVersion";
import { PreviewContentIdentity1792831800000 } from "../migrations/1792831800000-PreviewContentIdentity";
import sharp from "sharp";
import * as decoder from "../previews/isolated-preview/client";
import { PublicShareAppearance1792832400000 } from "../migrations/1792832400000-PublicShareAppearance";
import { PublicFolderShowcase1792832600000 } from "../migrations/1792832600000-PublicFolderShowcase";
import { ShareAppearanceController } from "./share-appearance.controller";
import { SharingService } from "./sharing.service";
import { StorageService } from "../storage/storage.service";
import * as bcrypt from "bcryptjs";

// Запускается только с явно выделенной тестовой БД; DATABASE_URL не используется.
const testDatabaseUrl = process.env.HOMECLOUD_TEST_DATABASE_URL;
const describePostgres = testDatabaseUrl ? describe : describe.skip;

describePostgres("SharingService — реальный PostgreSQL", () => {
  const schema = `sharing_test_${randomUUID().replace(/-/g, "")}`;
  const table = `"${schema}"."share_links"`;
  let dataSource: DataSource;
  let migrationRunner: QueryRunner;
  let service: SharingService;
  let schemaCreated = false;
  const migration = new AddShareMaxDownloads1746825090000();
  const createUsersMigration = new CreateUsersTable1746824900000();
  const testUserId = 100;
  const testFileId = 100;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: "postgres",
      url: testDatabaseUrl,
      schema,
      synchronize: false,
      migrationsRun: false,
      entities: [
        StorageLocationEntity,
        ShareLinkEntity,
        FileEntity,
        UserEntity,
        FolderEntity,
        RefreshTokenEntity,
      ],
      extra: { max: 10, options: `-c search_path=${schema} -c timezone=UTC` },
    });
    await dataSource.initialize();
    await dataSource.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    migrationRunner = dataSource.createQueryRunner();
    await migrationRunner.connect();
    // У миграции имя таблицы без schema: исключаем public из search_path.
    await migrationRunner.query(`SET search_path TO "${schema}"`);
    await createUsersMigration.up(migrationRunner);
    await new CreateFoldersTable1746824910000().up(migrationRunner);
    await new CreateFilesTable1746824920000().up(migrationRunner);
    await new CreateFileActivity1792833600000().up(migrationRunner);
    await new AddFileUploadId1746825080000().up(migrationRunner);
    await new AddFileFolderIdMirrorLink1746825110000().up(migrationRunner);
    await new CreateRefreshTokensTable1746825000000().up(migrationRunner);
    await new CreateShareLinksTable1746824930000().up(migrationRunner);
    await new AddMissingIndexes1746825010000().up(migrationRunner);
    await new ShareLinksTokenUnique1746825040000().up(migrationRunner);
    await migration.up(migrationRunner);
    await new AddShareFailedAttempts1746825100000().up(migrationRunner);
    await new ShareLockedUntilTimestamptz1746825120000().up(migrationRunner);
    // Текущий код выбирает role/sessionVersion пользователя; без этой
    // миграции entity-запросы падают с «column ...user.role does not exist».
    await new AddUserRolesAndSessionVersion1792831400000().up(migrationRunner);
    // This historical migration fixture is also read by the current entity.
    await migrationRunner.query(`ALTER TABLE share_links ADD COLUMN "allowUpload" boolean NOT NULL DEFAULT false`);
    await migrationRunner.query(`ALTER TABLE files ADD COLUMN "storageLocationId" uuid, ADD COLUMN "relativeObjectKey" text`);
    await migrationRunner.startTransaction();
    try {
      await new PreviewContentIdentity1792831800000().up(migrationRunner);
      await migrationRunner.commitTransaction();
    } catch (error) {
      await migrationRunner.rollbackTransaction();
      throw error;
    }
    await new PublicShareAppearance1792832400000().up(migrationRunner);
    await new PublicFolderShowcase1792832600000().up(migrationRunner);
    await new ActiveSessionManagement1792833200000().up(migrationRunner);
    await new AddTrashGeneration1792834600000().up(migrationRunner);
    await dataSource.query(
      `INSERT INTO "${schema}"."users" ("id", "email", "password", "isActive") VALUES ($1, $2, $3, $4)`,
      [testUserId, "test@test", "test-password", true],
    );
    await dataSource.query(
      `INSERT INTO "${schema}"."files" ("id", "name", "mimeType", "size", "isFolder", "isDeleted", "userId") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [testFileId, "test.png", "image/png", 100, false, false, testUserId],
    );
    service = new SharingService(
      dataSource.getRepository(ShareLinkEntity),
      dataSource.getRepository(FileEntity),
      dataSource.getRepository(UserEntity),
      new ConfigService(),
      { resolveFilePath: (file: any) => file.storagePath, ensureWithinStorageRoot: (p: string) => p } as unknown as StorageService,
    );
  }, 30000);

  afterAll(async () => {
    try {
      if (migrationRunner && !migrationRunner.isReleased) {
        await migrationRunner.release();
      }
      if (schemaCreated) {
        await dataSource.query(`DROP SCHEMA "${schema}" CASCADE`);
      }
    } finally {
      if (dataSource?.isInitialized) await dataSource.destroy();
    }
  });

  beforeEach(async () => {
    try {
      await dataSource.query(`TRUNCATE TABLE ${table}, "${schema}".public_share_appearance, "${schema}".public_folder_showcase`);
    } catch {
      // Table doesn't exist yet (migration not applied in this schema). Skip cleanup.
    }
  });

  it("lists owner-only managed links, suppresses unavailable tokens and paginates", async () => {
    const owner = await dataSource.getRepository(UserEntity).findOneByOrFail({id:testUserId});
    const actor = {userId:testUserId,email:owner.email,sessionVersion:owner.sessionVersion};
    const active = await service.createShareLink(testUserId,testFileId,{});
    const expired = await service.createShareLink(testUserId,testFileId,{});
    const revoked = await service.createShareLink(testUserId,testFileId,{});
    const limit = await service.createShareLink(testUserId,testFileId,{maxDownloads:1});
    await service.revokeShare(testUserId,revoked.id);
    await dataSource.query(`UPDATE share_links SET "expiresAt"=NOW()-interval '1 day' WHERE id=$1`,[expired.id]);
    await dataSource.query('UPDATE share_links SET "downloadCount"=1 WHERE id=$1',[limit.id]);
    const manager = service as unknown as {listManagedShares(a:unknown,q:unknown):Promise<{items:Array<Record<string,unknown>>,nextCursor:number|null}>};
    const page = await manager.listManagedShares(actor,{limit:"2"});
    expect(page.items.map(({id,status,token})=>({id,status,token}))).toEqual([
      {id:limit.id,status:"limit",token:undefined},{id:revoked.id,status:"revoked",token:undefined},
    ]);
    const next = await manager.listManagedShares(actor,{limit:"2",cursor:String(page.nextCursor)});
    expect(next.items.map(({id,status,token})=>({id,status,token}))).toEqual([
      {id:expired.id,status:"expired",token:undefined},{id:active.id,status:"active",token:active.token},
    ]);
    expect(next.nextCursor).toBeNull();
    expect((await manager.listManagedShares(actor,{status:"active",q:"TEST.PNG"})).items).toHaveLength(1);
    expect((await manager.listManagedShares(actor,{q:"%"})).items).toHaveLength(0);
    await dataSource.query('UPDATE files SET "isDeleted"=true WHERE id=$1',[testFileId]);
    try {
      expect((await manager.listManagedShares(actor,{status:"unavailable"})).items.find(item=>item.id===active.id)).toMatchObject({status:"unavailable"});
      expect((await manager.listManagedShares(actor,{status:"unavailable"})).items.find(item=>item.id===active.id)?.token).toBeUndefined();
    } finally {await dataSource.query('UPDATE files SET "isDeleted"=false WHERE id=$1',[testFileId]);}
    await dataSource.query('INSERT INTO users (id,email,password,"isActive") VALUES (98765,$1,$2,true)',["isolated@example.test","test-password"]);
    try{
      const other = await dataSource.getRepository(UserEntity).findOneByOrFail({id:98765});
      expect((await manager.listManagedShares({userId:other.id,email:other.email,sessionVersion:other.sessionVersion},{})).items).toEqual([]);
      await expect(manager.listManagedShares({...actor,sessionVersion:"999"},{})).rejects.toThrow();
    } finally {await dataSource.query('DELETE FROM users WHERE id=98765');}
    await expect(manager.listManagedShares({...actor,userId:9999},{})).rejects.toThrow();
    await expect(manager.listManagedShares(actor,{limit:"500"})).rejects.toThrow();
  });

  it("записывает только создание ссылки и первый успешный отзыв", async () => {
    await dataSource.query("DELETE FROM file_activity");
    const link = await service.createShareLink(testUserId, testFileId, {});
    await service.revokeShare(testUserId, link.id);
    await service.revokeShare(testUserId, link.id);
    expect(await dataSource.query("SELECT kind,operation_key FROM file_activity ORDER BY id")).toEqual([
      {kind:"share-create",operation_key:"share:"+link.id},
      {kind:"share-revoke",operation_key:"share:"+link.id},
    ]);
  });

  it("не отправляет обложку в worker, если файл недоступен владельцу ссылки", async () => {
    const worker = jest.spyOn(decoder, "renderIsolatedPreview");
    try {
      await expect(service.createShareLink(testUserId, testFileId + 1, {
        coverImage: "data:image/jpeg;base64,",
      })).rejects.toBeInstanceOf(NotFoundException);
      expect(worker).not.toHaveBeenCalled();
    } finally { worker.mockRestore(); }
  });

  it("закрывает собственную обложку паролем, не расходует скачивание и проверяет отзыв", async () => {
    const jpeg = await sharp({ create: { width: 40, height: 40, channels: 3, background: "green" } }).jpeg().toBuffer();
    const png = await sharp(jpeg).png().toBuffer();
    const worker = jest.spyOn(decoder, "renderIsolatedPreview").mockResolvedValueOnce(png);
    const link = await service.createShareLink(testUserId, testFileId, {
      coverImage: "data:image/jpeg;base64," + jpeg.toString("base64"), password: "example-fixture", maxDownloads: 1,
    }).finally(() => worker.mockRestore());
    expect((await service.findShareByToken(link.token, true)).presentation).toBeUndefined();
    await expect(service.verifyPublicShare(link.token, "bad-password", true)).rejects.toBeInstanceOf(ForbiddenException);
    const opened = await service.verifyPublicShare(link.token, "example-fixture", true);
    expect(opened.presentation?.systemCover).toBe("bay");
    expect(opened.presentation?.coverImage).toMatch(/^data:image\/png;base64,/);
    expect(await counters()).toEqual({ [link.token]: 0 });
    await service.revokeShare(testUserId, link.id);
    await expect(service.findShareByToken(link.token, true)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.verifyPublicShare(link.token, "example-fixture", true)).rejects.toBeInstanceOf(NotFoundException);
    await dataSource.query(`DELETE FROM ${table} WHERE id = $1`, [link.id]);
    expect(await dataSource.query("SELECT cover FROM public_share_appearance WHERE id = $1", [link.id])).toEqual([]);
  });

  it("ограничивает глобальный фон актуальной сессией администратора", async () => {
    const controller = new ShareAppearanceController(dataSource);
    const users = dataSource.getRepository(UserEntity);
    const current = await users.findOneByOrFail({ id: testUserId });
    const request = { user: { userId: current.id, email: current.email, sessionVersion: current.sessionVersion } } as
      Parameters<ShareAppearanceController["getAppearance"]>[0];
    const old = await service.createShareLink(testUserId, testFileId, {});
    try {
      await users.update({ id: current.id }, { role: UserRole.USER });
      await expect(controller.getAppearance(request)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.patchAppearance(request, { defaultCover: "graphite" })).rejects.toBeInstanceOf(ForbiddenException);
      await users.update({ id: current.id }, { role: UserRole.ADMIN });
      await expect(controller.getAppearance(request)).resolves.toEqual({ defaultCover: "bay" });
      await expect(controller.patchAppearance(request, { defaultCover: "night-city" })).resolves.toEqual({ defaultCover: "night-city" });
      await expect(service.findShareByToken(old.token, true)).resolves.toMatchObject({ presentation: { systemCover: "night-city" } });
      await expect(controller.patchAppearance({ user: { ...request.user, sessionVersion: "999" } } as typeof request, { defaultCover: "graphite" })).rejects.toBeInstanceOf(UnauthorizedException);
    } finally {
      await users.update({ id: current.id }, { role: current.role });
    }
  });

  it("выдаёт витрину только после пароля и возвращает список после переноса файла", async () => {
    await dataSource.query(
      `INSERT INTO folders (id, name, "parentId", "userId", "isDeleted")
       VALUES (700, 'Project', NULL, $1, false), (701, 'Elsewhere', NULL, $1, false)`, [testUserId]);
    await dataSource.query(
      `INSERT INTO files (id, name, "mimeType", size, "isFolder", "isDeleted", "userId", "parentId", "folderId") VALUES
       (1700, 'Project', 'application/zip', 0, true, false, $1, NULL, 700),
       (1701, 'Elsewhere', 'application/zip', 0, true, false, $1, NULL, 701),
       (1702, 'Readme.txt', 'text/plain', 10, false, false, $1, 700, NULL),
       (1703, 'Other.txt', 'text/plain', 10, false, false, $1, 701, NULL)`, [testUserId]);
    await expect(service.createShareLink(testUserId, 1702, {
      showcase: true,
    })).rejects.toMatchObject({ status: 400 });
    await expect(service.createShareLink(testUserId, 1700, {
      showcase: true, showcaseFeaturedFileId: 1703,
    })).rejects.toMatchObject({ status: 400 });
    const legacy = await service.createShareLink(testUserId, 1700, {});
    expect((await service.findShareByToken(legacy.token, true)).presentation).toEqual({ systemCover: "bay" });
    const open = await service.createShareLink(testUserId, 1700, {
      showcase: true,
    });
    expect((await service.findShareByToken(open.token, true)).presentation)
      .toEqual({ systemCover: "bay", showcase: {} });
    const link = await service.createShareLink(testUserId, 1700, {
      showcase: true, showcaseIntro: "  <strong>Проект</strong>  ", showcaseFeaturedFileId: 1702,
      password: "showcase-password", maxDownloads: 1,
    });
    expect((await service.findShareByToken(link.token, true)).presentation).toBeUndefined();
    await expect(service.verifyPublicShare(link.token, "bad-password", true)).rejects.toBeInstanceOf(ForbiddenException);
    const verified = await service.verifyPublicShare(link.token, "showcase-password", true);
    expect(verified.presentation).toEqual({ systemCover: "bay", showcase: {
      intro: "<strong>Проект</strong>", featuredFile: { id: 1702, name: "Readme.txt" },
    } });
    expect((await counters())[link.token]).toBe(0);
    await dataSource.query('UPDATE files SET "parentId" = 701 WHERE id = 1702');
    expect((await service.verifyPublicShare(link.token, "showcase-password", true)).presentation)
      .toEqual({ systemCover: "bay" });
    await service.revokeShare(testUserId, link.id);
    await expect(service.verifyPublicShare(link.token, "showcase-password", true)).rejects.toBeInstanceOf(NotFoundException);
  });

  async function insertShare(
    token: string,
    maxDownloads: number | null,
    downloadCount = 0,
    active = true,
    expiresAt: Date | null = null,
  ): Promise<void> {
    await dataSource.query(
      `INSERT INTO ${table} ("token", "maxDownloads", "downloadCount", "isActive", "expiresAt", "userId", "fileId") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [token, maxDownloads, downloadCount, active, expiresAt, testUserId, testFileId],
    );
  }

  async function counters(): Promise<Record<string, number>> {
    const rows: Array<{ token: string; count: number }> =
      await dataSource.query(
        `SELECT "token", "downloadCount"::int AS count FROM ${table}`,
      );
    return Object.fromEntries(rows.map((row) => [row.token, row.count]));
  }

  it("допускает ровно 3 из 20 конкурентных запросов при лимите 3", async () => {
    await insertShare("limited", 3);
    await insertShare("other", 10, 1);
    await insertShare("expired", 10, 2, true, new Date("2000-01-01"));
    await insertShare("revoked", 10, 3, false);

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        service.incrementDownloadCount("limited"),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(3);
    const rejected = results.filter((result) => result.status === "rejected");
    expect(rejected).toHaveLength(17);
    const reasons = (rejected as PromiseRejectedResult[]).map((result) => result.reason);
    expect(reasons).toEqual(Array.from({ length: 17 }, () => expect.any(NotFoundException)));
    expect(await counters()).toEqual({
      limited: 3,
      other: 1,
      expired: 2,
      revoked: 3,
    });
  });

  it("не использует чужие строки при исчерпанном, истёкшем, отозванном или неизвестном token", async () => {
    await insertShare("exhausted", 3, 3);
    await insertShare("other", 10, 1);
    await insertShare("expired", 10, 2, true, new Date("2000-01-01"));
    await insertShare("revoked", 10, 3, false);
    for (const token of ["exhausted", "expired", "revoked", "missing"]) {
      await expect(
        service.incrementDownloadCount(token),
      ).rejects.toBeInstanceOf(NotFoundException);
    }
    expect(await counters()).toEqual({
      exhausted: 3,
      other: 1,
      expired: 2,
      revoked: 3,
    });
  });

  it("сохраняет null как unlimited при конкурентных запросах", async () => {
    await insertShare("unlimited", null);
    await Promise.all(
      Array.from({ length: 20 }, () =>
        service.incrementDownloadCount("unlimited"),
      ),
    );
    expect(await counters()).toEqual({ unlimited: 20 });
  });

  it("ограничивает folder share поддеревом и повторно проверяет scope при admission", async () => {
    await dataSource.query(
      `INSERT INTO "${schema}"."folders" (id, name, "parentId", "userId", "isDeleted") VALUES
       (200, 'Root', NULL, $1, false),
       (201, 'Nested', 200, $1, false),
       (202, 'Sibling', NULL, $1, false)`,
      [testUserId],
    );
    await dataSource.query(
      `INSERT INTO "${schema}"."files"
       (id, name, "mimeType", size, "isFolder", "isDeleted", "userId", "parentId", "folderId") VALUES
       (1200, 'Root', 'application/zip', 0, true, false, $1, NULL, 200),
       (1201, 'Nested', 'application/zip', 0, true, false, $1, 200, 201),
       (1202, 'Sibling', 'application/zip', 0, true, false, $1, NULL, 202),
       (1300, 'inside.txt', 'text/plain', 5, false, false, $1, 201, NULL),
       (1301, 'outside.txt', 'text/plain', 5, false, false, $1, 202, NULL)`,
      [testUserId],
    );
    await dataSource.query(
      `INSERT INTO ${table} (token, "maxDownloads", "downloadCount", "isActive", "userId", "fileId", "isFolder")
       VALUES ('folder-scope', 2, 0, true, $1, 1200, true)`,
      [testUserId],
    );

    const root = await service.listSharedChildren("folder-scope", { limit: 50, offset: 0 });
    expect(root.items.map((item: { id: number; kind: string }) => [item.id, item.kind]))
      .toEqual([[201, "folder"]]);
    const nested = await service.listSharedChildren(
      "folder-scope",
      { parentId: 201, limit: 50, offset: 0 },
    );
    expect(nested.items.map((item: { id: number; kind: string }) => [item.id, item.kind]))
      .toEqual([[1300, "file"]]);
    await expect(service.resolveSharedFolderFile(await service.findShareByToken("folder-scope"), 1301))
      .rejects.toBeInstanceOf(NotFoundException);

    await expect(service.incrementFolderDownloadCount("folder-scope", 1300))
      .resolves.toEqual({ downloadCount: "1" });
    await dataSource.query(
      `UPDATE "${schema}"."files" SET "parentId" = 202 WHERE id = 1300`,
    );
    await expect(service.incrementFolderDownloadCount("folder-scope", 1300))
      .rejects.toBeInstanceOf(NotFoundException);
    expect((await counters())["folder-scope"]).toBe(1);

    await dataSource.query(
      `UPDATE "${schema}"."files" SET "parentId" = 201 WHERE id = 1300`,
    );
    const concurrent = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        service.incrementFolderDownloadCount("folder-scope", 1300),
      ),
    );
    expect(concurrent.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect((await counters())["folder-scope"]).toBe(2);

    await dataSource.query(
      `INSERT INTO "${schema}"."folders" (id, name, "parentId", "userId", "isDeleted")
       VALUES (199, 'Deleted ancestor', NULL, $1, true)`,
      [testUserId],
    );
    await dataSource.query(
      `INSERT INTO "${schema}"."files"
       (id, name, "mimeType", size, "isFolder", "isDeleted", "userId", "parentId", "folderId")
       VALUES (1199, 'Deleted ancestor', 'application/zip', 0, true, true, $1, NULL, 199)`,
      [testUserId],
    );
    await dataSource.query(
      `UPDATE "${schema}"."folders" SET "parentId" = 199 WHERE id = 200`,
    );
    await expect(service.listSharedChildren("folder-scope", { limit: 50, offset: 0 }))
      .rejects.toBeInstanceOf(NotFoundException);
    await dataSource.query(
      `UPDATE ${table} SET "downloadCount" = 0 WHERE token = 'folder-scope'`,
    );
    await expect(service.incrementFolderDownloadCount("folder-scope", 1300))
      .rejects.toBeInstanceOf(NotFoundException);
    expect((await counters())["folder-scope"]).toBe(0);
  });

  it("миграция up сохраняет старые строки с null, а down удаляет только maxDownloads", async () => {
    await migration.down(migrationRunner);
    try {
      await dataSource.query(
        `INSERT INTO ${table} ("token", "downloadCount", "userId", "fileId") VALUES ($1, $2, $3, $4)`,
        ["existing", 7, testUserId, testFileId],
      );
      await migration.up(migrationRunner);
      expect(
        await dataSource.query(`SELECT "maxDownloads" FROM ${table}`),
      ).toEqual([{ maxDownloads: null }]);
      await migration.down(migrationRunner);
      const columns: Array<{ column_name: string }> = await dataSource.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'share_links'`,
        [schema],
      );
      expect(columns.map((c) => c.column_name)).not.toContain(
        "maxDownloads",
      );
      expect(await counters()).toEqual({ existing: 7 });
    } finally {
      await migration.up(migrationRunner);
    }
  });

  it("5 concurrent wrong passwords → exactly 5 failedAttempts + lock", async () => {
    const passwordHash = await bcrypt.hash("secret", 10);
    // Create user/file tables (not in migration) and insert test data via repos.
    await dataSource.query(`SET search_path TO "${schema}"`);
    await new CreateFilesTable1746824920000().up(migrationRunner);
    await new AddFileUploadId1746825080000().up(migrationRunner);
    await dataSource.query(
      `INSERT INTO "${schema}"."users" ("id", "email", "password", "isActive") VALUES ($1, $2, $3, $4)`,
      [1, "lockout@test", "test-password", true],
    );
    await dataSource.query(
      `INSERT INTO "${schema}"."files" ("id", "name", "mimeType", "size", "isFolder", "isDeleted", "userId") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [1, "test.png", "image/png", 100, false, false, 1],
    );
    await dataSource.getRepository(ShareLinkEntity).save({
      token: "locktest", password: passwordHash, maxDownloads: null,
      downloadCount: 0, isActive: true, expiresAt: null,
      userId: 1, fileId: 1, failedAttempts: 0, lockedUntil: null,
    } as any);

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => service.verifySharePassword("locktest", "wrong")),
    );

    const outcomes = results.map((r) =>
      r.status === "fulfilled" ? "success" : r.reason?.message ?? "error",
    );
    for (const o of outcomes) {
      expect(["Invalid password", "Too many password attempts"]).toContain(o);
    }

    const share = await dataSource.getRepository(ShareLinkEntity).findOne({
      where: { token: "locktest" },
    });
    expect(share).not.toBeNull();
    expect(share!.failedAttempts).toBe(5);
    expect(share!.lockedUntil).not.toBeNull();
    expect(share!.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it("истёкший lock + 1 wrong password → series reset: failedAttempts=1, lockedUntil=NULL", async () => {
    const passwordHash = await bcrypt.hash("secret", 10);
    await dataSource.query(`SET search_path TO "${schema}"`);
    await new CreateFilesTable1746824920000().up(migrationRunner);
    await new AddFileUploadId1746825080000().up(migrationRunner);
    await dataSource.query(
      `INSERT INTO "${schema}"."users" ("id", "email", "password", "isActive") VALUES ($1, $2, $3, $4)`,
       [2, "expirelockout@test", "test-password", true],
    );
    await dataSource.query(
      `INSERT INTO "${schema}"."files" ("id", "name", "mimeType", "size", "isFolder", "isDeleted", "userId") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [2, "test.png", "image/png", 100, false, false, 2],
    );
    await dataSource.getRepository(ShareLinkEntity).save({
      token: "expiretest", password: passwordHash, maxDownloads: null,
      downloadCount: 0, isActive: true, expiresAt: null,
      userId: 2, fileId: 2, failedAttempts: 5, lockedUntil: new Date(Date.now() - 60000),
    } as any);

    await expect(service.verifySharePassword("expiretest", "wrong")).rejects.toThrow(
      "Invalid password",
    );

    const share = await dataSource.getRepository(ShareLinkEntity).findOne({
      where: { token: "expiretest" },
    });
    expect(share).not.toBeNull();
    expect(share!.failedAttempts).toBe(1);
    expect(share!.lockedUntil).toBeNull();
  });
});
