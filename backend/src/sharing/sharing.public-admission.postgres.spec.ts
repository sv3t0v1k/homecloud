import { CreateFileActivity1792833600000 } from "../migrations/1792833600000-CreateFileActivity";
import { ForbiddenException, HttpException, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { setTimeout as delay } from "node:timers/promises";
import { DataSource, DeepPartial, EntityManager, QueryRunner } from "typeorm";
import { FileEntity } from "../entities/file.entity";
import { FolderEntity } from "../entities/folder.entity";
import { RefreshTokenEntity } from "../entities/refresh-token.entity";
import { ShareLinkEntity } from "../entities/share-link.entity";
import { StorageLocationEntity } from "../entities/storage-location.entity";
import { UserEntity } from "../entities/user.entity";
import { StorageService } from "../storage/storage.service";
import { SharingService } from "./sharing.service";
import { parsePublicSharePolicy } from "./public-share-policy";
import { inspectPublicShareUpgrade } from "./public-share-upgrade-preflight";

// A fresh schema in the explicitly designated test database is the only target.
const databaseUrl = process.env.HOMECLOUD_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

type AdmissionInput = {
  token: string;
  password?: string;
  fileId?: number;
  rangeHeader?: string;
  signal?: AbortSignal;
};

type Admission =
  | { kind: "file"; file: FileEntity; fd: number; size: number; range: unknown }
  | import("./public-download-admission").PublicArchiveAdmission
  | { kind: "unsatisfiable"; size: number };

describePostgres("SharingService public admission with PostgreSQL", () => {
  const schema = `public_admission_${randomUUID().replace(/-/g, "")}`;
  const ownerId = 1;
  const otherOwnerId = 2;
  const outerId = 10;
  const sharedRootId = 11;
  const nestedId = 12;
  const siblingId = 13;
  const sharedRootMirrorId = 21;
  const nestedMirrorId = 22;
  const siblingMirrorId = 23;
  const memberId = 31;
  const siblingFileId = 32;
  const otherFileId = 33;
  const storageId = "f2f5c4b0-8d57-4c49-9f8c-1d095b344601";
  const token = "public-admission-fixture";
  const original = Buffer.from([0x00, 0x7f, 0xfe, 0xff, 0x01, 0x02]);
  let db: DataSource;
  let service: SharingService;
  let schemaCreated = false;
  let temporaryRoot: string;
  let memberPath: string;
  let oldHash: string;
  let newHash: string;
  const openFile = jest.fn((filePath: string) => {
    // The test exercises FD ownership. Linux openat2 is qualified separately.
    if (!filePath.startsWith(`${temporaryRoot}${path.sep}`)) {
      throw new Error("Unexpected fixture path");
    }
    return fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  });

  beforeAll(async () => {
    db = new DataSource({
      type: "postgres",
      url: databaseUrl,
      schema,
      entities: [
        FileEntity,
        FolderEntity,
        RefreshTokenEntity,
        ShareLinkEntity,
        StorageLocationEntity,
        UserEntity,
      ],
      extra: {
        max: 10,
        application_name: schema,
        options: `-c search_path=${schema} -c timezone=UTC`,
      },
    });
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    await db.synchronize();
    const activityMigration=db.createQueryRunner();
    try { await new CreateFileActivity1792833600000().up(activityMigration); } finally { await activityMigration.release(); }
    temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-public-admission-")));
    memberPath = path.join(temporaryRoot, "member.bin");
    [oldHash, newHash] = await Promise.all([
      bcrypt.hash("original-fixture-password", 4),
      bcrypt.hash("replacement-fixture-password", 4),
    ]);
    usePolicy({ ALLOWED_SHARE_MIME_TYPES: "application/octet-stream,text/plain", MAX_SHARE_SIZE: "100000" });
  }, 30_000);

  function usePolicy(config: Record<string, string>) {
    service = new SharingService(
      db.getRepository(ShareLinkEntity),
      db.getRepository(FileEntity),
      db.getRepository(UserEntity),
      new ConfigService(config),
      {
        resolveFilePath: (file: FileEntity) => file.storagePath,
        ensureWithinStorageRoot: (filePath: string) => filePath,
        openReadOnlyFileSecure: openFile,
      } as unknown as StorageService,
    );
  }

  afterAll(async () => {
    try {
      if (schemaCreated) await db.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      if (db?.isInitialized) await db.destroy();
      if (temporaryRoot) fs.rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    usePolicy({ ALLOWED_SHARE_MIME_TYPES: "application/octet-stream,text/plain", MAX_SHARE_SIZE: "100000" });
    openFile.mockClear();
    await db.query(`TRUNCATE file_activity, recent_files, share_links, refresh_tokens, files, folders, users, storage_locations RESTART IDENTITY`);
    await db.getRepository(StorageLocationEntity).insert({
      id: storageId,
      machineKey: "fixture",
      mountKey: "fixture",
      displayName: "Fixture",
    });
    await db.getRepository(UserEntity).insert([
      { id: ownerId, email: "owner@example.test", password: "unused" },
      { id: otherOwnerId, email: "other@example.test", password: "unused" },
    ]);
    await db.query(
      `INSERT INTO folders (id, name, "userId", "parentId")
       VALUES ($1,'Outer',$5,NULL), ($2,'Shared',$5,$1), ($3,'Nested',$5,$2), ($4,'Sibling',$5,$1)`,
      [outerId, sharedRootId, nestedId, siblingId, ownerId],
    );
    const mirror = (id: number, folderId: number, name: string, parentId?: number) => ({
      id, userId: ownerId, folderId, name, parentId, isFolder: true, mimeType: "application/zip",
    });
    const file = (id: number, userId: number, name: string, parentId?: number) => {
      const storagePath = path.join(temporaryRoot, name);
      fs.writeFileSync(storagePath, original);
      return {
        id, userId, name, parentId, storagePath, storageLocationId: storageId,
        relativeObjectKey: name, mimeType: "application/octet-stream",
        size: original.length,
      };
    };
    const rows = [
      { ...mirror(20, outerId, "Outer"), size: 0 },
      { ...mirror(sharedRootMirrorId, sharedRootId, "Shared", outerId), size: 0 },
      { ...mirror(nestedMirrorId, nestedId, "Nested", sharedRootId), size: 0 },
      { ...mirror(siblingMirrorId, siblingId, "Sibling", outerId), size: 0 },
      file(memberId, ownerId, "member.bin", nestedId),
      file(siblingFileId, ownerId, "sibling.bin", siblingId),
      file(otherFileId, otherOwnerId, "other.bin"),
    ];
    for (const row of rows) {
      await db.query(
        `INSERT INTO files (id,name,"userId","parentId","folderId","isFolder","mimeType","storagePath",
          "storageLocationId","relativeObjectKey",size)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          row.id, row.name, row.userId, row.parentId ?? null,
          "folderId" in row ? row.folderId : null, "isFolder" in row,
          row.mimeType, "storagePath" in row ? row.storagePath : null,
          "storageLocationId" in row ? row.storageLocationId : null,
          "relativeObjectKey" in row ? row.relativeObjectKey : null, row.size,
        ],
      );
    }
  });

  async function insertShare(overrides: DeepPartial<ShareLinkEntity> = {}) {
    await db.getRepository(ShareLinkEntity).save({
      token, userId: ownerId, fileId: memberId, maxDownloads: 3, ...overrides,
    });
  }

  function admit(input: Partial<AdmissionInput> = {}): Promise<Admission> {
    // Keep the new contract callable for the pre-implementation RED run.
    return Promise.resolve().then(() => (
      service as unknown as { admitPublicDownload: (value: AdmissionInput) => Promise<Admission> }
    ).admitPublicDownload({ token, ...input }));
  }

  async function getShare() {
    return db.getRepository(ShareLinkEntity).findOneByOrFail({ token });
  }

  async function count() {
    return Number((await getShare()).downloadCount);
  }

  async function withWriteTransaction(run: (runner: QueryRunner) => Promise<void>) {
    const runner = db.createQueryRunner();
    await runner.startTransaction();
    try {
      await run(runner);
    } finally {
      try {
        if (runner.isTransactionActive) await runner.rollbackTransaction();
      } finally {
        await runner.release();
      }
    }
  }

  async function blockerPid(runner: QueryRunner): Promise<number> {
    const [row] = await runner.query("SELECT pg_backend_pid() AS pid");
    return row.pid;
  }

  async function waitForBlockedTransaction(blocker: number): Promise<number> {
    const deadline = performance.now() + 1_000;
    do {
      const [row] = await db.query(
        `SELECT pid FROM pg_stat_activity
          WHERE application_name = $2 AND $1::integer = ANY(pg_blocking_pids(pid))`,
        [blocker, schema],
      );
      if (row) return row.pid;
      await delay(10);
    } while (performance.now() < deadline);
    throw new Error(`No fixture transaction blocked by PostgreSQL backend ${blocker}`);
  }

  function closeAdmission(result: Admission) {
    if (result.kind === "file") fs.closeSync(result.fd);
    if (result.kind === "archive") result.release();
  }

  function observeAdmission(operation: Promise<Admission>) {
    return operation.then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
  }

  async function expectDenied(operation: Promise<Admission>, exception: typeof NotFoundException | typeof ForbiddenException) {
    const outcome = await observeAdmission(operation);
    if ("result" in outcome) {
      closeAdmission(outcome.result);
      throw new Error(`Unexpected admission: ${outcome.result.kind}`);
    }
    expect(outcome.error).toBeInstanceOf(exception);
  }

  it.each(["deleted folder", "hidden folder mirror"])(
    "suppresses public metadata behind a %s", async (visibility) => {
      await insertShare({ fileId: sharedRootMirrorId, isFolder: true, password: oldHash });
      const password = "original-fixture-password";
      expect(await service.verifySharePassword(token, password)).toBe(true);
      expect((await service.listSharedChildren(token, { limit: 50, offset: 0 }, password)).items).toHaveLength(1);
      const direct = await service.createShareLink(ownerId, memberId, {});
      expect((await service.findShareByToken(direct.token)).file.id).toBe(memberId);

      if (visibility === "deleted folder") {
        await db.query('UPDATE folders SET "isDeleted" = true WHERE id = $1', [outerId]);
      } else {
        await db.query('UPDATE files SET "isDeleted" = true WHERE "folderId" = $1', [outerId]);
      }

      const unavailable = { status: 404, message: "Share link not found or expired" };
      await expect(service.findShareByToken("unknown")).rejects.toMatchObject(unavailable);
      await expect(service.findShareByToken(token)).rejects.toMatchObject(unavailable);
      await expect(service.findShareByToken(direct.token)).rejects.toMatchObject(unavailable);
      await expect(service.verifySharePassword(token, password)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.verifySharePassword(token, "incorrect")).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.listSharedChildren(token, { parentId: nestedId, limit: 50, offset: 0 }, password)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.createShareLink(ownerId, memberId, {})).rejects.toBeInstanceOf(NotFoundException);
      expect((await getShare()).failedAttempts).toBe(0);
    },
  );

  it.each([undefined, "all"])("uses the universal MIME default with mode %s", async (mode) => {
    usePolicy(mode === undefined ? {} : { SHARE_MIME_POLICY: mode });
    for (const mime of ["application/octet-stream", "video/mp4", "audio/mpeg",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/html",
      "image/svg+xml", null, "invalid type"]) {
      await db.query('UPDATE files SET "mimeType"=$1 WHERE id=$2', [mime, memberId]);
      const link = await service.createShareLink(ownerId, memberId, {});
      closeAdmission(await admit({ token: link.token }));
    }
    await db.query('UPDATE files SET size=104857601 WHERE id=$1', [memberId]);
    await expect(service.createShareLink(ownerId, memberId, {})).resolves.toMatchObject({ fileId: memberId });
  });

  it("checks MIME on old links, including individual children and a mixed ZIP", async () => {
    const folderToken = `${token}-folder`;
    await insertShare();
    await insertShare({ token: folderToken, isFolder: true, fileId: sharedRootMirrorId });
    const nestedRelayPath = path.join(temporaryRoot, "allowed.txt");
    fs.writeFileSync(nestedRelayPath, original);
    await db.query(
      `INSERT INTO files (id,name,"userId","parentId","mimeType","storagePath","storageLocationId","relativeObjectKey",size)
       VALUES (40,'allowed.txt',$1,$2,'text/plain',$3,$4,'allowed.txt',$5)`,
      [ownerId, nestedId, nestedRelayPath, storageId, original.length],
    );
    usePolicy({ SHARE_MIME_POLICY: "allowlist", ALLOWED_SHARE_MIME_TYPES: "text/plain" });
    await expectDenied(admit(), NotFoundException);
    await expectDenied(admit({ token: folderToken, fileId: memberId }), NotFoundException);
    await expectDenied(admit({ token: folderToken }), NotFoundException);
    expect(await count()).toBe(0);
    expect(Number((await db.getRepository(ShareLinkEntity).findOneByOrFail({ token: folderToken })).downloadCount)).toBe(0);
    closeAdmission(await admit({ token: folderToken, fileId: 40 }));
  });

  it("uses the original FD size even for a shorter Range and bounds ZIP totals independently", async () => {
    const folderToken = `${token}-folder`;
    await insertShare();
    await insertShare({ token: folderToken, isFolder: true, fileId: sharedRootMirrorId });
    usePolicy({ MAX_SHARE_SIZE: "6", MAX_PUBLIC_ARCHIVE_BYTES: "6" });
    closeAdmission(await admit({ rangeHeader: "bytes=0-0" }));
    closeAdmission(await admit({ token: folderToken }));
    usePolicy({ MAX_SHARE_SIZE: "5", MAX_PUBLIC_ARCHIVE_BYTES: "6" });
    await db.query('UPDATE files SET size=1 WHERE id=$1', [memberId]);
    await expectDenied(admit({ rangeHeader: "bytes=0-0" }), NotFoundException);
    expect(await count()).toBe(1);
    await db.query('UPDATE files SET size=6 WHERE id=$1', [memberId]);
    usePolicy({ MAX_PUBLIC_ARCHIVE_BYTES: "5" });
    await expect(admit({ token: folderToken })).rejects.toMatchObject({ status: 400 });
    expect(Number((await db.getRepository(ShareLinkEntity).findOneByOrFail({ token: folderToken })).downloadCount)).toBe(1);
  });

  it("reports impacted existing folder links before upgrade without touching their tokens or counters", async () => {
    await insertShare({ fileId: sharedRootMirrorId, isFolder: true, downloadCount: 1, password: oldHash });
    const old = await getShare();
    const inspect = (config: Record<string, string>) => db.manager.transaction("REPEATABLE READ", (manager) =>
      inspectPublicShareUpgrade(manager, parsePublicSharePolicy(config)),
    );
    await expect(inspect({ MAX_PUBLIC_ARCHIVE_BYTES: "6" })).resolves.toEqual({
      status: "compatible", checked: 1, affectedShareIds: [],
    });
    await expect(inspect({ MAX_PUBLIC_ARCHIVE_BYTES: "5" })).resolves.toEqual({
      status: "incompatible", checked: 1, affectedShareIds: [old.id],
    });
    await expect(inspect({ ALLOWED_SHARE_MIME_TYPES: "text/plain" })).resolves.toEqual({
      status: "incompatible", checked: 1, affectedShareIds: [old.id],
    });
    const current = await getShare();
    expect(current).toMatchObject({ token: old.token, password: old.password, downloadCount: old.downloadCount });
  });

  it("excludes exhausted folder links from the policy migration scan", async () => {
    await insertShare({
      fileId: sharedRootMirrorId,
      isFolder: true,
      maxDownloads: 1,
      downloadCount: 1,
    });
    const old = await getShare();

    await expect(
      db.manager.transaction("REPEATABLE READ", (manager) =>
        inspectPublicShareUpgrade(manager, parsePublicSharePolicy({
          MAX_PUBLIC_ARCHIVE_BYTES: "5",
        })),
      ),
    ).resolves.toEqual({
      status: "compatible",
      checked: 0,
      affectedShareIds: [],
    });

    expect(await getShare()).toMatchObject({
      token: old.token,
      downloadCount: old.downloadCount,
      maxDownloads: old.maxDownloads,
    });
  });

  it("reports affected direct links before policy migration without modifying them", async () => {
    await insertShare({ password: oldHash, downloadCount: 1 });
    const old = await getShare();

    const inspect = (config: Record<string, string>) =>
      db.manager.transaction("REPEATABLE READ", (manager) =>
        inspectPublicShareUpgrade(manager, parsePublicSharePolicy(config)),
      );

    await expect(inspect({})).resolves.toEqual({
      status: "compatible",
      checked: 1,
      affectedShareIds: [],
    });

    const restrictedPolicies: Record<string, string>[] = [
      { ALLOWED_SHARE_MIME_TYPES: "text/plain" },
      { MAX_SHARE_SIZE: "5" },
    ];

    for (const config of restrictedPolicies) {
      await expect(inspect(config)).resolves.toEqual({
        status: "incompatible",
        checked: 1,
        affectedShareIds: [old.id],
      });
    }

    await expect(inspect({ MAX_SHARE_SIZE: "6" })).resolves.toEqual({
      status: "compatible",
      checked: 1,
      affectedShareIds: [],
    });

    expect(await getShare()).toMatchObject({
      token: old.token,
      password: old.password,
      downloadCount: old.downloadCount,
    });
    expect(openFile).not.toHaveBeenCalled();
  });

  it("excludes already hidden or revoked direct links from the policy scan", async () => {
    await insertShare();

    const inspect = () =>
      db.manager.transaction("REPEATABLE READ", (manager) =>
        inspectPublicShareUpgrade(manager, parsePublicSharePolicy({
          ALLOWED_SHARE_MIME_TYPES: "text/plain",
        })),
      );

    await db.query(
      'UPDATE folders SET "isDeleted" = true WHERE id=$1',
      [outerId],
    );

    await expect(inspect()).resolves.toEqual({
      status: "compatible",
      checked: 0,
      affectedShareIds: [],
    });

    await db.query(
      'UPDATE folders SET "isDeleted" = false WHERE id=$1',
      [outerId],
    );

    await db.getRepository(ShareLinkEntity).update(
      { token }, { isActive: false },
    );

    await expect(inspect()).resolves.toEqual({
      status: "compatible",
      checked: 0,
      affectedShareIds: [],
    });
  });

  it("uses the same denial for a hidden protected link with every password state", async () => {
    await insertShare({ password: oldHash });
    await db.query('UPDATE folders SET "isDeleted" = true WHERE id=$1', [outerId]);
    const denial = { status: 404, message: "Share link not found or expired" };
    for (const password of [undefined, "incorrect", "original-fixture-password"]) {
      await expect(admit({ password })).rejects.toMatchObject(denial);
    }
    expect((await getShare()).failedAttempts).toBe(0);
    expect(await count()).toBe(0);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("keeps the successful password reset on a folder scope denial", async () => {
    await insertShare({ fileId: sharedRootMirrorId, isFolder: true, password: oldHash, failedAttempts: 2 });
    await expect(service.listSharedChildren(
      token, { parentId: siblingId, limit: 50, offset: 0 }, "original-fixture-password",
    )).rejects.toBeInstanceOf(NotFoundException);
    expect((await getShare()).failedAttempts).toBe(0);
  });

  it("rechecks expiry before returning verified metadata and preserves the successful reset", async () => {
    await insertShare({ password: oldHash, failedAttempts: 2 });
    await db.query(`CREATE FUNCTION expire_on_password_reset() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW."expiresAt" := clock_timestamp() - interval '1 second';
        RETURN NEW;
      END
    $$`);
    await db.query(`CREATE TRIGGER expire_on_reset BEFORE UPDATE OF "failedAttempts" ON share_links
      FOR EACH ROW WHEN (OLD."failedAttempts" > 0 AND NEW."failedAttempts" = 0)
      EXECUTE FUNCTION expire_on_password_reset()`);
    try {
      await expect(service.verifyPublicShare(token, "original-fixture-password"))
        .rejects.toBeInstanceOf(NotFoundException);
      expect((await getShare()).failedAttempts).toBe(0);
    } finally {
      await db.query("DROP TRIGGER expire_on_reset ON share_links");
      await db.query("DROP FUNCTION expire_on_password_reset()");
    }
  });

  it("omits a child folder whose mirror disagrees with the visible parent", async () => {
    await insertShare({ fileId: sharedRootMirrorId, isFolder: true });
    await db.query('UPDATE files SET "parentId" = $1 WHERE id = $2', [siblingId, nestedMirrorId]);
    expect((await service.listSharedChildren(token, { limit: 50, offset: 0 })).items).toEqual([]);
    await expect(service.listSharedChildren(token, { parentId: nestedId, limit: 50, offset: 0 })).rejects.toBeInstanceOf(NotFoundException);
  });

  it("keeps the original descriptor readable and returns an authoritative partial range", async () => {
    await insertShare();
    await db.getRepository(FileEntity).update(memberId, { size: original.length + 10 });
    const admission = await admit({ rangeHeader: "bytes=1-3" });
    try {
      expect(admission).toMatchObject({
        kind: "file", file: { id: memberId }, size: original.length, range: { start: 1, end: 3 },
      });
      expect(admission.kind === "file" && fs.readFileSync(admission.fd)).toEqual(original);
      expect(await count()).toBe(1);
    } finally {
      closeAdmission(admission);
    }
  });

  it("rejects an unsatisfiable range and a missing physical file without consuming a slot", async () => {
    await insertShare();
    const admission = await admit({ rangeHeader: "bytes=6-" });
    try {
      expect(admission).toMatchObject({ kind: "unsatisfiable", size: original.length });
      expect(await count()).toBe(0);
    } finally {
      closeAdmission(admission);
    }
    fs.unlinkSync(memberPath);
    await expectDenied(admit(), NotFoundException);
    expect(await count()).toBe(0);
  });

  it("allows exactly one concurrent admission for the last slot", async () => {
    await insertShare({ maxDownloads: 1 });
    const outcomes = await Promise.allSettled([
      admit({ rangeHeader: "bytes=0-0" }),
      admit({ rangeHeader: "bytes=1-1" }),
      admit(),
    ]);
    const successes = outcomes.filter((outcome): outcome is PromiseFulfilledResult<Admission> => outcome.status === "fulfilled");
    try {
      expect(successes).toHaveLength(1);
      expect(successes[0].value.kind).toBe("file");
      const failures = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      expect(failures.map(({ reason }) => reason)).toEqual([
        expect.any(NotFoundException), expect.any(NotFoundException),
      ]);
      expect(await count()).toBe(1);
    } finally {
      successes.forEach(({ value }) => closeAdmission(value));
    }
  });

  it("does not expose size via an invalid Range on an exhausted share", async () => {
    await insertShare({ maxDownloads: 1, downloadCount: 1 });
    await expectDenied(admit({ rangeHeader: "bytes=99-" }), NotFoundException);
    expect(await count()).toBe(1);
  });

  it("keeps the ZIP plan stable and refuses a member moved outside the root after COMMIT", async () => {
    await insertShare({ fileId: sharedRootMirrorId, isFolder: true, maxDownloads: 1 });
    const admission = await admit();
    if (admission.kind !== "archive") throw new Error("Missing archive plan");
    try {
      const member = admission.members.find((entry) => entry.fileId === memberId);
      if (!member) throw new Error("Missing expected archive member");
      expect(member.logicalPath).toBe("Nested/member.bin");
      expect(await count()).toBe(1);
      await withWriteTransaction(async (writer) => {
        await writer.query('SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT', [ownerId]);
        await writer.query('UPDATE files SET "parentId"=$1 WHERE id=$2', [siblingId, memberId]);
        await writer.commitTransaction();
      });
      await expect(admission.openFile(member)).rejects.toBeInstanceOf(NotFoundException);
      expect(await count()).toBe(1);
    } finally {
      closeAdmission(admission);
    }
  });

  function barrier() {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    return { wait, release };
  }

  it("keeps a ZIP slot through planning rollback and rejects saturation before debit", async () => {
    await insertShare({ fileId: sharedRootMirrorId, isFolder: true, maxDownloads: null });
    await insertShare({ token: `${token}-planning`, fileId: sharedRootMirrorId, isFolder: true });
    await insertShare({ token: `${token}-hidden`, fileId: siblingMirrorId, isFolder: true });
    await db.query('UPDATE folders SET "isDeleted" = true WHERE id = $1', [siblingId]);
    const abort = new AbortController();
    const entered = barrier();
    const unblock = barrier();
    const query = EntityManager.prototype.query;
    const gate = jest.spyOn(EntityManager.prototype, "query").mockImplementation(async function (
      this: EntityManager, sql: string, parameters?: unknown[],
    ) {
      if (sql.includes('"boundedKey"') && sql.includes("UNION ALL")) {
        gate.mockRestore();
        entered.release();
        await unblock.wait;
      }
      return query.call(this, sql, parameters);
    });
    const preparing = observeAdmission(admit({ token: `${token}-planning`, signal: abort.signal }));
    let hold: Admission | undefined;
    try {
      await Promise.race([entered.wait, preparing.then(() => { throw new Error("Planning did not start"); })]);
      hold = await admit();
      expect(hold.kind).toBe("archive");
      await expect(admit()).rejects.toMatchObject({ status: 429 });
      expect(await count()).toBe(1);

      await expect(admit({ token: `${token}-planning` })).rejects.toMatchObject({ status: 429 });
      await expect(admit({ token: `${token}-hidden` })).rejects.toBeInstanceOf(NotFoundException);
      abort.abort();
      await expect(admit()).rejects.toMatchObject({ status: 429 });
      expect(await count()).toBe(1);
      unblock.release();
      expect(await preparing).toMatchObject({ error: expect.any(HttpException) });
      const stopped = await db.getRepository(ShareLinkEntity).findOneByOrFail({ token: `${token}-planning` });
      expect(Number(stopped.downloadCount)).toBe(0);
      closeAdmission(await admit());
      expect(await count()).toBe(2);
    } finally {
      gate.mockRestore();
      unblock.release();
      const outcome = await preparing;
      if ("result" in outcome) closeAdmission(outcome.result);
      if (hold) closeAdmission(hold);
    }
  });

  it("keeps the ZIP slot until a pending opener returns and its descriptor is closed", async () => {
    await insertShare({ fileId: sharedRootMirrorId, isFolder: true, maxDownloads: null });
    const plan = await admit();
    const second = await admit();
    const entered = barrier();
    const unblock = barrier();
    const destination = new PassThrough();
    destination.resume();
    let fd: number | undefined;
    let streaming: Promise<void> | undefined;
    try {
      if (plan.kind !== "archive") throw new Error("Expected archive");
      const open = plan.openFile;
      plan.openFile = async (member) => {
        const opened = await open(member);
        fd = opened.fd;
        entered.release();
        await unblock.wait;
        return opened;
      };
      streaming = service.streamAdmittedPublicArchive(plan, destination).finally(() => plan.release());
      await Promise.race([entered.wait, streaming.then(() => { throw new Error("File did not open"); })]);
      destination.destroy();
      await setImmediate();
      expect(() => fs.fstatSync(fd!)).not.toThrow();
      await expect(admit()).rejects.toMatchObject({ status: 429 });
      expect(await count()).toBe(2);
      unblock.release();
      await streaming;
      expect(() => fs.fstatSync(fd!)).toThrow(/EBADF/);
      closeAdmission(await admit());
      expect(await count()).toBe(3);
    } finally {
      destination.destroy();
      unblock.release();
      await streaming;
      closeAdmission(plan);
      closeAdmission(second);
    }
  });

  it("does not debit a ZIP whose planned member is missing on disk", async () => {
    await insertShare({ fileId: sharedRootMirrorId, isFolder: true });
    fs.unlinkSync(memberPath);
    await expectDenied(admit(), NotFoundException);
    expect(await count()).toBe(0);
  });

  it("admits only a same-owner file within the shared folder tree", async () => {
    await insertShare({ fileId: sharedRootMirrorId, isFolder: true });
    for (const fileId of [siblingFileId, otherFileId, nestedMirrorId]) {
      await expectDenied(admit({ fileId }), NotFoundException);
    }
    expect(await count()).toBe(0);
    expect(openFile).not.toHaveBeenCalled();
    const admission = await admit({ fileId: memberId });
    try {
      expect(admission).toMatchObject({ kind: "file", file: { id: memberId } });
      expect(await count()).toBe(1);
    } finally {
      closeAdmission(admission);
    }
  });

  it.each([
    ["deactivated owner", `UPDATE users SET "isActive" = false WHERE id = ${ownerId}`],
    ["trashed file", `UPDATE files SET "isDeleted" = true WHERE id = ${memberId}`],
    ["trashed ancestor", `UPDATE folders SET "isDeleted" = true WHERE id = ${outerId}`],
    ["inconsistent ancestor mirror", `UPDATE files SET "parentId" = NULL WHERE id = ${nestedMirrorId}`],
  ])("rejects a direct share behind a %s", async (_scenario, sql) => {
    await insertShare();
    await db.query(sql);
    await expectDenied(admit(), NotFoundException);
    expect(await count()).toBe(0);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("checks folder scope after a competing move commits", async () => {
    await insertShare({ fileId: sharedRootMirrorId, isFolder: true });
    await withWriteTransaction(async (writer) => {
      await writer.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [ownerId]);
      const ownerWriterPid = await blockerPid(writer);
      await writer.query('UPDATE files SET "parentId" = $1 WHERE id = $2', [siblingId, memberId]);
      const outcome = observeAdmission(admit({ fileId: memberId }));
      try {
        await waitForBlockedTransaction(ownerWriterPid);
        await writer.commitTransaction();
      } finally {
        if (writer.isTransactionActive) await writer.rollbackTransaction();
        const result = await outcome;
        if ("result" in result) closeAdmission(result.result);
        expect(result).toEqual({ error: expect.any(NotFoundException) });
      }
    });
    expect(await count()).toBe(0);
  });

  it.each([
    "revocation", "deactivation", "trash", "hidden ancestor",
  ])("rejects a pending admission after concurrent %s commits", async (mutation) => {
    await insertShare();
    await withWriteTransaction(async (writer) => {
      if (mutation !== "revocation") {
        await writer.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerId]);
      }
      switch (mutation) {
        case "revocation":
          await writer.query('UPDATE share_links SET "isActive"=false WHERE token=$1', [token]);
          break;
        case "deactivation":
          await writer.query('UPDATE users SET "isActive"=false WHERE id=$1', [ownerId]);
          break;
        case "trash":
          await writer.query('UPDATE files SET "isDeleted"=true WHERE id=$1', [memberId]);
          break;
        default:
          await writer.query('UPDATE folders SET "isDeleted"=true WHERE id=$1', [outerId]);
      }
      const pid = await blockerPid(writer);
      const pending = observeAdmission(admit());
      try {
        await waitForBlockedTransaction(pid);
        await writer.commitTransaction();
      } finally {
        if (writer.isTransactionActive) await writer.rollbackTransaction();
        const result = await pending;
        if ("result" in result) closeAdmission(result.result);
        expect(result).toEqual({ error: expect.any(NotFoundException) });
      }
    });
    expect(await count()).toBe(0);
  });

  it.each([undefined, "bytes=999-"])("rechecks actual database time after a share row wait (Range %s)", async (rangeHeader) => {
    await insertShare();
    await db.query(`UPDATE share_links SET "expiresAt" = clock_timestamp() + interval '750 milliseconds' WHERE token = $1`, [token]);
    await withWriteTransaction(async (writer) => {
      await writer.query("SELECT id FROM share_links WHERE token = $1 FOR UPDATE", [token]);
      const shareWriterPid = await blockerPid(writer);
      const outcome = observeAdmission(admit({ rangeHeader }));
      try {
        await waitForBlockedTransaction(shareWriterPid);
        const [before] = await db.query(`SELECT "expiresAt" > clock_timestamp() AS fresh FROM share_links WHERE token = $1`, [token]);
        expect(before.fresh).toBe(true);
        await db.query(
          `SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM ("expiresAt" - clock_timestamp()))) + 0.02)
           FROM share_links WHERE token = $1`, [token],
        );
        await writer.commitTransaction();
      } finally {
        if (writer.isTransactionActive) await writer.rollbackTransaction();
        const result = await outcome;
        if ("result" in result) closeAdmission(result.result);
        expect(result).toEqual({ error: expect.any(NotFoundException) });
      }
    });
    expect(await count()).toBe(0);
  });

  it("does not admit an old password after a committed hash change while the row is locked", async () => {
    await insertShare({ password: oldHash });
    await withWriteTransaction(async (writer) => {
      await writer.query("UPDATE share_links SET password = $1 WHERE token = $2", [newHash, token]);
      const shareWriterPid = await blockerPid(writer);
      const outcome = observeAdmission(admit({ password: "original-fixture-password" }));
      try {
        await waitForBlockedTransaction(shareWriterPid);
        await writer.commitTransaction();
      } finally {
        if (writer.isTransactionActive) await writer.rollbackTransaction();
        const result = await outcome;
        if ("result" in result) closeAdmission(result.result);
        expect("error" in result && (result.error instanceof NotFoundException ||
          result.error instanceof ForbiddenException)).toBe(true);
      }
    });
    expect(await count()).toBe(0);
    const admission = await admit({ password: "replacement-fixture-password" });
    try {
      expect(admission.kind).toBe("file");
      expect(await count()).toBe(1);
    } finally {
      closeAdmission(admission);
    }
  });

  it("rejects a correct password during a database lockout without consuming a slot", async () => {
    await insertShare({ password: oldHash, failedAttempts: 5 });
    await db.query(`UPDATE share_links SET "lockedUntil" = clock_timestamp() + interval '1 minute' WHERE token = $1`, [token]);
    await expectDenied(admit({ password: "original-fixture-password" }), ForbiddenException);
    expect(await count()).toBe(0);
    expect((await getShare()).failedAttempts).toBe(5);
  });

  it("allows a post-COMMIT replacement and revocation without changing the admitted descriptor", async () => {
    await insertShare();
    const admission = await admit();
    try {
      expect(admission.kind).toBe("file");
      await withWriteTransaction(async (writer) => {
        await writer.query('SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT', [ownerId]);
        await writer.query('SELECT id FROM share_links WHERE token = $1 FOR UPDATE NOWAIT', [token]);
        await writer.query('UPDATE share_links SET "isActive" = false WHERE token = $1', [token]);
        await writer.commitTransaction();
      });
      const replacement = path.join(temporaryRoot, "replacement.bin");
      fs.writeFileSync(replacement, "replacement");
      fs.renameSync(replacement, memberPath);
      expect(admission.kind === "file" && fs.readFileSync(admission.fd)).toEqual(original);
      await expectDenied(admit(), NotFoundException);
      expect(await count()).toBe(1);
    } finally {
      closeAdmission(admission);
    }
  });
});
