import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DataSource } from "typeorm";
import appDataSource from "../data-source";
import { AdminUserDeletionService } from "./admin-user-deletion.service";
import { FileVersionCleanupService } from "../files/file-version-cleanup.service";
import { StorageService } from "../storage/storage.service";
import { LEGACY_STORAGE_ID } from "../storage/storage-placement";
import { ConfigService } from "@nestjs/config";
import { acquireVersionProof } from "../files/file-version-proof";
import { enqueueHistoricalDeletion } from "../files/file-version-store";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = url ? describe : describe.skip;
postgres("Удаление аккаунта с физическим журналом версий", () => {
  let admin: DataSource, db: DataSource, schema: string, root: string;
  let previousRoot: string | undefined, previousSsd: string | undefined;
  const digest = (data: string) =>
    createHash("sha256").update(data).digest("hex");
  const actor = { userId: 2, sessionVersion: "1" };
  beforeEach(async () => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "hc-user-version-cleanup-")),
    );
    fs.mkdirSync(path.join(root, ".tmp"));
    previousRoot = process.env.STORAGE_PATH;
    previousSsd = process.env.UPLOAD_SSD_PATH;
    process.env.STORAGE_PATH = root;
    process.env.UPLOAD_SSD_PATH = root + "-ssd";
    schema = "hc_account_version_" + randomUUID().replace(/-/g, "");
    admin = await new DataSource({ type: "postgres", url }).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({
      type: "postgres",
      url,
      schema,
      entities: appDataSource.options.entities,
      migrations: appDataSource.options.migrations,
      extra: { options: `-c search_path=${schema}` },
    }).initialize();
    await db.runMigrations();
    await db.query(`INSERT INTO users(id,email,password,role,"storageQuota","storageUsed")
      VALUES(1,'owner@example.test','hash','USER',1000,11),(2,'admin@example.test','hash','ADMIN',1000,0),(3,'foreign@example.test','hash','USER',1000,5)`);
    for (const id of [1, 3]) fs.mkdirSync(path.join(root, String(id)));
  }, 30000);
  afterEach(async () => {
    await db?.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.destroy();
    }
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.STORAGE_PATH;
    else process.env.STORAGE_PATH = previousRoot;
    if (previousSsd === undefined) delete process.env.UPLOAD_SSD_PATH;
    else process.env.UPLOAD_SSD_PATH = previousSsd;
  });
  async function current(id: number, key: string, content: string) {
    fs.writeFileSync(path.join(root, key), content, { mode: 0o644 });
    await db.query(
      `INSERT INTO files(id,name,"userId","storagePath","storageLocationId","relativeObjectKey",size,"contentGeneration","contentSha256","contentSize")
      VALUES($1,$2::text,1,$3,$4,$2::text,$5,$6,$7,$5)`,
      [
        id,
        key,
        path.join(root, key),
        LEGACY_STORAGE_ID,
        Buffer.byteLength(content),
        randomUUID(),
        digest(content),
      ],
    );
  }
  async function queue(
    userId: number,
    key: string,
    content: string,
    quotaHeld: boolean,
  ) {
    fs.writeFileSync(path.join(root, key), content, { mode: 0o644 });
    const id = randomUUID();
    await db.query(
      `INSERT INTO file_version_cleanup(id,"userId","storageLocationId","relativeObjectKey","storagePath",size,"quotaHeld","contentSha256")
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        id,
        userId,
        LEGACY_STORAGE_ID,
        key,
        path.join(root, key),
        Buffer.byteLength(content),
        quotaHeld,
        digest(content),
      ],
    );
    return id;
  }
  it("reports pending through retry, clears only completed legacy payload, never consumes another owner queue", async () => {
    await current(1, "1/current", "abc");
    await current(2, "1/legacy", "xy");
    const historical = "1/historic";
    fs.writeFileSync(path.join(root, historical), "older", { mode: 0o644 });
    await db.query(
      `INSERT INTO file_versions(id,"fileId","storageLocationId","relativeObjectKey","storagePath",size,"contentGeneration","contentSha256","contentSize")
      VALUES($1,1,$2,$3,$4,5,$5,$6,5)`,
      [
        randomUUID(),
        LEGACY_STORAGE_ID,
        historical,
        path.join(root, historical),
        randomUUID(),
        digest("older"),
      ],
    );
    const foreignId = await queue(3, "3/foreign", "other", true);
    const preexisting = await queue(1, "1/previous", "z", true);
    const storage = {
      resolveFilePath: (row: { storagePath: string }) => row.storagePath,
      deleteFile: jest.fn(async (value: string) => {
        fs.unlinkSync(value);
      }),
      openReadOnlyFileSecure: (value: string) =>
        fs.openSync(value, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW),
      removeVersionOwned: async (row: { storagePath: string }, fd: number) => {
        expect(fs.fstatSync(fd).ino).toBe(fs.statSync(row.storagePath).ino);
        fs.unlinkSync(row.storagePath);
      },
      confirmCopyDestinationAbsent: (value: string) => {
        if (fs.existsSync(value)) throw new Error("exists");
      },
    } as unknown as StorageService;
    const service = new AdminUserDeletionService(db, storage, true);
    const worker = new FileVersionCleanupService(db, storage);
    expect(await service.delete(actor, "1")).toEqual({
      deleted: true,
      cleanupPending: true,
    });
    expect(await db.query("SELECT id FROM users WHERE id=1")).toEqual([]);
    expect(
      await db.query(
        `SELECT payload FROM user_deletion_operations WHERE "userId"=1`,
      ),
    ).toEqual([{ payload: { files: [], uploads: [] } }]);
    expect(storage.deleteFile).toHaveBeenCalledTimes(1);
    expect(storage.deleteFile).toHaveBeenCalledWith(
      path.join(root, "1/legacy"),
    );
    expect(await service.delete(actor, "1")).toEqual({
      deleted: true,
      cleanupPending: true,
    });
    expect(storage.deleteFile).toHaveBeenCalledTimes(1);
    const queued = await db.query(
      `SELECT id,"quotaHeld" FROM file_version_cleanup WHERE "userId"=1`,
    );
    expect(queued).toHaveLength(3);
    expect(
      queued.every((r: { quotaHeld: boolean }) => r.quotaHeld === false),
    ).toBe(true);
    expect(queued.some((r: { id: string }) => r.id === preexisting)).toBe(true);
    for (const row of queued) expect(await worker.cleanup(row.id)).toBe(true);
    expect(await service.delete(actor, "1")).toEqual({
      deleted: true,
      cleanupPending: false,
    });
    expect(
      await db.query(
        `SELECT "userId" FROM user_deletion_operations WHERE "userId"=1`,
      ),
    ).toEqual([]);
    expect(
      await db.query(
        `SELECT id,"userId","quotaHeld" FROM file_version_cleanup`,
      ),
    ).toEqual([{ id: foreignId, userId: 3, quotaHeld: true }]);
    expect(fs.readFileSync(path.join(root, "3/foreign"), "utf8")).toBe("other");
    expect(
      await db.query(`SELECT "storageUsed" FROM users WHERE id=3`),
    ).toEqual([{ storageUsed: "5" }]);
    service.onModuleDestroy();
  });
  const linux = process.platform === "linux" ? describe : describe.skip;
  linux("Native Linux proof", () => {
    it("admits old 0644 history and physically removes it once with exact quota", async () => {
      await current(1, "1/current", "abc");
      const key = "1/legacy0644",
        filePath = path.join(root, key);
      fs.writeFileSync(filePath, "older");
      fs.chmodSync(filePath, 0o644);
      // Migrations use a synthetic SSD path to build their schema. This
      // physical proof exercises the existing legacy root, so do not feed a
      // partial SSD mount configuration into the real runtime.
      delete process.env.UPLOAD_SSD_PATH;
      const storage = new StorageService(
        new ConfigService({ STORAGE_PATH: root, NODE_ENV: "test" }),
      );
      try {
        const proof = await acquireVersionProof(
          storage,
          {
            storageLocationId: LEGACY_STORAGE_ID,
            relativeObjectKey: key,
            storagePath: filePath,
            size: "5",
          },
          digest("older"),
        );
        const versionId = randomUUID();
        try {
          proof.assertCurrent();
          await db.query(
            `INSERT INTO file_versions(id,"fileId","storageLocationId","relativeObjectKey","storagePath",size,"contentGeneration","contentSha256","contentSize")
            VALUES($1,1,$2,$3,$4,5,$5,$6,5)`,
            [
              versionId,
              LEGACY_STORAGE_ID,
              key,
              filePath,
              randomUUID(),
              proof.sha256,
            ],
          );
        } finally {
          proof.close();
        }
        await db.query(`UPDATE users SET "storageUsed"=8 WHERE id=1`);
        const [file] = await db.query(
          `SELECT "contentGeneration" FROM files WHERE id=1`,
        );
        const result = await db.transaction((manager) =>
          enqueueHistoricalDeletion(manager, {
            requestId: randomUUID(),
            userId: 1,
            fileId: 1,
            expectedGeneration: file.contentGeneration,
            versionId,
          }),
        );
        expect(
          await db.query(`SELECT "storageUsed" FROM users WHERE id=1`),
        ).toEqual([{ storageUsed: "8" }]);
        const worker = new FileVersionCleanupService(db, storage);
        expect(await worker.cleanup(result.cleanupId!)).toBe(true);
        expect(await worker.cleanup(result.cleanupId!)).toBe(true);
        expect(fs.existsSync(filePath)).toBe(false);
        expect(fs.readFileSync(path.join(root, "1/current"), "utf8")).toBe(
          "abc",
        );
        expect(
          await db.query(`SELECT "storageUsed" FROM users WHERE id=1`),
        ).toEqual([{ storageUsed: "3" }]);
        expect(await db.query("SELECT id FROM file_version_cleanup")).toEqual(
          [],
        );
      } finally {
        await storage.onModuleDestroy();
      }
    });
  });
});
