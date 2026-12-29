import { CreateFileActivity1792833600000 } from "../migrations/1792833600000-CreateFileActivity";
import { UploadWorkspaceEntity, LEGACY_UPLOAD_WORKSPACE } from "../entities/upload-workspace.entity";
import { StorageLocationEntity, LEGACY_STORAGE_LOCATION } from "../entities/storage-location.entity";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ConfigService } from "@nestjs/config";
import { DataSource, EntityManager } from "typeorm";
import { FileEntity } from "../entities/file.entity";
import { FolderEntity } from "../entities/folder.entity";
import { RefreshTokenEntity } from "../entities/refresh-token.entity";
import { ShareLinkEntity } from "../entities/share-link.entity";
import { UploadSessionEntity } from "../entities/upload-session.entity";
import { UploadChunkEntity } from "../entities/upload-chunk.entity";
import { UserEntity } from "../entities/user.entity";
import { StorageService } from "../storage/storage.service";
import { UsersService } from "../users/users.service";
import { FilesService } from "./files.service";
import { FileCopyAdmissionService } from "./file-copy-admission.service";
import { SearchMetadataIndexes1792833500000 } from "../migrations/1792833500000-SearchMetadataIndexes";
import { FileCopyAdmission1792831300000 } from "../migrations/1792831300000-FileCopyAdmission";

const testDatabaseUrl = process.env.HOMECLOUD_TEST_DATABASE_URL;
const describePostgres = testDatabaseUrl ? describe : describe.skip;

