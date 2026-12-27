import { CreateFileActivity1792833600000 } from "../migrations/1792833600000-CreateFileActivity";
import { NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { Response } from "express";
import { DataSource } from "typeorm";
import { DownloadCapabilityEntity } from "../entities/download-capability.entity";
import { FileEntity } from "../entities/file.entity";
import { FolderEntity } from "../entities/folder.entity";
import { RefreshTokenEntity } from "../entities/refresh-token.entity";
import { ShareLinkEntity } from "../entities/share-link.entity";
import { LEGACY_STORAGE_LOCATION, StorageLocationEntity } from "../entities/storage-location.entity";
import { UploadChunkEntity } from "../entities/upload-chunk.entity";
import { UploadSessionEntity } from "../entities/upload-session.entity";
import { UploadWorkspaceEntity } from "../entities/upload-workspace.entity";
import { UserEntity, UserRole } from "../entities/user.entity";
import { FilesService } from "../files/files.service";
import { CreateArchiveDownloadCapabilities1792831200000 } from "../migrations/1792831200000-CreateArchiveDownloadCapabilities";
import { FileCopyAdmission1792831300000 } from "../migrations/1792831300000-FileCopyAdmission";
import { StorageService } from "../storage/storage.service";
import { AdminUsersWriteService } from "../users/admin-users-write.service";
import { UsersService } from "../users/users.service";
import { SharingController } from "./sharing.controller";
import { SharingService } from "./sharing.service";

const databaseUrl = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = databaseUrl ? describe : describe.skip;

const mutationGates = {
  revoke: ['"share_links"', '"isActive"'],
  deactivation: ['"users"', '"isActive"'],
  trash: ['"files"', '"isDeleted"'],
  'hidden ancestor': ['"folders"', '"isDeleted"'],
  move: ['"files"', '"parentId"'],
  replacement: ['"files"', '"isDeleted"'],
} as const;
type MutationName = keyof typeof mutationGates;
const cases = Object.keys(mutationGates) as MutationName[];
const admissionGate = ['"share_links"', '"downloadCount"'] as const;
const gateKey = "35683373641016";
const original = Buffer.alloc(512 * 1024, 97);
const replacement = Buffer.from("new contents under the same display name");
const CONTENT_TYPE = "application/octet-stream";

postgres("S2: обе очередности допуска и штатной мутации", () => {
  const schema = `s2_races_${randomUUID().replace(/-/g, "")}`;
  let db: DataSource;
  let storage: StorageService;
  let files: FilesService;
  let sharing: SharingService;
  let writes: AdminUsersWriteService;
  let controller: SharingController;
  let administrator: UserEntity;
  let owner: UserEntity;
  let ancestor: FileEntity;
  let root: FileEntity;
  let outside: FileEntity;
  let source: FileEntity;
  let directory: string;
  let opened: jest.SpiedFunction<StorageService["openReadOnlyFileSecure"]>;

  beforeAll(async () => {
    db = new DataSource({
      type: "postgres",
      url: databaseUrl,
      schema,
      extra: {
        application_name: schema,
        options: `-c search_path=${schema}`,
      },
      entities: [
        UserEntity, RefreshTokenEntity, FileEntity, FolderEntity, ShareLinkEntity,
        StorageLocationEntity, DownloadCapabilityEntity, UploadWorkspaceEntity,
        UploadSessionEntity, UploadChunkEntity,
      ],
    });
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.synchronize();
    const migration = db.createQueryRunner();
    try {
      await new CreateArchiveDownloadCapabilities1792831200000().up(migration);
      await new FileCopyAdmission1792831300000().up(migration);
      await new CreateFileActivity1792833600000().up(migration);
    } finally {
      await migration.release();
    }
    await db.getRepository(StorageLocationEntity).insert(LEGACY_STORAGE_LOCATION);
    await db.query(`
      CREATE FUNCTION wait_for_fixture_gate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(${gateKey}::bigint);
        RETURN NEW;
      END
      $$`);
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "homecloud-s2-races-")));
    const config = new ConfigService({
      STORAGE_PATH: directory,
      ALLOWED_SHARE_MIME_TYPES: CONTENT_TYPE,
    });
    storage = new StorageService(config);
    opened = jest.spyOn(storage, "openReadOnlyFileSecure");
    if (process.platform !== "linux") {
      // The VM100 run uses the production openat2 boundary.
      opened.mockImplementation((name) =>
        fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW));
    }
    const users = db.getRepository(UserEntity);
    const repository = db.getRepository(FileEntity);
    files = new FilesService(repository, db.getRepository(FolderEntity), storage, new UsersService(users));
    sharing = new SharingService(db.getRepository(ShareLinkEntity), repository, users, config, storage);
    writes = new AdminUsersWriteService(db);
    controller = new SharingController(sharing);
  }, 30_000);

  afterAll(async () => {
    opened?.mockRestore();
    storage?.onModuleDestroy();
    try {
      if (db?.isInitialized) await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      if (db?.isInitialized) await db.destroy();
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  async function createBinary(parentId: number, bytes: Buffer) {
    const file = await files.createFile(owner.id, "original.bin", bytes.length, CONTENT_TYPE, parentId);
    fs.writeFileSync(file.storagePath, bytes, { flag: "wx" });
    return file;
  }

  beforeEach(async () => {
    opened.mockClear();
    const users = db.getRepository(UserEntity);
    administrator = await users.save({
      email: `${randomUUID()}@admin.example.test`, password: "unused", role: UserRole.ADMIN,
    });
    owner = await users.save({
      email: `${randomUUID()}@owner.example.test`, password: "unused", storageQuota: 2 * original.length,
    });
    ancestor = await files.createFolder(owner.id, "Ancestor");
    root = await files.createFolder(owner.id, "Public root", ancestor.folderId!);
    outside = await files.createFolder(owner.id, "Outside");
    source = await createBinary(root.folderId!, original);
  });

  async function publicLink(action: MutationName) {
    return sharing.createShareLink(owner.id, action === "move" ? root.id : source.id, { maxDownloads: 3 });
  }

  function download(share: ShareLinkEntity, response: PassThrough) {
    return controller.downloadShare(
      share.token,
      { password: "", fileId: share.isFolder ? source.id : undefined },
      Object.assign(response, { set: jest.fn() }) as unknown as Response,
    );
  }

  async function mutate(action: MutationName, share: ShareLinkEntity) {
    switch (action) {
      case "revoke":
        return sharing.revokeShare(owner.id, share.id);
      case "deactivation":
        return writes.updateStatus(
          { userId: administrator.id, sessionVersion: administrator.sessionVersion },
          String(owner.id), { isActive: false },
        );
      case "trash":
        return files.removeFile(owner.id, source.id);
      case "hidden ancestor":
        return files.removeFolder(owner.id, ancestor.folderId!);
      case "move":
        return files.moveFile(owner.id, source.id, outside.folderId!);
      case "replacement":
        // Publishing a new file under the old display name does not transfer its identity.
        await files.removeFile(owner.id, source.id);
        return createBinary(root.folderId!, replacement);
    }
  }

  async function state(share: ShareLinkEntity) {
    return db.getRepository(ShareLinkEntity).findOneByOrFail({ id: share.id });
  }

  async function waiter(blocker: number): Promise<number> {
    const deadline = performance.now() + 1_000;
    do {
      const [row] = await db.query(`
        SELECT pid FROM pg_stat_activity
        WHERE application_name = $2 AND $1::integer = ANY(pg_blocking_pids(pid))
      `, [blocker, schema]);
      if (row) return row.pid;
      await delay(5);
    } while (performance.now() < deadline);
    throw new Error(`Fixture did not observe a transaction waiting for PostgreSQL PID ${blocker}`);
  }

  async function ordered(
    [table, column]: readonly [string, string],
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ) {
    // The trigger suspends the winner after a real UPDATE has acquired its row lock.
    // The second transaction must be observed blocked by the winner itself.
    await db.query(`CREATE TRIGGER fixture_gate AFTER UPDATE OF ${column} ON ${table}
      FOR EACH ROW WHEN (OLD.${column} IS DISTINCT FROM NEW.${column})
      EXECUTE FUNCTION wait_for_fixture_gate()`);
    const barrier = db.createQueryRunner();
    const operations: Array<Promise<unknown>> = [];
    function start(operation: () => Promise<unknown>) {
      const pending = operation();
      void pending.catch(() => undefined);
      operations.push(pending);
    }
    try {
      await barrier.startTransaction();
      const [{ pid }] = await barrier.query("SELECT pg_backend_pid() AS pid");
      await barrier.query("SELECT pg_advisory_xact_lock($1::bigint)", [gateKey]);
      start(first);
      const winner = await waiter(pid);
      start(second);
      await waiter(winner);
    } finally {
      try {
        if (barrier.isTransactionActive) await barrier.rollbackTransaction();
      } finally {
        await barrier.release();
        await Promise.allSettled(operations);
        await db.query(`DROP TRIGGER fixture_gate ON ${table}`);
      }
    }
    return Promise.allSettled(operations);
  }

  async function closed(fd: number): Promise<boolean> {
    const end = performance.now() + 1_000;
    do {
      try {
        fs.fstatSync(fd);
      } catch (error) {
        if ((error as { code?: string }).code === "EBADF") return true;
        throw error;
      }
      await delay(5);
    } while (performance.now() < end);
    return false;
  }

  async function confirmReplacement(action: MutationName) {
    if (action !== "replacement") return;
    const current = await db.getRepository(FileEntity).findOneByOrFail({
      userId: owner.id, parentId: root.folderId!, name: source.name, isDeleted: false,
    });
    expect(current.id).not.toBe(source.id);
    expect(fs.readFileSync(current.storagePath)).toEqual(replacement);
  }

  it.each(cases)("%s: допуск первым освобождает блокировки, пока FD открыт", async (action) => {
    const share = await publicLink(action);
    const response = new PassThrough({ highWaterMark: 1 });
    let fd: number | undefined;
    try {
      const results = await ordered(admissionGate, () => download(share, response), () => mutate(action, share));
      expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(opened).toHaveBeenCalledTimes(1);
      const openedFile = opened.mock.results[0];
      if (openedFile.type !== "return") throw new Error("Missing file descriptor");
      fd = openedFile.value;
      expect(fs.fstatSync(fd).isFile()).toBe(true);
      expect(Number((await state(share)).downloadCount)).toBe(1);
      await expect(download(share, response)).rejects.toBeInstanceOf(NotFoundException);
      expect(opened).toHaveBeenCalledTimes(1);
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).equals(original)).toBe(true);
      expect(await closed(fd!)).toBe(true);
      expect(Number((await state(share)).downloadCount)).toBe(1);
      await confirmReplacement(action);
    } finally {
      response.destroy();
      if (fd !== undefined) await closed(fd);
    }
  });

  it.each(cases)("%s: мутация первой отклоняет ожидающий допуск без открытия FD", async (action) => {
    const share = await publicLink(action);
    const response = new PassThrough({ highWaterMark: 1 });
    try {
      const results = await ordered(mutationGates[action], () => mutate(action, share), () => download(share, response));
      expect(results[0].status).toBe("fulfilled");
      expect(results[1]).toEqual({ status: "rejected", reason: expect.any(NotFoundException) });
      await expect(download(share, response)).rejects.toBeInstanceOf(NotFoundException);
      expect(opened).not.toHaveBeenCalled();
      expect(Number((await state(share)).downloadCount)).toBe(0);
      await confirmReplacement(action);
    } finally {
      response.destroy();
    }
  });
});