describePostgres("FilesService Stage B2 — реальный PostgreSQL", () => {
  const schema = `files_b2_${randomUUID().replace(/-/g, "")}`;
  let admin: DataSource;
  let dataSource: DataSource;
  let service: FilesService;
  let copyService: FilesService;
  let copyStorage: StorageService;
  let copyRoot: string;
  const storage = {
    resolveFilePath: (file: { storagePath: string }) => file.storagePath,
    deleteFile: jest.fn(),
  };
  const users = {
    decrementStorageUsed: jest.fn(),
  };

  beforeAll(async () => {
    admin = new DataSource({ type: "postgres", url: testDatabaseUrl });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    dataSource = new DataSource({
      type: "postgres",
      url: testDatabaseUrl,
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
    await dataSource.initialize();
    await dataSource.getRepository(StorageLocationEntity).save(LEGACY_STORAGE_LOCATION);
    await dataSource.getRepository(UploadWorkspaceEntity).save(LEGACY_UPLOAD_WORKSPACE);
    const migrationRunner = dataSource.createQueryRunner();
    try {
      await migrationRunner.connect();
      await migrationRunner.startTransaction();
      await new FileCopyAdmission1792831300000().up(migrationRunner);
      await new SearchMetadataIndexes1792833500000().up(migrationRunner);
      await new CreateFileActivity1792833600000().up(migrationRunner);
      await migrationRunner.commitTransaction();
    } catch (error) {
      if (migrationRunner.isTransactionActive) {
        await migrationRunner.rollbackTransaction();
      }
      throw error;
    } finally {
      await migrationRunner.release();
    }
    service = new FilesService(
      dataSource.getRepository(FileEntity),
      dataSource.getRepository(FolderEntity),
      storage as any,
      users as any,
      new FileCopyAdmissionService(dataSource),
    );
    copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "homecloud-copy-pg-"));
    copyStorage = new StorageService(
      new ConfigService({ STORAGE_PATH: copyRoot }),
    );
    copyService = new FilesService(
      dataSource.getRepository(FileEntity),
      dataSource.getRepository(FolderEntity),
      copyStorage,
      new UsersService(dataSource.getRepository(UserEntity)),
      new FileCopyAdmissionService(dataSource),
    );
  }, 30000);

  afterAll(async () => {
    if (dataSource?.isInitialized) await dataSource.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.destroy();
    }
    if (copyRoot) fs.rmSync(copyRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await dataSource.query("DELETE FROM file_copy_operations");
    await dataSource.getRepository(FileEntity).createQueryBuilder().delete().execute();
    await dataSource.getRepository(FolderEntity).createQueryBuilder().delete().execute();
    await dataSource.getRepository(UserEntity).createQueryBuilder().delete().execute();
    jest.clearAllMocks();
  });

  async function createUser() {
    return dataSource.getRepository(UserEntity).save({
      email: `${randomUUID()}@example.test`,
      password: "hash",
      name: "Test",
      storageQuota: 10_000,
      storageUsed: 0,
    });
  }

  async function createMirror(
    userId: number,
    folderId: number,
    name: string,
    parentId: number | null = null,
  ): Promise<FileEntity> {
    const repository = dataSource.getRepository(FileEntity);
    return repository.save(repository.create({
      name,
      size: 0,
      mimeType: "application/zip",
      isFolder: true,
      isDeleted: false,
      parentId,
      folderId,
      userId,
    }));
  }

  describe("GS-1A: реальный PostgreSQL", () => {
    it("combines filter-only metadata with exact size/date bounds and ownership", async () => {
      const owner = await createUser();
      const foreign = await createUser();
      const legacy = await dataSource.getRepository(FolderEntity).save({name: "legacy", userId: owner.id});
      const normal = await dataSource.getRepository(FolderEntity).save({name: "visible.mp4", userId: owner.id});
      await createMirror(owner.id, normal.id, normal.name);
      async function add(name: string, size: string, modified: string, userId = owner.id, parentId: number|null = null, isDeleted = false) {
        const key = randomUUID();
        await dataSource.query(`INSERT INTO files(name, size, "updatedAt", "userId", "parentId", "isDeleted", "storagePath", "storageLocationId", "relativeObjectKey")
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [name,size,modified,userId,parentId,isDeleted,'/storage/'+key,LEGACY_STORAGE_LOCATION.id,key]);
      }
      const lower = "2026-11-01T00:00:00.000";
      const upper = "2026-12-01T00:00:00.000";
      await add("A.MP4", "9007199254740993", lower, owner.id, normal.id);
      await add("B.mp4", "9007199254740994", "2026-11-30T23:59:59.999");
      await add("C.mp4", "9007199254740992", lower);
      await add("D.mp4", "9007199254740995", upper);
      await add("E.mp4.zip", "9007199254740993", lower);
      await add(".mp4", "9007199254740993", lower);
      await add("foreign.mp4", "9007199254740993", lower, foreign.id);
      await add("legacy.mp4", "9007199254740993", lower, owner.id, legacy.id);
      await add("trash.mp4", "9007199254740993", lower, owner.id, null, true);
      const criteria = { type: "video" as const, ext: "mp4", minBytes: "9007199254740993", maxBytes: "9007199254740994", modifiedFrom: lower+"Z", modifiedBefore: upper+"Z" };
      const search = service.search.bind(service);
      const first = await search(owner.id, null, 1, 0, criteria);
      expect(first.folders).toEqual([]);
      expect(first.files.map(f => f.name)).toEqual(["A.MP4"]);
      expect(first.hasMore).toBe(true);
      const second = await search(owner.id, null, 1, 1, criteria);
      expect(second.files.map(f => f.name)).toEqual(["B.mp4"]);
      expect(second.hasMore).toBe(false);
      expect((await search(owner.id, "A.", 20, 0, criteria)).files.map(f=>f.name)).toEqual(["A.MP4"]);
      const folderPage = await search(owner.id, null, 20, 0, {type:"folder"});
      expect(folderPage.files).toEqual([]);
      expect(folderPage.folders.map(f=>f.name)).toEqual(["visible.mp4"]);
      const exact = await search(owner.id, null, 20, 0, {ext:"mp4", maxBytes:"9007199254740993"});
      expect(exact.files.map(f=>f.name)).toEqual(["A.MP4","C.mp4"]);
      expect(exact.folders).toEqual([]);

    });

    it("uses partial metadata indexes for selective searches in a populated catalog", async () => {
      const owner = await createUser();
      await dataSource.query(`INSERT INTO files(name, size, "updatedAt", "userId", "storagePath", "storageLocationId", "relativeObjectKey")
        SELECT 'row-'||i||'.txt', i, '2026-01-01'::timestamp, $1, '/synthetic/'||i, $2, 'synthetic-'||i
        FROM generate_series(1,12000) i`, [owner.id, LEGACY_STORAGE_LOCATION.id]);
      await dataSource.query(`INSERT INTO files(name, size, "updatedAt", "userId", "storagePath", "storageLocationId", "relativeObjectKey")
        VALUES ('rare.MP4',1099511627776,'2026-12-01', $1,'/synthetic/rare',$2,'synthetic-rare')`, [owner.id,LEGACY_STORAGE_LOCATION.id]);
      await dataSource.query('ANALYZE files');
      const predicates = [
        ["idx_search_file_extension", "lower(substring(name from '^.+[.]([^.]+)$') COLLATE \"C\") = 'mp4'"],
        ["idx_search_file_size", "size >= 1099511627776"],
        ["idx_search_file_modified", `"updatedAt" >= '2026-11-01'::timestamp`],
      ];
      for (const [index,predicate] of predicates) {
        const [plan] = await dataSource.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT id FROM files WHERE "userId"=$1 AND NOT "isDeleted" AND NOT "isFolder" AND ${predicate}
          ORDER BY name,id LIMIT 21`, [owner.id]);
        const evidence = JSON.stringify(plan);
        expect(evidence).toContain(index);
        console.info("Search metadata EXPLAIN", index, plan["QUERY PLAN"][0]["Execution Time"]);
      }
      expect((await service.search(owner.id, null, 20, 0, {type:"video", minBytes:"1099511627776"})).files.map(f=>f.name)).toEqual(["rare.MP4"]);
    });

    it("L-01: передаёт актуальное поколение содержимого в каталог и поиск", async () => {
      const owner = await createUser();
      const files = dataSource.getRepository(FileEntity);

      const key = randomUUID();
      const firstGeneration = randomUUID();
      const nextGeneration = randomUUID();

      const entry = await files.save(files.create({
        name: "preview-generation.png",
        storagePath: `/storage/${key}`,
        storageLocationId: LEGACY_STORAGE_LOCATION.id,
        relativeObjectKey: key,
        size: 100,
        mimeType: "image/png",
        contentGeneration: firstGeneration,
        isFolder: false,
        isDeleted: false,
        userId: owner.id,
      }));

      const before = await service.search(
        owner.id, "preview-generation", 20, 0,
      );

      expect(before.files).toHaveLength(1);
      expect(before.files[0].contentGeneration).toBe(firstGeneration);

      // Изолированно проверяем передачу уже изменённого поколения.
      // Сам триггер смены поколения проверяется preview-identity.postgres.
      await dataSource.query(
        'UPDATE files SET "contentGeneration"=$1 WHERE id=$2',
        [nextGeneration, entry.id],
      );

      const after = await service.search(
        owner.id, "preview-generation", 20, 0,
      );

      expect(after.files).toHaveLength(1);
      expect(after.files[0]).toEqual({
        ...before.files[0],
        contentGeneration: nextGeneration,
      });

      const directory = await service.findAll(owner.id);

      expect(directory.find(file => file.id === entry.id))
        .toMatchObject({
          contentGeneration: nextGeneration,
          name: entry.name,
          mimeType: entry.mimeType,
        });

      expect(after.files[0]).not.toHaveProperty("contentSha256");
      expect(after.files[0]).not.toHaveProperty("previewBinding");
    });

    it("ищет LIKE-символы буквально, без чужих и удалённых записей", async () => {
      const owner = await createUser();
      const other = await createUser();
      const files = dataSource.getRepository(FileEntity);
      const folders = dataSource.getRepository(FolderEntity);

      async function addFile(userId: number, name: string, isDeleted = false) {
        const key = randomUUID();
        return files.save(files.create({
          name,
          storagePath: `/storage/${key}`,
          storageLocationId: LEGACY_STORAGE_LOCATION.id,
          relativeObjectKey: key,
          size: 1,
          mimeType: "text/plain",
          isFolder: false,
          isDeleted,
          userId,
        }));
      }

      await addFile(owner.id, "100%_!.txt");
      await addFile(owner.id, "100ABC!.txt");
      await addFile(owner.id, "100%_!-deleted.txt", true);
      await addFile(other.id, "100%_!-other.txt");

      const matchingFolder = await folders.save({ name: "100%_!-folder", userId: owner.id });
      await createMirror(owner.id, matchingFolder.id, matchingFolder.name);
      await folders.save({ name: "100ABC!-folder", userId: owner.id });
      await folders.save({ name: "100%_!-other", userId: other.id });
      await folders.save({
        name: "100%_!-deleted",
        userId: owner.id,
        isDeleted: true,
      });

      const result = await service.search(owner.id, "100%_!", 20, 0);

      expect(result.files.map((item) => item.name)).toEqual(["100%_!.txt"]);
      expect(result.folders.map((item) => item.name)).toEqual([
        "100%_!-folder",
      ]);
    });

    it("сохраняет границы доступа для legacy-папки без зеркала", async () => {
      const owner = await createUser();
      const other = await createUser();
      const folders = dataSource.getRepository(FolderEntity);
      const files = dataSource.getRepository(FileEntity);

      const legacy = await folders.save({
        name: "match-legacy",
        userId: owner.id,
      });
      const normal = await folders.save({
        name: "match-normal",
        userId: owner.id,
      });
      await createMirror(owner.id, normal.id, normal.name);

      const nested = await folders.save({
        name: "match-nested",
        userId: owner.id,
        parentId: legacy.id,
      });
      await createMirror(owner.id, nested.id, nested.name, legacy.id);

      const broken = await folders.save({
        name: "match-broken",
        userId: owner.id,
      });
      const brokenMirror = await createMirror(owner.id, broken.id, broken.name);
      await files.update({ id: brokenMirror.id }, { isDeleted: true });

      const brokenChild = await folders.save({
        name: "match-broken-child",
        userId: owner.id,
        parentId: broken.id,
      });
      await createMirror(owner.id, brokenChild.id, brokenChild.name, broken.id);


      const deleted = await folders.save({
        name: "match-deleted",
        userId: owner.id,
        parentId: legacy.id,
        isDeleted: true,
      });

      async function addFile(userId: number, parentId: number, name: string) {
        const key = randomUUID();
        return files.save(files.create({
          name, userId, parentId,
          storagePath: `/storage/${key}`,
          storageLocationId: LEGACY_STORAGE_LOCATION.id,
          relativeObjectKey: key,
          size: 1,
          mimeType: "text/plain",
          isFolder: false,
        }));
      }

      await addFile(owner.id, legacy.id, "match-owned.txt");
      await addFile(owner.id, nested.id, "match-nested.txt");
      await addFile(owner.id, brokenChild.id, "match-broken-child.txt");
      await addFile(other.id, legacy.id, "match-foreign.txt");
      await addFile(owner.id, deleted.id, "match-hidden.txt");
      await addFile(owner.id, normal.id, "match-normal.txt");

      const result = await service.search(owner.id, "match", 50, 0);

      expect(result.folders.map(item => item.name)).toEqual(["match-normal"]);
      expect(result.files.map(item => item.name)).toEqual([
        "match-normal.txt",
      ]);

      const foreign = await service.search(other.id, "match", 50, 0);
      expect(foreign.files).toEqual([]);
      expect(foreign.folders).toEqual([]);

      await expect(service.findFolder(owner.id, legacy.id))
        .rejects.toThrow("Folder mirror not found");
      await expect(service.findFolder(owner.id, broken.id))
        .rejects.toThrow("Folder mirror not found");
    });

    it("matches canonical visibility for wrong root/child mirror parent and every descendant", async () => {
      const owner = await createUser();
      const folders = dataSource.getRepository(FolderEntity);
      const files = dataSource.getRepository(FileEntity);
      const goodRoot = await folders.save({name: "edge-good-root", userId: owner.id});
      await createMirror(owner.id, goodRoot.id, goodRoot.name);
      const badRoot = await folders.save({name: "edge-bad-root", userId: owner.id});
      await createMirror(owner.id, badRoot.id, badRoot.name, goodRoot.id);
      const badChild = await folders.save({name:"edge-bad-child", userId:owner.id,parentId:goodRoot.id});
      await createMirror(owner.id,badChild.id,badChild.name);
      const descendant = await folders.save({name:"edge-descendant",userId:owner.id,parentId:badChild.id});
      await createMirror(owner.id,descendant.id,descendant.name,badChild.id);
      const goodChild = await folders.save({name:"edge-good-child",userId:owner.id,parentId:goodRoot.id});
      const goodMirror = await createMirror(owner.id,goodChild.id,goodChild.name,goodRoot.id);
      async function content(parentId: number|null, name: string) {
        const key = randomUUID();
        return files.save(files.create({name,parentId,userId:owner.id,size:1,mimeType:"text/plain",
          storagePath:"/storage/"+key,storageLocationId:LEGACY_STORAGE_LOCATION.id,relativeObjectKey:key,isFolder:false}));
      }
      const hidden = await Promise.all([
        content(badRoot.id,"edge-bad-root.txt"),content(badChild.id,"edge-bad-child.txt"),content(descendant.id,"edge-descendant.txt"),
      ]);
      for (const file of hidden) {
        await expect(service.withVisibleContentFile(owner.id,file.id,entry=>entry.id)).rejects.toThrow("File not found");
        expect(await service.findAll(owner.id,file.parentId!,"edge")).toEqual([]);
      }
      const good = await content(goodChild.id,"edge-good-child.txt");
      const top = await content(null,"edge-root-file.txt");
      await expect(service.withVisibleContentFile(owner.id,good.id,entry=>entry.id)).resolves.toBe(good.id);
      await expect(service.withVisibleContentFile(owner.id,top.id,entry=>entry.id)).resolves.toBe(top.id);
      expect((await service.search(owner.id,null,20,0,{ext:"txt"})).files.map(entry=>entry.id)).toEqual([good.id,top.id]);
      expect((await service.search(owner.id,"edge")).folders.map(entry=>entry.name)).toEqual(["edge-good-child","edge-good-root"]);
      const selected = await service.search(owner.id,"edge-good-child",20,0,{type:"folder"});
      expect(selected.folders).toEqual([expect.objectContaining({id:goodChild.id,shareFileId:goodMirror.id})]);
      expect((await service.findAll(owner.id,goodChild.id,"edge")).map(entry=>entry.id)).toEqual([good.id]);
    });

    it("matches canonical visibility at depth 256 and hides depth 257 from global and scoped search", async () => {
      const owner = await createUser();
      let parent: number | null = null;
      let boundary = 0;
      for(let depth=1;depth<=257;depth++) {
        const name = depth>=256 ? `depth-edge-${depth}` : `level-${depth}`;
        const rows: Array<{id:number}> = await dataSource.query(
          'INSERT INTO folders(name,"userId","parentId") VALUES ($1,$2,$3) RETURNING id',[name,owner.id,parent]);
        const id: number = rows[0].id;
        await dataSource.query('INSERT INTO files(name,"userId","parentId","folderId","isFolder",size) VALUES ($1,$2,$3,$4,true,0)',[name,owner.id,parent,id]);
        if(depth===256) boundary=id;
        parent=id;
      }
      const files = dataSource.getRepository(FileEntity);
      async function add(parentId: number, name: string) {
        const key=randomUUID();
        return files.save(files.create({name,parentId,userId:owner.id,size:1,mimeType:"text/plain",isFolder:false,
          storagePath:"/storage/"+key,storageLocationId:LEGACY_STORAGE_LOCATION.id,relativeObjectKey:key}));
      }
      const visible = await add(boundary,"depth-edge-256.txt");
      const hidden = await add(parent!,"depth-edge-257.txt");
      await expect(service.withVisibleContentFile(owner.id,visible.id,entry=>entry.id)).resolves.toBe(visible.id);
      await expect(service.withVisibleContentFile(owner.id,hidden.id,entry=>entry.id)).rejects.toThrow("File not found");
      const result = await service.search(owner.id,"depth-edge",20,0,{ext:"txt"});
      expect(result.files.map(file=>file.id)).toEqual([visible.id]);
      expect((await service.search(owner.id,"depth-edge",20,0,{type:"folder"})).folders.map(folder=>folder.id)).toEqual([boundary]);
      expect((await service.findAll(owner.id,boundary,"depth-edge")).map(file=>file.id)).toEqual([visible.id]);
      expect(await service.findAll(owner.id,parent!,"depth-edge")).toEqual([]);
    },15000);

    it("измеряет поиск по широкому и глубокому дереву", async () => {
      const owner = await createUser();
      const folders = dataSource.getRepository(FolderEntity);

      const root = await folders.save({
        name: "perf-root",
        userId: owner.id,
      });
      await createMirror(owner.id, root.id, root.name);

      await dataSource.query(
        `INSERT INTO folders ("name", "userId", "parentId")
         SELECT 'perf-item-' || n, $1, $2
         FROM generate_series(1, 3000) AS g(n)`,
        [owner.id, root.id],
      );

      await dataSource.query(
        `INSERT INTO files ("name", "userId", "isFolder",
                            "folderId", "size", "parentId")
         SELECT name, $1, true, id, 0, "parentId"
         FROM folders
         WHERE "userId" = $1 AND "parentId" = $2`,
        [owner.id, root.id],
      );

      // Воспроизводим индекс из production-миграции.
      await dataSource.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS "uq_files_folderId"
         ON "files"("folderId")
         WHERE "folderId" IS NOT NULL`,
      );

      // Отдельная цепочка глубиной 80 уровней.
      let deepParentId = root.id;
      for (let depth = 1; depth <= 80; depth++) {
        const nested = await folders.save({
          name: `perf-depth-${depth}`,
          userId: owner.id,
          parentId: deepParentId,
        });
        await createMirror(owner.id, nested.id, nested.name, deepParentId);
        deepParentId = nested.id;
      }

      await dataSource.query("ANALYZE folders");
      await dataSource.query("ANALYZE files");

      const spy = jest.spyOn(EntityManager.prototype, "query");
      let result: Awaited<ReturnType<FilesService["search"]>>;
      let captured: [string, unknown[]] | undefined;

      try {
        result = await service.search(owner.id, "perf-item", 50, 0);
        captured = spy.mock.calls.find(([sql]) =>
          sql.includes("WITH RECURSIVE visible_folders")
        ) as [string, unknown[]] | undefined;
      } finally {
        spy.mockRestore();
      }

      expect(result.folders).toHaveLength(50);
      expect(result.files).toHaveLength(0);
      expect(result.hasMore).toBe(true);

      if (!captured) throw new Error("Search SQL not captured");

      const plans = await dataSource.query(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${captured[0]}`,
        captured[1],
      );

      const plan = plans[0]["QUERY PLAN"][0];

      console.info("GS-1A PostgreSQL performance:", JSON.stringify({
        folders: 3081,
        depth: 80,
        pageSize: 50,
        planningMs: plan["Planning Time"],
        executionMs: plan["Execution Time"],
        sharedHitBlocks: plan.Plan["Shared Hit Blocks"],
      }));
    }, 30000);

    it("сбрасывает statement_timeout после отмены транзакции", async () => {
      const runner = dataSource.createQueryRunner();
      await runner.connect();

      try {
        const before = await runner.query("SHOW statement_timeout");
        await runner.startTransaction();

        try {
          await runner.query("SET LOCAL statement_timeout = '25ms'");
          await expect(
            runner.query("SELECT pg_sleep(0.1)")
          ).rejects.toMatchObject({
            driverError: { code: "57014" },
          });
        } finally {
          await runner.rollbackTransaction();
        }

        expect(await runner.query("SHOW statement_timeout")).toEqual(before);
      } finally {
        if (runner.isTransactionActive) await runner.rollbackTransaction();
        await runner.release();
      }
    });

    it.each(["global", "legacy"])("отменяет реальный %s поиск по SQL timeout и восстанавливает соединение", async (mode) => {
      const owner = await createUser();
      const lock = dataSource.createQueryRunner();
      await lock.connect();
      await lock.startTransaction();
      const before = await dataSource.query("SHOW statement_timeout");
      try {
        await lock.query("LOCK TABLE files IN ACCESS EXCLUSIVE MODE");
        const pending = mode === "global"
          ? service.search(owner.id, "match")
          : service.findAll(owner.id, undefined, "match");
        await expect(pending).rejects.toMatchObject({
          status: 503, message: "Search temporarily unavailable",
        });
      } finally {
        await lock.rollbackTransaction();
        await lock.release();
      }
      expect(await dataSource.query("SHOW statement_timeout")).toEqual(before);
      expect((await service.search(owner.id, "match")).files).toEqual([]);
    }, 10000);

    it("ограничивает старый поиск текущей папкой, буквальным ILIKE и безопасной страницей", async () => {
      const owner = await createUser();
      const other = await createUser();
      const folders = dataSource.getRepository(FolderEntity);
      const folder = await folders.save({ name: "visible", userId: owner.id });
      await createMirror(owner.id, folder.id, folder.name);
      const files = dataSource.getRepository(FileEntity);
      async function add(userId: number, name: string, parentId: number | null, isDeleted = false) {
        const key = randomUUID();
        return files.save(files.create({ name, userId, parentId, isDeleted,
          storagePath: `/private/${key}`, storageLocationId: LEGACY_STORAGE_LOCATION.id,
          relativeObjectKey: key, size: 1, mimeType: "text/plain", isFolder: false }));
      }
      await add(owner.id, "100%_!-root", null);
      await add(other.id, "100%_!-other", folder.id);
      await add(owner.id, "100%_!-deleted", folder.id, true);
      await add(owner.id, "100ABC!-wildcard", folder.id);
      for (let n = 0; n < 55; n++) await add(owner.id, `100%_!-${String(n).padStart(2, "0")}`, folder.id);
      const first = await service.findAll(owner.id, folder.id, "100%_!");
      expect(first).toHaveLength(20);
      expect(first[0]).toMatchObject({ name: "100%_!-00", isFolder: false, isDeleted: false, isStarred: false });
      const all = await service.findAll(owner.id, folder.id, "100%_!", false, 50);
      expect(all).toHaveLength(50);
      const tail = await service.findAll(owner.id, folder.id, "100%_!", false, 50, 50);
      expect(tail.map(file => file.name)).toEqual(Array.from({ length: 5 }, (_, n) => `100%_!-${50 + n}`));
      expect(JSON.stringify(all)).not.toMatch(/storagePath|relativeObjectKey|storageLocationId|userId/);
      expect((await service.findAll(owner.id, undefined, "100%_!")).map(file => file.name)).toEqual(["100%_!-root"]);
      await files.update({ folderId: folder.id, isFolder: true }, { isDeleted: true });
      expect(await service.findAll(owner.id, folder.id, "100%_!")).toEqual([]);
      await files.update({ folderId: folder.id, isFolder: true }, { isDeleted: false });
      await folders.update(folder.id, { isDeleted: true });
      expect(await service.findAll(owner.id, folder.id, "100%_!")).toEqual([]);
    });

    it("соблюдает limit, offset и стабильную сортировку", async () => {
      const owner = await createUser();
      const files = dataSource.getRepository(FileEntity);
      const folders = dataSource.getRepository(FolderEntity);

      for (let index = 3; index >= 0; index--) {
        const key = randomUUID();
        await files.save(files.create({
          name: `item-${index}`,
          storagePath: `/storage/${key}`,
          storageLocationId: LEGACY_STORAGE_LOCATION.id,
          relativeObjectKey: key,
          size: 1,
          mimeType: "text/plain",
          isFolder: false,
          userId: owner.id,
        }));
        const folder = await folders.save({
          name: `item-${index}`,
          userId: owner.id,
        });
        await createMirror(owner.id, folder.id, folder.name);
      }

      const result = await service.search(owner.id, "item", 2, 2);

      expect(result.files).toEqual([]);
      expect(result.folders.map((item) => item.name)).toEqual([
        "item-2", "item-3",
      ]);
      expect(result).toMatchObject({ limit: 2, offset: 2, hasMore: true });
      const next = await service.search(owner.id, "item", 2, 4);
      expect(next.folders).toEqual([]);
      expect(next.files.map((item) => item.name)).toEqual(["item-0", "item-1"]);
    });

    it("скрывает потомков удалённой папки и внутренние поля", async () => {
      const owner = await createUser();
      const folders = dataSource.getRepository(FolderEntity);
      const files = dataSource.getRepository(FileEntity);
      const deleted = await folders.save({ name: "hidden-root", userId: owner.id, isDeleted: true });
      const child = await folders.save({ name: "match-child", userId: owner.id, parentId: deleted.id });
      await createMirror(owner.id, child.id, child.name, deleted.id);
      const visible = await folders.save({ name: "match-visible", userId: owner.id });
      await createMirror(owner.id, visible.id, visible.name);
      const hiddenKey = randomUUID();
      await files.save(files.create({ name: "match-hidden.txt", userId: owner.id,
        parentId: child.id, storagePath: `/storage/${hiddenKey}`,
        storageLocationId: LEGACY_STORAGE_LOCATION.id, relativeObjectKey: hiddenKey,
        size: 1, mimeType: "text/plain", isFolder: false }));
      const visibleKey = randomUUID();
      await files.save(files.create({ name: "match-visible.txt", userId: owner.id,
        parentId: visible.id, storagePath: `/storage/${visibleKey}`,
        storageLocationId: LEGACY_STORAGE_LOCATION.id, relativeObjectKey: visibleKey,
        size: 1, mimeType: "text/plain", isFolder: false }));

      const result = await service.search(owner.id, "match", 20, 0);
      expect(result.folders.map((item) => item.name)).toEqual(["match-visible"]);
      expect(result.files.map((item) => item.name)).toEqual(["match-visible.txt"]);
      expect(result.hasMore).toBe(false);
      expect(JSON.stringify(result)).not.toMatch(/storagePath|relativeObjectKey|storageLocationId|userId/);
    });
  });

  it("удаляет дерево и зеркала с отличающимися id", async () => {
    const user = await createUser();
    const folders = dataSource.getRepository(FolderEntity);
    const files = dataSource.getRepository(FileEntity);
    const root = await folders.save({ name: "root", userId: user.id });
    const child = await folders.save({ name: "child", userId: user.id, parentId: root.id });
    await files.save(files.create({
      name: "offset", storagePath: "/storage/offset", storageLocationId: LEGACY_STORAGE_LOCATION.id, relativeObjectKey: "offset", size: 1,
      mimeType: "text/plain", isFolder: false, userId: user.id,
    }));
    const rootMirror = await createMirror(user.id, root.id, "root");
    const childMirror = await createMirror(user.id, child.id, "child");
    const content = await files.save(files.create({
      name: "content", storagePath: "/storage/content", storageLocationId: LEGACY_STORAGE_LOCATION.id, relativeObjectKey: "content", size: 23,
      mimeType: "text/plain", isFolder: false,
      parentId: child.id, userId: user.id,
    }));
    expect(rootMirror.id).not.toBe(root.id);
    expect(childMirror.id).not.toBe(child.id);

    await service.removeFolder(user.id, root.id);
    await service.deleteFolderPermanently(user.id, root.id, (await service.getTrash(user.id)).folders[0].trashGeneration);

    expect(await folders.count()).toBe(0);
    expect(await files.findBy({ id: rootMirror.id })).toEqual([]);
    expect(await files.findBy({ id: childMirror.id })).toEqual([]);
    expect(await files.findBy({ id: content.id })).toEqual([]);
    expect(users.decrementStorageUsed).toHaveBeenCalledWith(
      user.id,
      23,
      expect.anything(),
    );
    expect(storage.deleteFile).toHaveBeenCalledWith("/storage/content");
  });

  it("откатывает удаление дерева при отсутствующем зеркале", async () => {
    const user = await createUser();
    const folders = dataSource.getRepository(FolderEntity);
    const root = await folders.save({ name: "root", userId: user.id, isDeleted: true, trashGeneration: randomUUID() });

    await expect(
      service.deleteFolderPermanently(user.id, root.id, root.trashGeneration),
    ).rejects.toThrow("Folder mirror not found");

    expect(await folders.findOneBy({ id: root.id })).not.toBeNull();
    expect(users.decrementStorageUsed).not.toHaveBeenCalled();
    expect(storage.deleteFile).not.toHaveBeenCalled();
  });

  it("emptyTrash удаляет всё дерево и считает файл только один раз", async () => {
    const user = await createUser();
    const folders = dataSource.getRepository(FolderEntity);
    const files = dataSource.getRepository(FileEntity);
    const root = await folders.save({
      name: "root", userId: user.id, isDeleted: true, deletedAt: new Date(), trashGeneration: randomUUID(),
    });
    const child = await folders.save({ name: "child", userId: user.id, parentId: root.id });
    const rootMirror = await createMirror(user.id, root.id, "root");
    rootMirror.isDeleted = true;
    rootMirror.deletedAt = new Date();
    rootMirror.trashGeneration = root.trashGeneration;
    await files.save(rootMirror);
    await createMirror(user.id, child.id, "child");
    await files.save(files.create({
      name: "content", storagePath: "/storage/content", storageLocationId: LEGACY_STORAGE_LOCATION.id, relativeObjectKey: "content", size: 42,
      mimeType: "text/plain", isFolder: false,
      isDeleted: true, deletedAt: new Date(), trashGeneration: randomUUID(), parentId: child.id, userId: user.id,
    }));

    await service.emptyTrash(user.id, (await service.getTrash(user.id)).snapshotToken);

    expect(await folders.count()).toBe(0);
    expect(await files.count()).toBe(0);
    expect(users.decrementStorageUsed).toHaveBeenCalledWith(
      user.id,
      42,
      expect.anything(),
    );
    expect(storage.deleteFile).toHaveBeenCalledTimes(1);
  });

  // SECURE_COPY_PG_RACE_REGRESSION_V1
  async function createCopyRegressionSource() {
    const user = await createUser();
    const sourcePath = copyStorage.generatePath(
      user.id,
      `copy-regression-${randomUUID()}.bin`,
    );
    fs.writeFileSync(sourcePath, Buffer.alloc(100, 0x42));

    const files = dataSource.getRepository(FileEntity);
    const source = await files.save(files.create({
      name: "copy-regression.bin",
      ...copyStorage.placementForPath(sourcePath),
      size: 100,
      mimeType: "application/octet-stream",
      isFolder: false,
      userId: user.id,
    }));

    return { user, source, sourcePath, files };
  }




  describe("Canonical folder depth", () => {
    async function depthChain(owner: UserEntity, depth: number) {
      const folders: Array<{id:number}> = await dataSource.query(`
        WITH ids AS MATERIALIZED (
          SELECT level, nextval(pg_get_serial_sequence('folders','id'))::int id
          FROM generate_series(1,$2::int) level
        ), inserted AS (
          INSERT INTO folders(id,name,"userId","parentId")
          SELECT i.id,'level-'||i.level,$1,p.id FROM ids i LEFT JOIN ids p ON p.level=i.level-1
          RETURNING id,name,"parentId"
        ), mirrors AS (
          INSERT INTO files(name,"userId","parentId","isFolder","folderId",version)
          SELECT name,$1,"parentId",true,id,1 FROM inserted RETURNING id
        ) SELECT i.id FROM ids i ORDER BY i.level`, [owner.id,depth]);
      return folders.map(f=>f.id);
    }

    it("permits depth 256 but rejects 257 without writing folder or mirror", async () => {
      const owner=await createUser();
      const chain=await depthChain(owner,255);
      const last=await copyService.createFolder(owner.id,"last",chain.at(-1));
      await expect(copyService.createFolder(owner.id,"too deep",last.folderId!)).rejects.toMatchObject({status:400});
      expect(await dataSource.getRepository(FolderEntity).countBy({userId:owner.id})).toBe(256);
      expect(await dataSource.getRepository(FileEntity).countBy({userId:owner.id,isFolder:true})).toBe(256);
    });

    it("bounds subtree including deleted descendants and rejects foreign destination", async () => {
      const owner=await createUser();
      const foreign=await createUser();
      const chain=await depthChain(owner,255);
      const root=await copyService.createFolder(owner.id,"subtree");
      const leaf=await copyService.createFolder(owner.id,"leaf",root.folderId!);
      await copyService.removeFolder(owner.id,leaf.folderId!);
      await expect(copyService.updateFolder(owner.id,root.folderId!,{parentId:chain.at(-1)})).rejects.toMatchObject({status:400});
      expect(await dataSource.getRepository(FolderEntity).findOneBy({id:root.folderId!})).toMatchObject({parentId:null});
      const foreignRoot=await copyService.createFolder(foreign.id,"foreign");
      await expect(copyService.updateFolder(owner.id,root.folderId!,{parentId:foreignRoot.folderId!})).rejects.toMatchObject({status:403});
      await copyService.updateFolder(owner.id,root.folderId!,{parentId:chain.at(-2)});
      await copyService.restoreFolder(owner.id,leaf.folderId!);
      expect(await dataSource.getRepository(FolderEntity).findOneBy({id:leaf.folderId!})).toMatchObject({parentId:root.folderId,isDeleted:false});
    });
    it("restores a legacy deep subtree to the closest representable parent", async () => {
      const owner=await createUser();
      const chain=await depthChain(owner,255);
      const root=await copyService.createFolder(owner.id,"subtree");
      const leaf=await copyService.createFolder(owner.id,"leaf",root.folderId!);
      await copyService.removeFolder(owner.id,root.folderId!);
      // Reproduce previously allowed over-deep persisted placement.
      await dataSource.query('UPDATE folders SET "parentId"=$1 WHERE id=$2',[chain.at(-1),root.folderId]);
      await dataSource.query('UPDATE files SET "parentId"=$1 WHERE "folderId"=$2',[chain.at(-1),root.folderId]);
      expect(await copyService.restoreFolder(owner.id,root.folderId!)).toMatchObject({parentId:chain.at(-2)});
      expect(await dataSource.getRepository(FolderEntity).findOneBy({id:leaf.folderId!})).toMatchObject({parentId:root.folderId,isDeleted:false});
    });
  });

  describe("Trash generation and restore safety", () => {
    async function trashFixture() {
      const fixture = await createCopyRegressionSource();
      await dataSource.getRepository(UserEntity).update(fixture.user.id, { storageUsed: 100 });
      const top = await copyService.createFolder(fixture.user.id, "A");
      const child = await copyService.createFolder(fixture.user.id, "B", top.folderId!);
      await copyService.moveFile(fixture.user.id, fixture.source.id, child.folderId!);
      return { ...fixture, top, child };
    }

    it("restores a file out of a hidden grandparent and preserves bytes on empty", async () => {
      const { user, source, sourcePath, top, files } = await trashFixture();
      await copyService.removeFile(user.id, source.id);
      await copyService.removeFolder(user.id, top.folderId!);
      const oldTrash = await copyService.getTrash(user.id);
      expect(oldTrash.files.find(file => file.id === source.id)).toMatchObject({ originalParentPath: ["A", "B"] });
      const restored = await copyService.restoreFile(user.id, source.id);
      expect(restored).toMatchObject({ name: source.name, parentId: null, parentPath: [] });
      expect(await copyService.withVisibleContentFile(user.id, source.id, async file => fs.readFileSync(file.storagePath))).toEqual(Buffer.alloc(100, 0x42));
      const snapshot = (await copyService.getTrash(user.id)).snapshotToken;
      await copyService.emptyTrash(user.id, snapshot);
      expect(await files.findOneBy({ id: source.id })).toMatchObject({ parentId: null, isDeleted: false });
      expect(fs.readFileSync(sourcePath)).toEqual(Buffer.alloc(100, 0x42));
    });

    it("restores nested folder contents outside the deleted tree", async () => {
      const { user, source, sourcePath, top, child, files } = await trashFixture();
      const nested = await copyService.createFolder(user.id, "C", child.folderId!);
      await copyService.moveFile(user.id, source.id, nested.folderId!);
      await copyService.removeFolder(user.id, nested.folderId!);
      await copyService.removeFolder(user.id, top.folderId!);
      const result = await copyService.restoreFolder(user.id, nested.folderId!);
      expect(result).toMatchObject({ name: "C", parentId: null, parentPath: [] });
      await copyService.withVisibleContentFile(user.id, source.id, async file => fs.readFileSync(file.storagePath));
      await copyService.emptyTrash(user.id, (await copyService.getTrash(user.id)).snapshotToken);
      expect(await files.findOneBy({ id: source.id })).toMatchObject({ parentId: nested.folderId, isDeleted: false });
      expect(fs.readFileSync(sourcePath)).toEqual(Buffer.alloc(100, 0x42));
    });

    it("rejects stale permanent folder delete after restore and after a second deletion", async () => {
      const { user, source, sourcePath, top, files } = await trashFixture();
      await copyService.removeFolder(user.id, top.folderId!);
      const original = (await copyService.getTrash(user.id)).folders.find(folder => folder.id === top.folderId)!;
      await copyService.restoreFolder(user.id, top.folderId!);
      await expect(copyService.deleteFolderPermanently(user.id, top.folderId!, original.trashGeneration)).rejects.toMatchObject({ status: 409 });
      expect(fs.readFileSync(sourcePath)).toEqual(Buffer.alloc(100, 0x42));
      await copyService.removeFolder(user.id, top.folderId!);
      const newer = (await copyService.getTrash(user.id)).folders.find(folder => folder.id === top.folderId)!;
      expect(newer.trashGeneration).not.toBe(original.trashGeneration);
      await expect(copyService.deleteFolderPermanently(user.id, top.folderId!, original.trashGeneration)).rejects.toMatchObject({ status: 409 });
      expect(await files.findOneBy({ id: source.id })).not.toBeNull();
      expect(fs.readFileSync(sourcePath)).toEqual(Buffer.alloc(100, 0x42));
    });

    it("rejects stale empty-trash after another deletion without partial removal", async () => {
      const { user, source, sourcePath, top, files } = await trashFixture();
      await copyService.removeFile(user.id, source.id);
      const snapshot = (await copyService.getTrash(user.id)).snapshotToken;
      await copyService.removeFolder(user.id, top.folderId!);
      await expect(copyService.emptyTrash(user.id, snapshot)).rejects.toMatchObject({ status: 409 });
      expect(await files.findOneBy({ id: source.id })).not.toBeNull();
      expect(fs.readFileSync(sourcePath)).toEqual(Buffer.alloc(100, 0x42));
    });

    it("rejects new folder creation and ordinary movement into a hidden grandparent", async () => {
      const { user, source, top, child } = await trashFixture();
      await copyService.moveFile(user.id, source.id);
      await copyService.removeFolder(user.id, top.folderId!);
      await expect(copyService.createFolder(user.id, "hidden", child.folderId!)).rejects.toMatchObject({ status: 404 });
      await expect(copyService.createFile(user.id, "hidden.txt", 1, "text/plain", child.folderId!)).rejects.toMatchObject({ status: 404 });
      await expect(copyService.moveFile(user.id, source.id, child.folderId!)).rejects.toMatchObject({ status: 404 });
      const other = await copyService.createFolder(user.id, "other");
      await expect(copyService.updateFolder(user.id, other.folderId!, {parentId: child.folderId})).rejects.toMatchObject({status:404});
    });

    it("restores to nearest visible ancestor and resolves a name collision", async () => {
      const { user, top, child, source, sourcePath } = await trashFixture();
      const outer = await copyService.createFolder(user.id, "outer");
      await copyService.updateFolder(user.id, top.folderId!, { parentId: outer.folderId });
      await copyService.createFolder(user.id, source.name, outer.folderId!);
      await copyService.removeFile(user.id, source.id);
      await copyService.removeFolder(user.id, top.folderId!);
      const oldTrash = await copyService.getTrash(user.id);
      expect(oldTrash.files.find(file => file.id === source.id)).toMatchObject({
        originalParentPath: ["outer", "A", "B"],
      });
      expect(oldTrash.folders.find(folder => folder.id === top.folderId)).toMatchObject({
        originalParentPath: ["outer"],
        size: "100",
      });
      expect(await copyService.restoreFile(user.id, source.id)).toMatchObject({
        name: "copy-regression (1).bin", parentId: outer.folderId, parentPath: ["outer"],
      });
      await copyService.emptyTrash(user.id, (await copyService.getTrash(user.id)).snapshotToken);
      expect(fs.readFileSync(sourcePath)).toEqual(Buffer.alloc(100, 0x42));
      expect(await dataSource.getRepository(FolderEntity).findOneBy({ id: child.folderId! })).toBeNull();
    });

    it("preserves immediate live parent and root, captures a stable token on duplicate deletion", async () => {
      const { user, source, sourcePath, child } = await trashFixture();
      await copyService.removeFile(user.id, source.id);
      const first = (await copyService.getTrash(user.id)).files[0];
      await copyService.removeFile(user.id, source.id);
      const repeated = (await copyService.getTrash(user.id)).files[0];
      expect(repeated.trashGeneration).toBe(first.trashGeneration);
      expect(await copyService.restoreFile(user.id, source.id)).toMatchObject({ parentId: child.folderId, parentPath: ["A", "B"] });
      await copyService.moveFile(user.id, source.id);
      await copyService.removeFile(user.id, source.id);
      expect((await copyService.getTrash(user.id)).files[0]).toMatchObject({ originalParentPath: [] });
      expect(await copyService.restoreFile(user.id, source.id)).toMatchObject({ parentId: null, parentPath: [] });
      expect(fs.readFileSync(sourcePath)).toEqual(Buffer.alloc(100, 0x42));
    });

    it("rejects single-file stale/foreign/missing token including restored-then-redeleted generation", async () => {
      const { user, source, sourcePath } = await trashFixture();
      const foreign = await createUser();
      await copyService.removeFile(user.id, source.id);
      const generation = (await copyService.getTrash(user.id)).files[0].trashGeneration;
      await expect(copyService.deleteFilePermanently(foreign.id, source.id, generation)).rejects.toMatchObject({ status: 404 });
      await expect(copyService.deleteFilePermanently(user.id, source.id)).rejects.toMatchObject({ status: 409 });
      await copyService.restoreFile(user.id, source.id);
      await expect(copyService.deleteFilePermanently(user.id, source.id, generation)).rejects.toMatchObject({ status: 409 });
      await copyService.removeFile(user.id, source.id);
      const newer = (await copyService.getTrash(user.id)).files[0].trashGeneration;
      expect(newer).not.toBe(generation);
      await expect(copyService.deleteFilePermanently(user.id, source.id, generation)).rejects.toMatchObject({ status: 409 });
      expect(fs.readFileSync(sourcePath)).toEqual(Buffer.alloc(100,0x42));
      await copyService.deleteFilePermanently(user.id, source.id, newer);
      expect(fs.existsSync(sourcePath)).toBe(false);
    });

    it("serializes concurrent restoration and empty so successful restore cannot lose payload", async () => {
      const { user, source, sourcePath, top, files } = await trashFixture();
      await copyService.removeFile(user.id, source.id);
      await copyService.removeFolder(user.id, top.folderId!);
      const prior = (await copyService.getTrash(user.id)).snapshotToken;
      const [restored, emptied] = await Promise.allSettled([
        copyService.restoreFile(user.id, source.id),
        copyService.emptyTrash(user.id, prior),
      ]);
      const restoredSuccessfully = restored.status === "fulfilled";
      expect(emptied.status).toBe(restoredSuccessfully ? "rejected" : "fulfilled");
      const record = await files.findOneBy({ id: source.id });
      expect(record !== null).toBe(restoredSuccessfully);
      expect(record?.parentId ?? null).toBeNull();
      expect(record?.isDeleted ?? false).toBe(false);
      expect(fs.existsSync(sourcePath)).toBe(restoredSuccessfully);
      if (restoredSuccessfully) {
        await copyService.emptyTrash(user.id, (await copyService.getTrash(user.id)).snapshotToken);
      }
      expect(fs.existsSync(sourcePath)).toBe(restoredSuccessfully);
      expect(restoredSuccessfully ? fs.readFileSync(sourcePath) : null).toEqual(
        restoredSuccessfully ? Buffer.alloc(100, 0x42) : null,
      );
    });
  });
  it("записывает только реальные перемещения файла и папки, без повторов и переименования", async () => {
    const {user,source}=await createCopyRegressionSource();
    const destination=await copyService.createFolder(user.id,"destination");
    const child=await copyService.createFolder(user.id,"child");
    await copyService.updateFile(user.id,source.id,{name:"renamed.bin"});
    await copyService.moveFile(user.id,source.id,destination.folderId!);
    await copyService.moveFile(user.id,source.id,destination.folderId!);
    await copyService.moveFile(user.id,child.id,destination.folderId!);
    await copyService.moveFile(user.id,child.id,destination.folderId!);
    expect(await dataSource.query("SELECT file_id,kind FROM file_activity WHERE user_id=$1 ORDER BY id",[user.id])).toEqual([
      {file_id:source.id,kind:"move"},{file_id:child.id,kind:"move"},
    ]);
  });

  it("B01: quota exhausted before physical copy", async () => {
    const { user, source, sourcePath, files } =
      await createCopyRegressionSource();

    await dataSource.getRepository(UserEntity).update(user.id, {
      storageQuota: 100,
      storageUsed: 100,
    });

    const physicalCopy = jest.spyOn(copyStorage, "copyOpenedFileSecure");

    try {
      await expect(copyService.copyFile(user.id, source.id)).rejects.toThrow(
        "Storage quota exceeded",
      );

      // The physical copy must never begin without quota.
      expect(physicalCopy).not.toHaveBeenCalled();

      expect(await files.countBy({ userId: user.id })).toBe(1);

      expect(fs.readdirSync(path.dirname(sourcePath))).toEqual([
        path.basename(sourcePath),
      ]);

      const owner = await dataSource
        .getRepository(UserEntity)
        .findOneByOrFail({ id: user.id });

      expect(Number(owner.storageUsed)).toBe(100);
    } finally {
      physicalCopy.mockRestore();
    }
  });

  // SECURE_COPY_CANCEL_POSTGRES_V1
  it("cancels after physical copying without changing PostgreSQL quota", async () => {
    const { user, source, sourcePath, files } =
      await createCopyRegressionSource();

    const cancellation = new AbortController();
    const actualCopy =
      copyStorage.copyOpenedFileSecure.bind(copyStorage);
    let physicalCopyFinished = false;

    const spy = jest.spyOn(
      copyStorage,
      "copyOpenedFileSecure",
    ).mockImplementation(async (...args) => {
      const lease = await actualCopy(...args);
      physicalCopyFinished = true;
      cancellation.abort();
      return lease;
    });

    try {
      await expect(
        copyService.copyFile(
          user.id, source.id, undefined, cancellation.signal,
        ),
      ).rejects.toThrow("File copy cancelled");
    } finally {
      spy.mockRestore();
    }

    expect(physicalCopyFinished).toBe(true);
    expect(await files.countBy({ userId: user.id })).toBe(1);

    const owner = await dataSource
      .getRepository(UserEntity)
      .findOneByOrFail({ id: user.id });

    expect(Number(owner.storageUsed)).toBe(0);
    expect(fs.readdirSync(path.dirname(sourcePath)))
      .toEqual([path.basename(sourcePath)]);
    expect(fs.readFileSync(sourcePath))
      .toEqual(Buffer.alloc(100, 0x42));
  });

  it("rolls back real PostgreSQL metadata on cancellation before COMMIT", async () => {
    const { user, source, sourcePath, files } =
      await createCopyRegressionSource();

    const cancellation = new AbortController();
    const actualCopy =
      copyStorage.copyOpenedFileSecure.bind(copyStorage);
    const actualFactory =
      dataSource.createQueryRunner.bind(dataSource);

    let physicalCopyFinished = false;
    let interceptedSave = false;
    let completedSave = false;

    const copySpy = jest.spyOn(
      copyStorage,
      "copyOpenedFileSecure",
    ).mockImplementation(async (...args) => {
      const lease = await actualCopy(...args);
      physicalCopyFinished = true;
      return lease;
    });

    const factorySpy = jest.spyOn(
      dataSource,
      "createQueryRunner",
    ).mockImplementation((...args) => {
      const runner = actualFactory(...args);

      if (physicalCopyFinished && !interceptedSave) {
        interceptedSave = true;

        const originalSave = runner.manager.save.bind(
          runner.manager,
        ) as (...values: unknown[]) => Promise<unknown>;

        runner.manager.save = (
          async (...values: unknown[]) => {
            const saved = await originalSave(...values);
            completedSave = true;
            cancellation.abort();
            return saved;
          }
        ) as typeof runner.manager.save;
      }

      return runner;
    });

    try {
      await expect(
        copyService.copyFile(
          user.id, source.id, undefined, cancellation.signal,
        ),
      ).rejects.toThrow("File copy cancelled");
    } finally {
      factorySpy.mockRestore();
      copySpy.mockRestore();
    }

    expect(physicalCopyFinished).toBe(true);
    expect(interceptedSave).toBe(true);
    expect(completedSave).toBe(true);

    expect(await files.countBy({ userId: user.id })).toBe(1);

    const owner = await dataSource
      .getRepository(UserEntity)
      .findOneByOrFail({ id: user.id });

    expect(Number(owner.storageUsed)).toBe(0);
    expect(fs.readdirSync(path.dirname(sourcePath)))
      .toEqual([path.basename(sourcePath)]);
    expect(fs.readFileSync(sourcePath))
      .toEqual(Buffer.alloc(100, 0x42));

    expect(await dataSource.query("SELECT 1 AS healthy"))
      .toEqual([{ healthy: 1 }]);
  });

  it("preserves a real committed copy when cancellation arrives after COMMIT", async () => {
    const { user, source, sourcePath, files } =
      await createCopyRegressionSource();

    const cancellation = new AbortController();
    const actualCopy =
      copyStorage.copyOpenedFileSecure.bind(copyStorage);
    const actualFactory =
      dataSource.createQueryRunner.bind(dataSource);

    let physicalCopyFinished = false;
    let committed = false;
    let interceptedCommit = false;

    const copySpy = jest.spyOn(
      copyStorage,
      "copyOpenedFileSecure",
    ).mockImplementation(async (...args) => {
      const lease = await actualCopy(...args);
      physicalCopyFinished = true;
      return lease;
    });

    const factorySpy = jest.spyOn(
      dataSource,
      "createQueryRunner",
    ).mockImplementation((...args) => {
      const runner = actualFactory(...args);

      if (physicalCopyFinished && !interceptedCommit) {
        interceptedCommit = true;
        const realCommit = runner.commitTransaction.bind(runner);

        runner.commitTransaction = async () => {
          await realCommit();
          committed = true;
          cancellation.abort();
        };
      }

      return runner;
    });

    let copied: FileEntity;

    try {
      copied = await copyService.copyFile(
        user.id, source.id, undefined, cancellation.signal,
      );
    } finally {
      factorySpy.mockRestore();
      copySpy.mockRestore();
    }

    expect(committed).toBe(true);
    expect(cancellation.signal.aborted).toBe(true);

    expect(await files.countBy({ userId: user.id })).toBe(2);

    const owner = await dataSource
      .getRepository(UserEntity)
      .findOneByOrFail({ id: user.id });

    expect(Number(owner.storageUsed)).toBe(100);

    expect(fs.readFileSync(copied.storagePath))
      .toEqual(Buffer.alloc(100, 0x42));
    expect(fs.readFileSync(sourcePath))
      .toEqual(Buffer.alloc(100, 0x42));
  });

  // SECURE_COPY_AMBIGUOUS_COMMIT_PG_V1
  it.each(["before", "after"] as const)(
    "secure-copy handles %s COMMIT acknowledgement failure",
    async (phase) => {
      const { user, source, sourcePath, files } =
        await createCopyRegressionSource();

      const realCopy = copyStorage.copyOpenedFileSecure.bind(copyStorage);
      const realFactory = dataSource.createQueryRunner.bind(dataSource);

      let physicalCopyCompleted = false;
      const targetedRunners: ReturnType<
        DataSource["createQueryRunner"]
      >[] = [];

      const copySpy = jest.spyOn(
        copyStorage,
        "copyOpenedFileSecure",
      ).mockImplementation(async (fd, size, destination) => {
        const lease = await realCopy(fd, size, destination);
        physicalCopyCompleted = true;
        return lease;
      });

      const factorySpy = jest.spyOn(
        dataSource,
        "createQueryRunner",
      ).mockImplementation((...args) => {
        const runner = realFactory(...args);

        if (physicalCopyCompleted && targetedRunners.length === 0) {
          targetedRunners.push(runner);
          const actualCommit = runner.commitTransaction.bind(runner);

          runner.commitTransaction = async () => {
            if (phase === "after") {
              await actualCommit();
            }
            throw new Error(`simulated-${phase}-commit-fault`);
          };
        }

        return runner;
      });

      try {
        await expect(
          copyService.copyFile(user.id, source.id),
        ).rejects.toThrow(`simulated-${phase}-commit-fault`);
      } finally {
        factorySpy.mockRestore();
        copySpy.mockRestore();
      }

      expect(physicalCopyCompleted).toBe(true);
      expect(targetedRunners).toHaveLength(1);
      expect(targetedRunners[0].isTransactionActive).toBe(false);

      const expectedCopies = phase === "after" ? 1 : 0;

      expect(await files.countBy({ userId: user.id }))
        .toBe(1 + expectedCopies);

      const actualOwner = await dataSource
        .getRepository(UserEntity)
        .findOneByOrFail({ id: user.id });

      expect(Number(actualOwner.storageUsed))
        .toBe(expectedCopies * 100);
      const operations = await dataSource.query(
        `SELECT state FROM file_copy_operations
         WHERE "userId" = $1`,
        [user.id],
      );

      expect(operations).toHaveLength(1);
      expect(operations[0].state).toBe(
        phase === "after" ? "committed" : "released",
      );


      expect(fs.readdirSync(path.dirname(sourcePath)))
        .toHaveLength(1 + expectedCopies);

      expect(fs.readFileSync(sourcePath))
        .toEqual(Buffer.alloc(100, 0x42));

      // Verify that the pool still works after an interrupted COMMIT.
      expect(await dataSource.query("SELECT 1 AS healthy"))
        .toEqual([{ healthy: 1 }]);
    },
    15000,
  );

  it("secure-copy rejects a source inside a deleted folder", async () => {
    const { user, source, sourcePath, files } =
      await createCopyRegressionSource();

    const folder = await copyService.createFolder(
      user.id,
      "hidden-copy-parent",
    );
    const folderId = folder.folderId!;
    await files.update(source.id, { parentId: folderId });
    await copyService.removeFolder(user.id, folderId);

    const originalCount = await files.countBy({ userId: user.id });

    await expect(
      copyService.copyFile(user.id, source.id),
    ).rejects.toThrow();

    expect(await files.countBy({ userId: user.id }))
      .toBe(originalCount);
    expect(fs.readFileSync(sourcePath))
      .toEqual(Buffer.alloc(100, 0x42));
    expect(fs.readdirSync(path.dirname(sourcePath)))
      .toEqual([path.basename(sourcePath)]);
  });

  it.each(["source", "destination"] as const)(
    "secure-copy refuses %s deletion during physical I/O",
    async (victim) => {
      const { user, source, sourcePath, files } =
        await createCopyRegressionSource();

      const destination = await copyService.createFolder(
        user.id,
        `copy-race-${victim}`,
      );
      const targetId = destination.folderId!;
      const initialCount = await files.countBy({ userId: user.id });

      let signalStarted!: () => void;
      let resumeCopy!: () => void;

      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const pause = new Promise<void>((resolve) => {
        resumeCopy = resolve;
      });

      const nativeCopy =
        copyStorage.copyOpenedFileSecure.bind(copyStorage);

      const spy = jest.spyOn(
        copyStorage,
        "copyOpenedFileSecure",
      ).mockImplementation(async (...args) => {
        signalStarted();
        await pause;
        return nativeCopy(...args);
      });

      // Attach rejection handling immediately to avoid an unhandled
      // promise rejection while PostgreSQL changes the source/destination.
      const outcome = copyService.copyFile(
        user.id,
        source.id,
        targetId,
      ).then(
        () => null,
        (error: unknown) => error,
      );

      try {
        await started;

        if (victim === "source") {
          await copyService.removeFile(user.id, source.id);
        } else {
          await copyService.removeFolder(user.id, targetId);
        }
      } finally {
        resumeCopy();
        spy.mockRestore();
      }

      const error = await outcome;
      expect(error).toBeInstanceOf(Error);

      // The partially written destination must not survive rollback.
      expect(await files.countBy({ userId: user.id }))
        .toBe(initialCount);
      expect(fs.readdirSync(path.dirname(sourcePath)))
        .toEqual([path.basename(sourcePath)]);
      expect(fs.readFileSync(sourcePath))
        .toEqual(Buffer.alloc(100, 0x42));

      const actual = await dataSource
        .getRepository(UserEntity)
        .findOneByOrFail({ id: user.id });

      expect(Number(actual.storageUsed)).toBe(0);
    },
    15000,
  );

  it("конкурирующие копии атомарно резервируют квоту", async () => {
    const user = await dataSource.getRepository(UserEntity).save({
      email: `${randomUUID()}@example.test`,
      password: "hash",
      name: "Copy race",
      storageQuota: 150,
      storageUsed: 0,
    });
    const sourcePath = copyStorage.generatePath(user.id, "source.bin");
    fs.writeFileSync(sourcePath, Buffer.alloc(100, 7));
    const files = dataSource.getRepository(FileEntity);
    const source = await files.save(
      files.create({
        name: "source.bin",
        ...copyStorage.placementForPath(sourcePath),
        size: 100,
        mimeType: "application/octet-stream",
        isFolder: false,
        userId: user.id,
      }),
    );

    const results = await Promise.allSettled([
      copyService.copyFile(user.id, source.id),
      copyService.copyFile(user.id, source.id),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(
      Number(
        (await dataSource.getRepository(UserEntity).findOneByOrFail({ id: user.id }))
          .storageUsed,
      ),
    ).toBe(100);
    expect(await files.countBy({ userId: user.id })).toBe(2);
    expect(fs.readdirSync(path.dirname(sourcePath))).toHaveLength(2);
    const placement = { storageLocationId: source.storageLocationId, relativeObjectKey: source.relativeObjectKey, storagePath: source.storagePath };
    const destination = await copyService.createFolder(user.id, "destination");
    await copyService.updateFile(user.id, source.id, { name: "renamed.BIN" });
    await copyService.moveFile(user.id, source.id, destination.folderId!);
    await copyService.removeFile(user.id, source.id);
    await copyService.restoreFile(user.id, source.id);
    expect(await files.findOneByOrFail({ id: source.id })).toMatchObject({ ...placement, name: "renamed.BIN", parentId: destination.folderId, isDeleted: false });
    const copy = (results.find(result => result.status === "fulfilled") as PromiseFulfilledResult<FileEntity>).value;
    expect(copy.storageLocationId).toBe(LEGACY_STORAGE_LOCATION.id);
    expect(copy.relativeObjectKey).toBe(path.relative(copyRoot,copy.storagePath));
    await copyService.removeFile(user.id, copy.id);
    await copyService.deleteFilePermanently(user.id,copy.id,(await copyService.getTrash(user.id)).files.find(file=>file.id===copy.id)!.trashGeneration);
    expect(fs.existsSync(copy.storagePath)).toBe(false);
    expect(fs.readFileSync(sourcePath)).toEqual(Buffer.alloc(100,7));

  });
});
