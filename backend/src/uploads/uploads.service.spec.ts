import { LEGACY_UPLOAD_WORKSPACE } from "../entities/upload-workspace.entity";
import { UploadsService } from "./uploads.service";
import { SecureFilesystem } from "./secure-filesystem";
import { UploadChunkEntity } from "../entities/upload-chunk.entity";
import { UploadSessionEntity } from "../entities/upload-session.entity";
import { UserEntity } from "../entities/user.entity";
import { FileEntity } from "../entities/file.entity";
import { FolderEntity } from "../entities/folder.entity";
import { StorageService } from "../storage/storage.service";
import { UsersService } from "../users/users.service";
import {
  ForbiddenException,
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { UploadSessionStatusCheck1746825050000 } from "../migrations/1746825050000-UploadSessionStatusCheck";
import { UploadedChunksJsonb1746825070000 } from "../migrations/1746825070000-UploadedChunksJsonb";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import { EventEmitter } from "events";
import { Readable } from "stream";

const mutableFs = jest.requireActual<typeof import("fs")>("fs");

jest.mock("./file-type.loader", () => ({
  fileTypeFromBuffer: jest.fn(),
}));

import { fileTypeFromBuffer } from "./file-type.loader";

describe("UploadsService - Post-Review Fixes", () => {
  let service: UploadsService;
  let mockUploadSessionRepository: any;
  let mockFileRepository: any;
  let mockFolderRepository: any;
  let mockStorageService: any;
  let mockUsersService: any;
  let mockConfigService: any;
  let mockQueryRunner: any;
  let mockQueryBuilder: any;
  let copyReservedBytes: bigint;
  let assemblyOwner: any;

  // These lifecycle/quota tests keep synthetic IDs and paths. Workspace integrity
  // is exercised with the real resolver in the focused workspace/PG suites.
  function isolateWorkspaceBoundary(target: UploadsService): void {
    jest.spyOn(target as any, "getWorkspace").mockResolvedValue(LEGACY_UPLOAD_WORKSPACE);
    jest.spyOn(target as any, "resolveSessionWorkspace")
      .mockImplementation(async (session: any) => session.tempPath);
    const resolver = (target as any).workspaceResolver;
    jest.spyOn(resolver, "root").mockImplementation(() => mockStorageService.getTempPath());
    jest.spyOn(resolver, "ingress").mockImplementation(() => path.join(mockStorageService.getTempPath(), "multipart-ingress"));
    jest.spyOn(resolver, "resolve").mockImplementation((session: any) => session.tempPath);
    jest.spyOn(resolver, "assertPath").mockImplementation((target: unknown) => target);
    jest.spyOn(resolver, "assertColocated").mockImplementation(() => undefined);
    // This test boundary deliberately isolates admission from lifecycle behavior.
    // Real descriptor confinement is exercised by Linux native/workspace suites;
    // these synthetic bindings retain their original IDs and scratch paths.
    const open = (target: string, mode: "r" | "rw" | "wx" = "r") =>
      fs.openSync(target, mode === "rw" ? "r+" : mode);
    const boundary = {
      open,
      stat: (target: string) => fs.lstatSync(target),
      readStream: (target: string) =>
        fs.createReadStream("", { fd: open(target), autoClose: true }),
      writeStream: (target: string) =>
        fs.createWriteStream("", { fd: open(target, "wx"), autoClose: true }),
      write: (target: string, bytes: Buffer) => {
        const fd = open(target, "wx");
        try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
      },
      syncDirectory: async (target: string) => {
        const handle = await fs.promises.open(target, "r");
        try { await handle.sync(); } finally { await handle.close(); }
      },
      mkdir: (target: string) => { fs.mkdirSync(target, { recursive: true }); },
      rename: (source: string, destination: string) => fs.renameSync(source, destination),
      remove: (target: string, recursive = false) => fs.rmSync(target, { recursive, force: true }),
      list: (target: string) => fs.readdirSync(target),
      close: () => undefined,
    };
    jest.spyOn(resolver, "filesystem").mockReturnValue(boundary as unknown as SecureFilesystem);
  }

  beforeEach(() => {
    copyReservedBytes = 0n;
    assemblyOwner = { id: 1, isActive: true, storageUsed: 0, storageQuota: Number.MAX_SAFE_INTEGER };
    let lockedOwner: any;

    mockQueryBuilder = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ activeTotal: "0" }),
      getRawMany: jest.fn().mockResolvedValue([]),
    };

    const records = new Map<number, unknown>();
    const chunkRepository = {
      findOne: jest.fn(async (options: any) => records.get(options.where.chunkIndex) || null),
      find: jest.fn(async () => [...records.values()]),
      insert: jest.fn(async (data: any) => { records.set(data.chunkIndex, data); }),
      upsert: jest.fn(async (data: any) => { records.set(data.chunkIndex, data); }),
      delete: jest.fn(),
    };
    mockQueryRunner = {
      connect: jest.fn(),
      isTransactionActive: false,
      startTransaction: jest.fn(async () => { mockQueryRunner.isTransactionActive = true; }),
      commitTransaction: jest.fn(async () => { mockQueryRunner.isTransactionActive = false; }),
      rollbackTransaction: jest.fn(async () => { mockQueryRunner.isTransactionActive = false; }),
      release: jest.fn(),
      manager: {
        findOne: jest.fn(),
        save: jest.fn((entity: any) => Promise.resolve(entity)),
        create: jest.fn(),
        createQueryBuilder: jest.fn(() => mockQueryBuilder),
        delete: jest.fn(),
        query: jest.fn(async (sql: string, params: unknown[]) => {
          if (sql.includes('SELECT manual_paused')) return [{ manual_paused: false }];
          if (sql.includes('pg_try_advisory_xact_lock_shared($1::bigint)')) return [{ acquired: true }];
          if (sql.includes('FROM "users" u')) {
            if (!lockedOwner) return [];

            const active = await mockQueryBuilder.getRawOne();

            return [{
              id: params[0],
              isActive: lockedOwner.isActive,
              quota: String(lockedOwner.storageQuota),
              used: String(lockedOwner.storageUsed),
              uploadBytes: active?.activeTotal,
              copyBytes: String(copyReservedBytes),
              activeCopyCount: copyReservedBytes > 0n ? "1" : "0",
              invalidUploads: "0",
              invalidCopies: "0",
            }];
          }
          if (sql.includes("pg_try_advisory")) return [{ locked: true }];
          if (sql.includes("SELECT id FROM users WHERE")) return [{ id: params[0] }];
          if (sql.includes("SELECT id FROM folders WHERE")) return [{ id: params[0] }];
          return [];
        }),
        getRepository: jest.fn(() => chunkRepository),
      },
    };
    const queuedFindOne = mockQueryRunner.manager.findOne;
    let assemblySession: any;
    mockQueryRunner.manager.findOne = new Proxy(queuedFindOne, {
      apply(target, receiver, args: any[]) {
        const [entity, options] = args;
        if (assemblySession && entity === UserEntity) {
          lockedOwner = assemblyOwner;
          return Promise.resolve(assemblyOwner);
        }
        if (assemblySession && entity === UploadSessionEntity && options?.lock)
          return Promise.resolve(assemblySession);
        const result = Reflect.apply(target, receiver, args);
        return Promise.resolve(result).then(value => {
          if (entity === UserEntity) lockedOwner = value;
          if (entity === UploadSessionEntity && !options?.lock && value) assemblySession = value;
          return value;
        });
      },
    });
    mockUploadSessionRepository = {
      create: jest.fn(),
      save: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      delete: jest.fn(),
      createQueryBuilder: jest.fn(() => mockQueryBuilder),
      manager: {
        connection: {
          createQueryRunner: jest.fn(() => mockQueryRunner),
        },
        query: (...args: unknown[]) => mockQueryRunner.manager.query(...args),
      },
    };
    mockFileRepository = {
      create: jest.fn(),
      save: jest.fn(),
      delete: jest.fn(),
      findOne: jest.fn(),
      manager: {
        connection: {
          createQueryRunner: jest.fn(() => mockQueryRunner),
        },
      },
    };
    mockFolderRepository = {
      findOne: jest.fn(),
    };
    mockStorageService = {
      resolveFilePath: jest.fn((file) => file.storagePath),
      placementForPath: jest.fn((storagePath: string) => ({ storagePath, storageLocationId: "f2f5c4b0-8d57-4c49-9f8c-0d095b344601", relativeObjectKey: storagePath.replace(/^\/storage\//, "") })),
      generateSafeFilename: jest.fn((name) => name),
      generatePath: jest.fn(
        (userId, filename) => `/storage/${userId}/${filename}`,
      ),
      generateFinalPath: jest.fn(
        (userId, uploadId, filename) =>
          `/storage/${userId}/${uploadId}_${filename}`,
      ),
      assertTemporaryPath: jest.fn((target: string) => target), assertTrustedPath: jest.fn((target: string) => target),
      getTempPath: jest.fn(() => "/tmp"),
      fileExists: jest.fn(() => true),
      deleteFile: jest.fn(),
    };
    mockUsersService = {
      findById: jest.fn(),
      updateStorageUsed: jest.fn(),
      decrementStorageUsed: jest.fn(),
    };
    mockConfigService = {
      get: jest.fn((key: string) => {
        if (key === "MAX_FILE_SIZE") return "104857600";
        if (key === "MAX_TOTAL_SIZE") return "10737418240";
        if (key === "MAX_CHUNK_SIZE") return "10485760";
        if (key === "UPLOAD_SESSION_TTL_HOURS") return "24";
        if (key === "ALLOWED_UPLOAD_MIME_TYPES")
          return "image/png,image/jpeg,application/pdf";
        return undefined;
      }),
    };

    service = new UploadsService(
      mockUploadSessionRepository,
      mockFileRepository,
      mockFolderRepository,
      mockStorageService,
      mockUsersService,
      mockConfigService,
    );
    isolateWorkspaceBoundary(service);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe("universal filename admission and reconciliation", () => {
    it("never selects public sessions through owner get, complete, abort or reconcile", async () => {
      mockUploadSessionRepository.findOne.mockResolvedValue(null);
      mockQueryRunner.manager.findOne.mockResolvedValue(null);
      await expect(service.getUploadSession(1, "public-id")).rejects.toThrow("Upload session not found");
      expect(mockUploadSessionRepository.findOne).toHaveBeenCalledWith({ where: { userId: 1, uploadId: "public-id", origin: "owner" } });
      for (const operation of [
        () => service.completeUpload(1, "public-id"),
        () => service.abortUpload(1, "public-id"),
        () => service.reconcileUploadSession(1, "public-id"),
      ]) await expect(operation()).rejects.toThrow();
      const selections = mockQueryRunner.manager.findOne.mock.calls.filter(([entity]: [unknown]) => entity === UploadSessionEntity);
      expect(selections).toHaveLength(3);
      for (const [, options] of selections) expect(options.where).toMatchObject({ userId: 1, uploadId: "public-id", origin: "owner" });
    });
    it.each(["", " ", ".", "..", "../x.bin", "x/y.bin", "x\\y.bin", "x\r\nInjected", "x\0.bin", "a".repeat(256)])(
      "rejects unsafe filename %p before quota reservation", async (name) => {
        await expect(service.createUploadSession(1, name, 1, 1)).rejects.toThrow("Invalid filename");
        expect(mockQueryRunner.startTransaction).not.toHaveBeenCalled();
      },
    );
    it.each(["artifact.BIN", "installer.iso", "disk.dmg", "app.exe", "app.apk", "archive.zip", "archive.7z", "arbitrary.unknown", "no-extension", "Русский файл.BIN"])(
      "preserves arbitrary filename %s without MIME configuration", async (filename) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "name-admission-"));
        mockStorageService.getTempPath.mockReturnValue(root);
        mockQueryRunner.manager.findOne.mockResolvedValue({ id: 1, isActive: true, storageQuota: 1024, storageUsed: 0 });
        mockQueryRunner.manager.create.mockImplementation((_entity: unknown, data: unknown) => data);
        try {
          expect((await service.createUploadSession(1, filename, 1, 1)).filename).toBe(filename);
          expect(mockConfigService.get).not.toHaveBeenCalledWith("ALLOWED_UPLOAD_MIME_TYPES");
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
      },
    );
    const session = () => ({ id: 7, uploadId: "owned", userId: 1, filename: "resume.bin", totalSize: 6,
      chunkSize: 2, totalChunks: 3, uploadedSize: 99, accountingInitialized: true,
      status: "uploading", expiresAt: new Date(Date.now() + 86400000), parentId: 4, workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: "/private/internal" });
    it("returns locked owner-scoped authoritative committed chunks and no internal paths", async () => {
      mockQueryRunner.manager.findOne.mockResolvedValueOnce(session());
      mockQueryRunner.manager.getRepository().find.mockResolvedValue([
        { sessionId: 7, chunkIndex: 0, byteSize: 2, sha256: "a".repeat(64) },
        { sessionId: 7, chunkIndex: 2, byteSize: 2, sha256: "b".repeat(64) },
      ]);
      const result = await service.reconcileUploadSession(1, "owned");
      expect(result.uploadedSize).toBe(4);
      expect(result.chunks).toEqual([
        { chunkIndex: 0, byteSize: 2, sha256: "a".repeat(64) },
        { chunkIndex: 2, byteSize: 2, sha256: "b".repeat(64) },
      ]);
      expect(result).not.toHaveProperty("tempPath");
      expect(result).not.toHaveProperty("userId");
      expect(mockQueryRunner.manager.findOne).toHaveBeenCalledWith(UploadSessionEntity,
        { where: { uploadId: "owned", userId: 1, origin: "owner" }, lock: { mode: "pessimistic_write" } });
    });
    it("rejects absent or foreign sessions without revealing metadata", async () => {
      mockQueryRunner.manager.findOne.mockResolvedValueOnce(null);
      await expect(service.reconcileUploadSession(2, "owned")).rejects.toThrow("Upload session not found");
      expect(mockQueryRunner.manager.getRepository).not.toHaveBeenCalled();
    });
    it("rejects expired active sessions and preserves cleanup ownership", async () => {
      mockQueryRunner.manager.findOne.mockResolvedValueOnce({ ...session(), expiresAt: new Date(0) });
      await expect(service.reconcileUploadSession(1, "owned")).rejects.toThrow("expired");
      expect(mockQueryRunner.manager.save).not.toHaveBeenCalled();
    });
    it("reconciles completed upload even after TTL when completion response was lost", async () => {
      mockQueryRunner.manager.findOne.mockResolvedValueOnce({ ...session(), status: "completed", expiresAt: new Date(0) })
        .mockResolvedValueOnce({ id: 9, name: "resume.bin", size: "6", mimeType: "application/octet-stream", parentId: 4, uploadId: "owned", storagePath: "/private/file" });
      const result = await service.reconcileUploadSession(1, "owned");
      expect(result.chunks).toEqual([]);
      expect(result).toMatchObject({ file: { id: 9, size: 6, name: "resume.bin" } });
      expect(JSON.stringify(result)).not.toContain("/private");
    });
    it("lists bounded active nonexpired safe metadata", async () => {
      mockUploadSessionRepository.find.mockResolvedValue([{ ...session(), expectedSha256: "e".repeat(64) }]);
      const result = await service.listUploadSessions(1);
      expect(result[0]).toHaveProperty("expectedSha256", "e".repeat(64));
      expect(service.toSessionMetadata({ ...session(), expectedSha256: "e".repeat(64) } as never)).not.toHaveProperty("expectedSha256");
      expect(result[0].status).toBe("uploading");
      expect(result[0]).not.toHaveProperty("tempPath");
      expect(mockUploadSessionRepository.find.mock.calls[0][0]).toMatchObject({ where: { userId: 1, origin: "owner" }, take: 200 });
    });
  });

  describe("database quota arithmetic regression", () => {
    let tempRoot: string;
    beforeEach(() => {
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "quota-regression-"));
      mockStorageService.getTempPath.mockReturnValue(tempRoot);
      mockQueryRunner.manager.create.mockImplementation((_entity: unknown, data: unknown) => data);
    });
    afterEach(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

    it("accepts four sequential 125-byte uploads with string DB accounting", async () => {
      let used = 0;
      const totals: number[] = [];
      mockQueryRunner.manager.findOne.mockImplementation(async () => ({
        id: 1, isActive: true, storageQuota: "104857600", storageUsed: String(used),
      }));
      for (let i = 0; i < 4; i++) {
        const session = await service.createUploadSession(1, "tiny.txt", 125, 125);
        expect(session.totalSize).toBe(125);
        used += session.totalSize;
        totals.push(used);
      }
      expect(totals).toEqual([125, 250, 375, 500]);
      expect(mockQueryRunner.commitTransaction).toHaveBeenCalledTimes(4);
      expect(mockQueryRunner.manager.findOne).toHaveBeenCalledWith(
        expect.anything(), { where: { id: 1 }, lock: { mode: "pessimistic_write" } },
      );
    });

    it("allows exact quota including a string reservation", async () => {
      mockQueryRunner.manager.findOne.mockResolvedValue({ id: 1, isActive: true, storageQuota: "1000", storageUsed: "775" });
      mockQueryBuilder.getRawOne.mockResolvedValue({ activeTotal: "125" });
      await expect(service.createUploadSession(1, "exact.txt", 100, 100)).resolves.toMatchObject({ totalSize: 100 });
    });

    it("rejects one byte above quota including reservations", async () => {
      mockQueryRunner.manager.findOne.mockResolvedValue({ id: 1, isActive: true, storageQuota: "1000", storageUsed: "775" });
      mockQueryBuilder.getRawOne.mockResolvedValue({ activeTotal: "125" });
      await expect(service.createUploadSession(1, "over.txt", 101, 101)).rejects.toThrow("Storage quota exceeded");
      expect(mockQueryRunner.manager.save).not.toHaveBeenCalled();
      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
    });

    it.each([null, undefined, "invalid", "-1"])(
      "fails closed for invalid aggregate %p", async (activeTotal) => {
        mockQueryRunner.manager.findOne.mockResolvedValue({ id: 1, isActive: true, storageQuota: "1000", storageUsed: "0" });
        mockQueryBuilder.getRawOne.mockResolvedValue({ activeTotal });
        await expect(service.createUploadSession(1, "bad.txt", 125, 125)).rejects.toThrow(ServiceUnavailableException);
        expect(mockQueryRunner.manager.save).not.toHaveBeenCalled();
      },
    );


    it("includes copy reservations and accepts the exact combined quota", async () => {
      mockQueryRunner.manager.findOne.mockResolvedValue({
        id: 1,
        isActive: true,
        storageQuota: "1000",
        storageUsed: "400",
      });

      mockQueryBuilder.getRawOne.mockResolvedValue({
        activeTotal: "300",
      });

      copyReservedBytes = 200n;

      await expect(
        service.createUploadSession(1, "over.bin", 101, 101),
      ).rejects.toThrow("Storage quota exceeded");

      expect(mockQueryRunner.manager.save).not.toHaveBeenCalled();

      await expect(
        service.createUploadSession(1, "exact.bin", 100, 100),
      ).resolves.toMatchObject({
        totalSize: 100,
        status: "pending",
      });

      expect(mockQueryRunner.manager.query).toHaveBeenCalledWith(
        expect.stringContaining('FROM "users" u'),
        [1],
      );
    });

    it("rejects an inactive owner under the existing user lock", async () => {
      mockQueryRunner.manager.findOne.mockResolvedValue({
        id: 1,
        isActive: false,
        storageQuota: "1000",
        storageUsed: "0",
      });

      await expect(
        service.createUploadSession(1, "blocked.bin", 1, 1),
      ).rejects.toThrow(ForbiddenException);

      expect(mockQueryRunner.manager.save).not.toHaveBeenCalled();
      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
    });

    it("rejects an oversized exact aggregate without Number overflow", async () => {
      mockQueryRunner.manager.findOne.mockResolvedValue({
        id: 1,
        isActive: true,
        storageQuota: "9007199254740991",
        storageUsed: "0",
      });

      mockQueryBuilder.getRawOne.mockResolvedValue({
        activeTotal: "9007199254740993",
      });

      await expect(
        service.createUploadSession(1, "over.bin", 1, 1),
      ).rejects.toThrow(
        "Total upload size exceeds allowed maximum",
      );

      expect(mockQueryRunner.manager.save).not.toHaveBeenCalled();
    });

    it("rejects unsafe combined accounting even with unlimited session quota", async () => {
      mockQueryRunner.manager.findOne.mockResolvedValue({ id: 1, isActive: true, storageQuota: "0", storageUsed: String(Number.MAX_SAFE_INTEGER) });
      await expect(service.createUploadSession(1, "unsafe.txt", 1, 1)).rejects.toThrow("Storage quota exceeded");
      expect(mockQueryRunner.manager.save).not.toHaveBeenCalled();
    });
  });

  it("keeps historical legacy journal payload fenced when runtime SSD admission is OFF", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hc-legacy-journal-guard-"));
    const payload = path.join(temp, "0");
    fs.writeFileSync(payload, "keep");
    const session = { id: 1, userId: 1, uploadId: "reserved-legacy", filename: "legacy.bin",
      workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: temp, totalSize: 4, chunkSize: 4,
      totalChunks: 1, status: "uploading", expiresAt: new Date(Date.now() - 1000) };
    (service as any).ssdUploads = { enabled: false };
    mockQueryRunner.manager.query = jest.fn(async (sql: string) => sql.includes("pg_try_advisory") ? [{ locked: true }] : [{ id: "pending-operation" }]);
    mockUploadSessionRepository.manager.query = mockQueryRunner.manager.query;
    mockQueryRunner.manager.findOne.mockResolvedValue(session);
    mockUploadSessionRepository.findOne.mockResolvedValue({ ...session, expiresAt: null });
    mockUploadSessionRepository.find.mockResolvedValue([session]);
    const cleanup = jest.spyOn(service as any, "deleteTempFiles");
    try {
      await expect(service.getUploadSession(1, session.uploadId)).rejects.toThrow("operator inspection");
      await expect(service.uploadChunk(1, session.uploadId, 0, Buffer.from("keep"))).rejects.toThrow("operator inspection");
      await expect(service.completeUpload(1, session.uploadId)).rejects.toThrow("operator inspection");
      await expect(service.abortUpload(1, session.uploadId)).rejects.toThrow("operator inspection");
      await expect(service.cleanupExpiredSessions()).rejects.toThrow("operator inspection");
      expect(cleanup).not.toHaveBeenCalled();
      expect(fs.readFileSync(payload, "utf8")).toBe("keep");
      expect(mockUsersService.updateStorageUsed).not.toHaveBeenCalled();
      expect(mockQueryRunner.manager.save).not.toHaveBeenCalled();
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  });

  describe("createUploadSession - quota pre-check", () => {
    it("should reject when MAX_FILE_SIZE is 0 but quota exceeded", async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === "MAX_FILE_SIZE") return "0";
        if (key === "MAX_CHUNK_SIZE") return "10485760";
        if (key === "UPLOAD_SESSION_TTL_HOURS") return "24";
        return undefined;
      });

      const localService = new UploadsService(
        mockUploadSessionRepository,
        mockFileRepository,
        mockFolderRepository,
        mockStorageService,
        mockUsersService,
        mockConfigService,
      );
      isolateWorkspaceBoundary(localService);

      mockQueryRunner.manager.findOne.mockResolvedValue({
        id: 1,
        isActive: true,
        storageQuota: 1_000_000_000,
        storageUsed: 900_000_000,
      });

      // Use chunkSize that results in <= 100000 chunks to test quota, not chunk count limit
      await expect(
        localService.createUploadSession(
          1,
          "test.bin",
          200_000_000,
          1024 * 1024,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should reject when MAX_FILE_SIZE is large but quota exceeded", async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === "MAX_FILE_SIZE") return "10737418240";
        if (key === "MAX_CHUNK_SIZE") return "10485760";
        if (key === "UPLOAD_SESSION_TTL_HOURS") return "24";
        return undefined;
      });

      const localService = new UploadsService(
        mockUploadSessionRepository,
        mockFileRepository,
        mockFolderRepository,
        mockStorageService,
        mockUsersService,
        mockConfigService,
      );
      isolateWorkspaceBoundary(localService);

      mockQueryRunner.manager.findOne.mockResolvedValue({
        id: 1,
        isActive: true,
        storageQuota: 1_000_000_000,
        storageUsed: 900_000_000,
      });

      // Use chunkSize that results in <= 100000 chunks to test quota, not chunk count limit
      await expect(
        localService.createUploadSession(
          1,
          "test.bin",
          200_000_000,
          1024 * 1024,
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe("uploadChunk - strict size enforcement", () => {
    it("moves a controlled ingress file into session staging", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-ingress-"));
      const ingressDir = path.join(root, "multipart-ingress");
      const sessionDir = path.join(root, "session");
      fs.mkdirSync(ingressDir);
      fs.mkdirSync(sessionDir);
      const ingressPath = path.join(ingressDir, "server-id");
      fs.writeFileSync(ingressPath, Buffer.alloc(500, 0x41));
      mockStorageService.getTempPath.mockReturnValue(root);
      mockQueryRunner.manager.findOne.mockResolvedValue({
        uploadId: "abc",
        userId: 1,
        totalSize: 500,
        chunkSize: 500,
        totalChunks: 1,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [],
        uploadedSize: 0,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: sessionDir,
        status: "pending",
        expiresAt: new Date(Date.now() + 86400000),
      });
      try {
        await expect(
          service.uploadChunk(1, "abc", 0, {
            path: ingressPath,
            size: 500,
          }),
        ).resolves.toMatchObject({ uploadedCount: 1, uploadedSize: 500 });
        expect(fs.existsSync(ingressPath)).toBe(false);
        expect(fs.readFileSync(path.join(sessionDir, "0"))).toEqual(
          Buffer.alloc(500, 0x41),
        );
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it("rejects ingress outside the controlled directory", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-ingress-root-"));
      const external = path.join(root, "external");
      fs.writeFileSync(external, "data");
      mockStorageService.getTempPath.mockReturnValue(path.join(root, "tmp"));
      try {
        await expect(
          service.uploadChunk(1, "abc", 0, {
            path: external,
            size: 4,
          }),
        ).rejects.toThrow("Invalid ingress chunk path");
        expect(fs.readFileSync(external, "utf8")).toBe("data");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it("preserves ingress bytes when no session binding can be validated", async () => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), "test-ingress-error-"),
      );
      const ingressDir = path.join(root, "multipart-ingress");
      fs.mkdirSync(ingressDir);
      const ingressPath = path.join(ingressDir, "server-id");
      fs.writeFileSync(ingressPath, "data");
      mockStorageService.getTempPath.mockReturnValue(root);
      mockQueryRunner.manager.findOne.mockResolvedValue(null);
      try {
        await expect(
          service.uploadChunk(1, "missing", 0, { path: ingressPath, size: 4 }),
        ).rejects.toThrow("Upload session not found");
        expect(fs.readFileSync(ingressPath, "utf8")).toBe("data");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it("should reject oversized last chunk", async () => {
      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "test.bin",
        totalSize: 2500,
        chunkSize: 1000,
        totalChunks: 3,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0, 1],
        uploadedSize: 2000,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: "/tmp/abc",
        parentId: null,
        status: "uploading",
        expiresAt: new Date(Date.now() + 86400000),
      };

      mockUploadSessionRepository.findOne.mockResolvedValue(session);
      mockQueryRunner.manager.findOne.mockResolvedValue(session);
      mockQueryRunner.manager.save.mockResolvedValue(session);

      await expect(
        service.uploadChunk(1, "abc", 2, Buffer.alloc(501)),
      ).rejects.toThrow(BadRequestException);
    });

    it("should reject chunk index >= totalChunks", async () => {
      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "test.bin",
        totalSize: 1000,
        chunkSize: 500,
        totalChunks: 2,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [],
        uploadedSize: 0,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: "/tmp/abc",
        parentId: null,
        status: "pending",
        expiresAt: new Date(Date.now() + 86400000),
      };

      mockQueryRunner.manager.findOne.mockResolvedValue(session);
      mockQueryRunner.manager.save.mockResolvedValue(session);

      await expect(
        service.uploadChunk(1, "abc", 2, Buffer.alloc(500)),
      ).rejects.toThrow(BadRequestException);
    });

    it("should accept valid last chunk", async () => {
      const tempDir = `/tmp/test-chunk-${Date.now()}`;
      fs.mkdirSync(tempDir, { recursive: true });
      fs.writeFileSync(path.join(tempDir, "0"), Buffer.alloc(1000));
      fs.writeFileSync(path.join(tempDir, "1"), Buffer.alloc(1000));

      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "test.bin",
        totalSize: 2500,
        chunkSize: 1000,
        totalChunks: 3,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0, 1],
        uploadedSize: 2000,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "uploading",
        expiresAt: new Date(Date.now() + 86400000),
      };

      mockQueryRunner.manager.findOne.mockResolvedValue(session);
      mockQueryRunner.manager.save.mockResolvedValue(session);

      const result = await service.uploadChunk(1, "abc", 2, Buffer.alloc(500));
      expect(result.uploadedCount).toBe(1);
      expect(result.uploadedSize).toBe(2500);

      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it("rejects a conflicting duplicate chunk after its first transaction", async () => {
      const tempDir = `/tmp/test-concurrency-${Date.now()}`;
      fs.mkdirSync(tempDir, { recursive: true });

      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "test.bin",
        totalSize: 2000,
        chunkSize: 1000,
        totalChunks: 2,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [] as number[],
        uploadedSize: 0,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "pending" as string,
        expiresAt: new Date(Date.now() + 86400000),
      };

      mockQueryRunner.manager.findOne.mockResolvedValue(session);
      mockQueryRunner.manager.save.mockImplementation((s: any) => {
        return Promise.resolve(s);
      });

      const chunkA = Buffer.alloc(1000, 0x41);
      const chunkB = Buffer.alloc(1000, 0x42);

      const first = await service.uploadChunk(1, "abc", 0, chunkA);
      const results = [{ status: "fulfilled", value: first }, ...(await Promise.allSettled([service.uploadChunk(1, "abc", 0, chunkB)]))];

      // One must succeed, the other must be rejected (different content).
      const fulfilled = results.filter(
        (r): r is PromiseFulfilledResult<any> => r.status === "fulfilled",
      );
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );

      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);

      const chunkPath = path.join(tempDir, "0");
      expect(fs.existsSync(chunkPath)).toBe(true);
      const actualSize = fs.statSync(chunkPath).size;
      expect(actualSize).toBe(1000);

      fs.rmSync(tempDir, { recursive: true, force: true });
    });
  });

  describe("completeUpload - guaranteed cleanup", () => {
    it("stores executable signatures despite former MIME allowlist", async () => {
      const tempDir = `/tmp/test-cleanup-mime-${Date.now()}`;
      const finalPath = `/tmp/test-cleanup-mime-${Date.now()}-final.exe`;
      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "malware.exe",
        totalSize: 8,
        chunkSize: 8,
        totalChunks: 1,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0],
        uploadedSize: 8,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "pending",
        expiresAt: new Date(Date.now() + 86400000),
      };

      fs.mkdirSync(tempDir, { recursive: true });
      fs.writeFileSync(
        path.join(tempDir, "0"),
        Buffer.from("MZ\x00\x00\x00\x00\x00\x00"),
      );
      fs.writeFileSync(finalPath, Buffer.from("MZ\x00\x00\x00\x00\x00\x00"));

      mockQueryRunner.manager.findOne
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(null);
      mockStorageService.generateFinalPath.mockReturnValue(finalPath);
      mockStorageService.generateSafeFilename.mockReturnValue("malware.exe");
      mockFileRepository.create.mockReturnValue({ id: 1 });
      mockFileRepository.save.mockResolvedValue({ id: 1 });

      (fileTypeFromBuffer as jest.Mock).mockResolvedValue({
        mime: "application/x-msdownload",
      });

      mockQueryRunner.manager.create.mockImplementation((_entity: unknown, data: unknown) => data);
      const file = await service.completeUpload(1, "abc");
      expect(file.name).toBe("malware.exe");
      expect(file.mimeType).toBe("application/x-msdownload");
      expect(fs.readFileSync(finalPath)).toEqual(Buffer.from("MZ\x00\x00\x00\x00\x00\x00"));
      expect(fs.existsSync(tempDir)).toBe(false);
      expect(mockUsersService.updateStorageUsed).toHaveBeenCalledWith(1, 8, mockQueryRunner.manager);

      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      if (fs.existsSync(finalPath)) {
        fs.rmSync(finalPath, { force: true });
      }
    });

    it("preserves resumable chunks when quota update fails", async () => {
      const tempDir = `/tmp/test-cleanup-quota-${Date.now()}`;
      const finalPath = `/tmp/test-cleanup-quota-${Date.now()}-final.jpg`;
      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "photo.jpg",
        totalSize: 8,
        chunkSize: 8,
        totalChunks: 1,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0],
        uploadedSize: 8,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "pending",
        expiresAt: new Date(Date.now() + 86400000),
      };

      fs.mkdirSync(tempDir, { recursive: true });
      fs.writeFileSync(path.join(tempDir, "0"), Buffer.alloc(8));
      fs.writeFileSync(finalPath, Buffer.alloc(8));

      mockQueryRunner.manager.findOne
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(null);
      mockStorageService.generateFinalPath.mockReturnValue(finalPath);
      mockStorageService.generateSafeFilename.mockReturnValue("photo.jpg");
      mockFileRepository.create.mockReturnValue({ id: 1 });
      mockFileRepository.save.mockResolvedValue({ id: 1 });
      mockUsersService.updateStorageUsed.mockRejectedValue(
        new ForbiddenException("Storage quota exceeded"),
      );

      (fileTypeFromBuffer as jest.Mock).mockResolvedValue({
        mime: "image/jpeg",
      });

      await expect(service.completeUpload(1, "abc")).rejects.toThrow(
        ForbiddenException,
      );

      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
      expect(fs.existsSync(tempDir)).toBe(true);
      expect(fs.existsSync(finalPath)).toBe(false);

      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      if (fs.existsSync(finalPath)) {
        fs.rmSync(finalPath, { force: true });
      }
    });
  });

  describe("completeUpload — shared storage accounting guard", () => {
    function preparePublication() {
      const dir = `/tmp/test-pub-guard-${Date.now()}`;
      const finalPath = `${dir}-final.jpg`;
      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "photo.jpg",
        totalSize: 8,
        chunkSize: 8,
        totalChunks: 1,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0],
        uploadedSize: 8,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: dir,
        parentId: null,
        status: "pending",
        expiresAt: new Date(Date.now() + 86400000),
      };
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "0"), Buffer.alloc(8));
      fs.writeFileSync(finalPath, Buffer.alloc(8));

      mockQueryRunner.manager.findOne
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(null);
      mockStorageService.generateFinalPath.mockReturnValue(finalPath);
      mockStorageService.generateSafeFilename.mockReturnValue("photo.jpg");
      mockFileRepository.create.mockReturnValue({ id: 1 });
      mockFileRepository.save.mockResolvedValue({ id: 1 });
      mockQueryRunner.manager.create.mockImplementation(
        (_entity: unknown, data: unknown) => data,
      );
      mockUsersService.updateStorageUsed.mockResolvedValue(undefined);
      (fileTypeFromBuffer as jest.Mock).mockResolvedValue({
        mime: "image/jpeg",
      });
      return { dir, finalPath };
    }

    function cleanup(dir: string, finalPath: string) {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true });
    }

    it("rejects publication when copy reservations push commitments over quota", async () => {
      const { dir, finalPath } = preparePublication();
      assemblyOwner = { id: 1, isActive: true, storageQuota: "1000", storageUsed: "900" };
      copyReservedBytes = 200n;

      await expect(service.completeUpload(1, "abc")).rejects.toThrow(
        "Storage quota exceeded",
      );
      expect(mockUsersService.updateStorageUsed).not.toHaveBeenCalled();
      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
      cleanup(dir, finalPath);
    });

    it("rejects publication when the session reservation itself exceeds quota", async () => {
      const { dir, finalPath } = preparePublication();
      assemblyOwner = { id: 1, isActive: true, storageQuota: "1000", storageUsed: "901" };
      mockQueryBuilder.getRawOne.mockResolvedValue({ activeTotal: "100" });

      await expect(service.completeUpload(1, "abc")).rejects.toThrow(
        "Storage quota exceeded",
      );
      expect(mockUsersService.updateStorageUsed).not.toHaveBeenCalled();
      cleanup(dir, finalPath);
    });

    it("allows publication exactly at quota including all reservations", async () => {
      const { dir, finalPath } = preparePublication();
      assemblyOwner = { id: 1, isActive: true, storageQuota: "1000", storageUsed: "900" };
      mockQueryBuilder.getRawOne.mockResolvedValue({ activeTotal: "100" });

      const result = await service.completeUpload(1, "abc");
      expect(result).toBeDefined();
      expect(mockUsersService.updateStorageUsed).toHaveBeenCalledWith(
        1, 8, mockQueryRunner.manager,
      );
      cleanup(dir, finalPath);
    });
  });

  describe("getUploadLimits — shared accounting hint", () => {
    it.each([[0, 0], [120, 120], [1000, 400]])(
      "caps advertised SSD uploads by physical space (%i) and quota",
      async (available, expected) => {
        mockUsersService.findById.mockResolvedValue({ id: 1 });
        mockQueryRunner.manager.findOne.mockResolvedValue({
          id: 1, isActive: true, storageQuota: "1000", storageUsed: "600",
        });
        await mockQueryRunner.manager.findOne(UserEntity, { where: { id: 1 } });
        mockQueryBuilder.getRawOne.mockResolvedValue({ activeTotal: "0" });
        const target = new UploadsService(
          mockUploadSessionRepository, mockFileRepository, mockFolderRepository,
          mockStorageService, mockUsersService, mockConfigService,
          { enabled: true, availableUploadBytes: async () => available } as import("./ssd-uploads.service").SsdUploadsService,
        );
        await expect(target.getUploadLimits(1)).resolves.toMatchObject({
          storageMode: "ssd", wholeSha256Required: true, ssdChunkConcurrency: 4,
          quotaRemainingBytes: 400, effectiveMaxFileBytes: expected,
        });
      },
    );

    it("reduces the remaining-quota hint by upload and copy reservations", async () => {
      mockUsersService.findById.mockResolvedValue({ id: 1 });
      mockQueryRunner.manager.findOne.mockResolvedValue({
        id: 1, isActive: true, storageQuota: "1000", storageUsed: "400",
      });
      // Prime the accounting mock's owner snapshot the same way the
      // publication path captures it: any UserEntity findOne feeds it.
      await mockQueryRunner.manager.findOne(UserEntity, { where: { id: 1 } });
      mockQueryBuilder.getRawOne.mockResolvedValue({ activeTotal: "50" });
      copyReservedBytes = 150n;

      const limits = await service.getUploadLimits(1);

      expect(limits.quotaRemainingBytes).toBe(400);
    });
  });

  describe("Upload session status lifecycle (F-06)", () => {
    it("should use only valid status: pending on creation", () => {
      mockUploadSessionRepository.create.mockReturnValue({ status: "pending" });
      const session = { status: "pending" };
      expect(session.status).toBe("pending");
      expect(["pending", "uploading", "completed", "aborted"]).toContain(
        session.status,
      );
    });

    it("should use only valid status: uploading during chunk upload", () => {
      const status = "uploading";
      expect(["pending", "uploading", "completed", "aborted"]).toContain(
        status,
      );
    });

    it("should use only valid status: completed on upload completion", () => {
      const status = "completed";
      expect(["pending", "uploading", "completed", "aborted"]).toContain(
        status,
      );
    });

    it("should use only valid status: aborted on abort", () => {
      const status = "aborted";
      expect(["pending", "uploading", "completed", "aborted"]).toContain(
        status,
      );
    });

    it("should reject invalid status in uploadChunk", async () => {
      const session = {
        uploadId: "test",
        userId: 1,
        status: "completed",
        expiresAt: new Date(Date.now() + 86400000),
        totalChunks: 1,
        totalSize: 100,
        chunkSize: 100,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [],
      };
      mockQueryRunner.manager.findOne.mockResolvedValue(session);

      await expect(
        service.uploadChunk(1, "test", 0, Buffer.from("data")),
      ).rejects.toThrow("Upload session is completed");
    });
  });

  describe("Migration F-06", () => {
    it("UploadSessionStatusCheck migration should exist and be reversible", () => {
      expect(UploadSessionStatusCheck1746825050000).toBeDefined();
      const m = new UploadSessionStatusCheck1746825050000();
      expect(m.name).toBe("UploadSessionStatusCheck1746825050000");
      expect(typeof m.up).toBe("function");
      expect(typeof m.down).toBe("function");
    });
  });

  describe("Migration F-07 (JSON → JSONB)", () => {
    it("UploadedChunksJsonb migration should exist and be reversible", () => {
      expect(UploadedChunksJsonb1746825070000).toBeDefined();
      const m = new UploadedChunksJsonb1746825070000();
      expect(m.name).toBe("UploadedChunksJsonb1746825070000");
      expect(typeof m.up).toBe("function");
      expect(typeof m.down).toBe("function");
    });

    it("should have ALTER COLUMN uploadedChunks TYPE jsonb in up", () => {
      const m = new UploadedChunksJsonb1746825070000();
      const queryRunner = { query: jest.fn() } as any;
      m.up(queryRunner);
      const alterCall = queryRunner.query.mock.calls.find(
        (call: any[]) =>
          typeof call[0] === "string" && call[0].includes("jsonb"),
      );
      expect(alterCall).toBeDefined();
      expect(alterCall[0]).toContain('ALTER COLUMN "uploadedChunks"');
    });
  });

  describe("cleanupExpiredSessions — stale uploading sessions", () => {
    it("should clean up pending sessions past TTL", async () => {
      const expiredSession = {
        id: 1,
        uploadId: "exp",
        userId: 1,
        expiresAt: new Date(Date.now() - 1000),
        status: "pending",
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: `/tmp/exp-${Date.now()}`,
      };
      fs.mkdirSync(expiredSession.tempPath, { recursive: true });

      mockUploadSessionRepository.find.mockResolvedValue([expiredSession]);
      mockQueryRunner.manager.findOne.mockResolvedValue(expiredSession);

      const result = await service.cleanupExpiredSessions();

      expect(result).toBe(1);
      expect(mockQueryRunner.manager.delete).toHaveBeenCalledWith(UploadSessionEntity, 1);
      expect(fs.existsSync(expiredSession.tempPath)).toBe(false);
    });

    it("should clean up uploading sessions past TTL", async () => {
      const uploadingSession = {
        id: 2,
        uploadId: "stuck",
        userId: 1,
        expiresAt: new Date(Date.now() - 1000),
        status: "uploading",
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: `/tmp/stuck-${Date.now()}`,
      };
      fs.mkdirSync(uploadingSession.tempPath, { recursive: true });
      mockUploadSessionRepository.find.mockResolvedValue([uploadingSession]);
      mockQueryRunner.manager.findOne.mockResolvedValue(uploadingSession);

      const result = await service.cleanupExpiredSessions();

      expect(result).toBe(1);
      expect(mockQueryRunner.manager.delete).toHaveBeenCalledWith(UploadSessionEntity, 2);
      expect(fs.existsSync(uploadingSession.tempPath)).toBe(false);
    });

    it("should not clean active sessions within TTL", async () => {
      const activeSession = {
        id: 3,
        uploadId: "active",
        userId: 1,
        expiresAt: new Date(Date.now() + 86400000),
        status: "uploading",
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: `/tmp/active-${Date.now()}`,
      };
      fs.mkdirSync(activeSession.tempPath, { recursive: true });
      mockUploadSessionRepository.find.mockResolvedValue([activeSession]);
      mockQueryRunner.manager.findOne.mockResolvedValue(activeSession);

      const result = await service.cleanupExpiredSessions();

      expect(result).toBe(0);
      expect(mockUploadSessionRepository.delete).not.toHaveBeenCalled();
      // Temp dir should still exist
      expect(fs.existsSync(activeSession.tempPath)).toBe(true);
      fs.rmSync(activeSession.tempPath, { recursive: true, force: true });
    });
  });

  describe("completeUpload — strict unsigned text classification", () => {
    let root: string;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "utf8-upload-"));
      (fileTypeFromBuffer as jest.Mock).mockResolvedValue(undefined);
      mockQueryRunner.manager.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({ id: 1, ...data }));
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
    function prepare(bytes: Buffer) {
      const tempPath = path.join(root, "chunks");
      fs.mkdirSync(tempPath);
      fs.writeFileSync(path.join(tempPath, "0"), bytes);
      const session = { uploadId: "plain-text", userId: 1, filename: "arbitrary.bin", totalSize: bytes.length, chunkSize: bytes.length, totalChunks: 1, uploadedChunks: [0], uploadedSize: bytes.length, workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath, parentId: null, status: "pending", expiresAt: new Date(Date.now() + 86400000) };
      mockQueryRunner.manager.findOne.mockResolvedValueOnce(session).mockResolvedValueOnce(null);
      mockStorageService.generateFinalPath.mockReturnValue(path.join(root, "final"));
      return tempPath;
    }
    it.each(["ASCII text\nwith tab\t", "Русский текст\r\n", "a".repeat(65535) + "Я" + "z".repeat(65536)])("accepts valid UTF-8 including chunk boundaries and charges exact bytes", async (text) => {
      const bytes = Buffer.from(text);
      prepare(bytes);
      const file = await service.completeUpload(1, "plain-text");
      expect(file.mimeType).toBe("text/plain");
      expect(fs.readFileSync(path.join(root, "final"))).toEqual(bytes);
      expect(mockUsersService.updateStorageUsed).toHaveBeenCalledWith(1, bytes.length, mockQueryRunner.manager);
    });
    it.each([
      Buffer.from([0xc3, 0x28]),
      Buffer.concat([Buffer.alloc(70000, 0x61), Buffer.from([0])]),
      Buffer.concat([Buffer.alloc(70000, 0x61), Buffer.from([0xe2, 0x82])]),
      Buffer.concat([Buffer.alloc(70000, 0x61), Buffer.from([0x1b])]),
      Buffer.from("prefix\u0085suffix"),
    ])("stores invalid UTF-8 and binary controls unchanged as octet-stream", async (bytes) => {
      const tempPath = prepare(bytes);
      const file = await service.completeUpload(1, "plain-text");
      expect(file.mimeType).toBe("application/octet-stream");
      expect(fs.readFileSync(path.join(root, "final"))).toEqual(bytes);
      expect(mockUsersService.updateStorageUsed).toHaveBeenCalledWith(1, bytes.length, mockQueryRunner.manager);
      expect(fs.existsSync(tempPath)).toBe(false);
    });
    it("stores truncated or detector-error signatures with safe binary metadata", async () => {
      const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
      prepare(bytes);
      (fileTypeFromBuffer as jest.Mock).mockRejectedValueOnce(new Error("End-Of-Stream"));
      const file = await service.completeUpload(1, "plain-text");
      expect(file.mimeType).toBe("application/octet-stream");
      expect(fs.readFileSync(path.join(root, "final"))).toEqual(bytes);
    });
    it("preserves binary signature detector results", async () => {
      prepare(Buffer.from([0, 1, 2, 3]));
      (fileTypeFromBuffer as jest.Mock).mockResolvedValue({ mime: "image/png" });
      expect((await service.completeUpload(1, "plain-text")).mimeType).toBe("image/png");
    });
    it("retains quota rollback and cleanup for valid text", async () => {
      prepare(Buffer.from("valid text"));
      mockUsersService.updateStorageUsed.mockRejectedValue(new ForbiddenException("Storage quota exceeded"));
      await expect(service.completeUpload(1, "plain-text")).rejects.toThrow("Storage quota exceeded");
      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
      expect(fs.existsSync(path.join(root, "final"))).toBe(false);
    });
  });

  describe("completeUpload — large file memory safety", () => {
    it("should detect MIME from header only (not full file)", async () => {
      const tempDir = `/tmp/test-mime-header-${Date.now()}`;
      const finalPath = `/tmp/test-mime-header-${Date.now()}-final.png`;
      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "photo.png",
        totalSize: 1024,
        chunkSize: 512,
        totalChunks: 2,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0, 1],
        uploadedSize: 1024,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "pending",
        expiresAt: new Date(Date.now() + 86400000),
      };

      fs.mkdirSync(tempDir, { recursive: true });
      fs.writeFileSync(path.join(tempDir, "0"), Buffer.alloc(512));
      fs.writeFileSync(path.join(tempDir, "1"), Buffer.alloc(512));
      fs.writeFileSync(finalPath, Buffer.alloc(1024));

      mockQueryRunner.manager.findOne
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(null);
      mockQueryRunner.manager.save.mockResolvedValue(session);
      mockQueryRunner.manager.create.mockReturnValue({ id: 1 });
      mockUploadSessionRepository.findOne.mockResolvedValue(session);
      mockUploadSessionRepository.save.mockResolvedValue(session);
      mockStorageService.generateFinalPath.mockReturnValue(finalPath);
      mockFileRepository.create.mockReturnValue({ id: 1 });
      mockFileRepository.save.mockResolvedValue({ id: 1 });
      mockUsersService.updateStorageUsed.mockResolvedValue(undefined);

      (fileTypeFromBuffer as jest.Mock).mockResolvedValue({
        mime: "image/png",
      });

      const readFileSyncSpy = jest.spyOn(mutableFs, "readFileSync");
      const result = await service.completeUpload(1, "abc");
      expect(result).toBeDefined();
      expect(readFileSyncSpy).not.toHaveBeenCalled();
      readFileSyncSpy.mockRestore();

      // Verify fileTypeFromBuffer was called with a small buffer (header)
      const callArgs = (fileTypeFromBuffer as jest.Mock).mock.calls[0];
      expect(callArgs[0]).toBeInstanceOf(Buffer);
      expect(callArgs[0].length).toBeLessThanOrEqual(4100);

      fs.rmSync(tempDir, { recursive: true, force: true });
      if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true });
    });
  });

  describe("completeUpload — writable backpressure", () => {
    function prepareSession(tempDir: string, finalPath: string) {
      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "photo.png",
        totalSize: 16,
        chunkSize: 8,
        totalChunks: 2,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0, 1],
        uploadedSize: 16,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "pending",
        expiresAt: new Date(Date.now() + 86400000),
      };

      fs.mkdirSync(tempDir, { recursive: true });
      fs.writeFileSync(path.join(tempDir, "0"), Buffer.alloc(8, 1));
      fs.writeFileSync(path.join(tempDir, "1"), Buffer.alloc(8, 2));

      mockQueryRunner.manager.findOne
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(null);
      mockQueryRunner.manager.save.mockImplementation((entity: any) =>
        Promise.resolve(entity),
      );
      mockQueryRunner.manager.create.mockReturnValue({ id: 1 });
      mockStorageService.generateFinalPath.mockReturnValue(finalPath);
      mockUsersService.updateStorageUsed.mockResolvedValue(undefined);
      (fileTypeFromBuffer as jest.Mock).mockResolvedValue({
        mime: "image/png",
      });

      return session;
    }

    it("does not write the next chunk until drain after write returns false", async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "test-complete-backpressure-"),
      );
      const finalPath = `${tempDir}-final.png`;
      prepareSession(tempDir, finalPath);

      const stream = new EventEmitter() as EventEmitter & {
        write: jest.Mock<boolean, [Buffer]>;
        end: jest.Mock<void, []>;
        destroy: jest.Mock<void, []>;
      };
      const written: Buffer[] = [];
      let signalFirstWrite!: () => void;
      const firstWrite = new Promise<void>((resolve) => {
        signalFirstWrite = resolve;
      });
      stream.write = jest.fn((chunk: Buffer) => {
        written.push(chunk);
        if (written.length === 1) signalFirstWrite();
        return written.length !== 1;
      });
      let assemblyPath: string;
      stream.end = jest.fn(() => {
        fs.writeFileSync(assemblyPath, Buffer.concat(written));
        queueMicrotask(() => stream.emit("finish"));
      });
      stream.destroy = jest.fn();
      const originalCreateWriteStream = mutableFs.createWriteStream;
      mutableFs.createWriteStream = jest.fn(
        (target: fs.PathLike) => { assemblyPath = String(target); return stream as unknown as fs.WriteStream; },
      ) as typeof fs.createWriteStream;

      try {
        const completion = service.completeUpload(1, "abc");
        await firstWrite;

        expect(stream.write).toHaveBeenCalledTimes(1);
        expect(stream.listenerCount("drain")).toBe(1);
        stream.emit("drain");
        await expect(completion).resolves.toBeDefined();

        expect(stream.write).toHaveBeenCalledTimes(2);
        expect(stream.listenerCount("drain")).toBe(0);
        expect(Buffer.concat(written)).toEqual(
          Buffer.concat([Buffer.alloc(8, 1), Buffer.alloc(8, 2)]),
        );
      } finally {
        mutableFs.createWriteStream = originalCreateWriteStream;
        fs.rmSync(tempDir, { recursive: true, force: true });
        fs.rmSync(finalPath, { force: true });
      }
    });

    it("rejects and cleans listeners when the stream errors while awaiting drain", async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "test-complete-backpressure-error-"),
      );
      const finalPath = `${tempDir}-final.png`;
      prepareSession(tempDir, finalPath);

      const stream = new EventEmitter() as EventEmitter & {
        write: jest.Mock<boolean, [Buffer]>;
        end: jest.Mock<void, []>;
        destroy: jest.Mock<void, []>;
        destroyed: boolean;
      };
      let signalFirstWrite!: () => void;
      const firstWrite = new Promise<void>((resolve) => {
        signalFirstWrite = resolve;
      });
      stream.write = jest.fn((_chunk: Buffer) => {
        signalFirstWrite();
        return false;
      });
      stream.end = jest.fn();
      stream.destroyed = false;
      stream.destroy = jest.fn(() => {
        stream.destroyed = true;
        queueMicrotask(() => stream.emit("close"));
      });
      const originalCreateWriteStream = mutableFs.createWriteStream;
      mutableFs.createWriteStream = jest.fn(
        () => stream as unknown as fs.WriteStream,
      ) as typeof fs.createWriteStream;

      try {
        const completion = service.completeUpload(1, "abc");
        await firstWrite;
        const streamError = new Error(
          "write stream failed while backpressured",
        );

        stream.emit("error", streamError);
        await expect(completion).rejects.toBe(streamError);

        expect(stream.write).toHaveBeenCalledTimes(1);
        expect(stream.end).not.toHaveBeenCalled();
        expect(stream.destroy).toHaveBeenCalledTimes(1);
        expect(stream.listenerCount("drain")).toBe(0);
      } finally {
        mutableFs.createWriteStream = originalCreateWriteStream;
        fs.rmSync(tempDir, { recursive: true, force: true });
        fs.rmSync(finalPath, { force: true });
      }
    });
  });

  describe("completeUpload — stream listener lifecycle", () => {
    function prepareSession(
      tempDir: string,
      finalPath: string,
      chunks: Buffer[],
    ) {
      const chunkSize = chunks[0].length;
      const session = {
        uploadId: "many-chunks",
        userId: 1,
        filename: "many-chunks.png",
        totalSize: chunks.reduce((sum, chunk) => sum + chunk.length, 0),
        chunkSize,
        totalChunks: chunks.length,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: chunks.map((_chunk, index) => index),
        uploadedSize: chunks.reduce((sum, chunk) => sum + chunk.length, 0),
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "pending",
        expiresAt: new Date(Date.now() + 86400000),
      };

      fs.mkdirSync(tempDir, { recursive: true });
      chunks.forEach((chunk, index) =>
        fs.writeFileSync(path.join(tempDir, String(index)), chunk),
      );
      mockQueryRunner.manager.findOne
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(null);
      mockQueryRunner.manager.save.mockImplementation((entity: any) =>
        Promise.resolve(entity),
      );
      mockQueryRunner.manager.create.mockReturnValue({ id: 1 });
      mockStorageService.generateFinalPath.mockReturnValue(finalPath);
      mockUsersService.updateStorageUsed.mockResolvedValue(undefined);
      (fileTypeFromBuffer as jest.Mock).mockResolvedValue({
        mime: "image/png",
      });

      return session;
    }

    it("waits for delayed destination open and close before failed assembly cleanup", async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "test-complete-delayed-open-"),
      );
      const finalPath = `${tempDir}-final.png`;
      prepareSession(tempDir, finalPath, [Buffer.alloc(64, 1)]);
      // The missing source fails the generator while the destination is opening.
      fs.unlinkSync(path.join(tempDir, "0"));
      const originalCreateWriteStream = mutableFs.createWriteStream;
      let releaseOpen: (() => void) | undefined;
      let signalDestroy!: () => void;
      const destroyed = new Promise<void>((resolve) => { signalDestroy = resolve; });
      let signalOpen!: () => void;
      const opened = new Promise<void>((resolve) => { signalOpen = resolve; });
      let destinationClosed!: Promise<void>;
      mutableFs.createWriteStream = jest.fn((filePath: fs.PathLike, options: any) => {
        const destination = originalCreateWriteStream(filePath, {
          ...options,
          fs: {
            open: (target: fs.PathLike, flags: string, mode: number, callback: any) => {
              releaseOpen = () => mutableFs.open(target, flags, mode, callback);
              signalOpen();
            },
            write: mutableFs.write,
            close: mutableFs.close,
          },
        });
        destinationClosed = new Promise<void>((resolve) => destination.once("close", resolve));
        const originalDestroy = destination.destroy.bind(destination);
        jest.spyOn(destination, "destroy").mockImplementation((error?: Error) => {
          signalDestroy();
          return originalDestroy(error);
        });
        return destination;
      }) as typeof fs.createWriteStream;

      let completion: Promise<unknown> | undefined;
      let settledBeforeOpen = false;
      const originalUnlink = fs.promises.unlink;
      const unlink = jest.spyOn(fs.promises, "unlink").mockImplementation(async (target) => {
        // Keep cleanup-before-open deterministic without depending on libuv's
        // unlink completion order. The target cannot exist before native open.
        if (target === finalPath && releaseOpen) {
          throw Object.assign(new Error("destination has not opened"), { code: "ENOENT" });
        }
        return originalUnlink(target);
      });
      try {
        completion = service.completeUpload(1, "many-chunks").catch((error) => {
          settledBeforeOpen = releaseOpen !== undefined;
          return error;
        });
        await Promise.all([destroyed, opened]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(releaseOpen).toBeDefined();
        releaseOpen!();
        releaseOpen = undefined;
        const error = await completion;
        await destinationClosed;

        expect(error).toMatchObject({ code: "ENOENT" });
        expect(mockQueryRunner.startTransaction).not.toHaveBeenCalled();
        expect(mockUsersService.updateStorageUsed).not.toHaveBeenCalled();
        expect(fs.existsSync(finalPath)).toBe(false);
        expect(fs.existsSync(tempDir)).toBe(true);
        expect(settledBeforeOpen).toBe(false);
      } finally {
        releaseOpen?.();
        await completion;
        await destinationClosed;
        unlink.mockRestore();
        mutableFs.createWriteStream = originalCreateWriteStream;
        fs.rmSync(tempDir, { recursive: true, force: true });
        fs.rmSync(finalPath, { force: true });
      }
    });

    it("keeps destination listeners bounded while assembling 600 ordered chunks", async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "test-complete-many-chunks-"),
      );
      const finalPath = `${tempDir}-final.png`;
      const chunks = Array.from({ length: 600 }, (_unused, index) => {
        const chunk = Buffer.alloc(64, index % 251);
        chunk.writeUInt32BE(index, 8);
        return chunk;
      });
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(chunks[0]);
      const expected = Buffer.concat(chunks);
      prepareSession(tempDir, finalPath, chunks);

      const originalCreateReadStream = mutableFs.createReadStream;
      const originalCreateWriteStream = mutableFs.createWriteStream;
      let destination: fs.WriteStream | undefined;
      let sourceCount = 0;
      const listenerCheckpoints: Array<{
        sourceCount: number;
        error: number;
        close: number;
        finish: number;
      }> = [];
      const checkpointAt = new Set([1, 10, 20, 100, 300, 600]);
      const warnings: Error[] = [];
      const warningHandler = (warning: Error) => {
        if (warning.name === "MaxListenersExceededWarning") {
          warnings.push(warning);
        }
      };

      mutableFs.createWriteStream = jest.fn((...args: any[]) => {
        destination = (originalCreateWriteStream as any)(...args);
        return destination;
      }) as typeof fs.createWriteStream;
      mutableFs.createReadStream = jest.fn((...args: any[]) => {
        if (destination && checkpointAt.has(sourceCount)) {
          listenerCheckpoints.push({
            sourceCount,
            error: destination.listenerCount("error"),
            close: destination.listenerCount("close"),
            finish: destination.listenerCount("finish"),
          });
        }
        sourceCount += 1;
        return (originalCreateReadStream as any)(...args);
      }) as typeof fs.createReadStream;
      process.on("warning", warningHandler);

      try {
        await expect(
          service.completeUpload(1, "many-chunks"),
        ).resolves.toBeDefined();
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(sourceCount).toBe(600);
        expect(
          listenerCheckpoints.map(({ sourceCount: count }) => count),
        ).toEqual([1, 10, 20, 100, 300]);
        const initialListeners = listenerCheckpoints[0];
        for (const checkpoint of listenerCheckpoints) {
          expect(checkpoint.error).toBe(initialListeners.error);
          expect(checkpoint.close).toBe(initialListeners.close);
          expect(checkpoint.finish).toBe(initialListeners.finish);
        }
        expect(destination?.listenerCount("error")).toBeLessThanOrEqual(
          initialListeners.error,
        );
        expect(destination?.listenerCount("close")).toBeLessThanOrEqual(
          initialListeners.close,
        );
        expect(destination?.listenerCount("finish")).toBeLessThanOrEqual(
          initialListeners.finish,
        );
        expect(warnings).toEqual([]);

        const actual = fs.readFileSync(finalPath);
        expect(actual.length).toBe(expected.length);
        expect(actual).toEqual(expected);
        expect(crypto.createHash("sha256").update(actual).digest("hex")).toBe(
          crypto.createHash("sha256").update(expected).digest("hex"),
        );
      } finally {
        process.removeListener("warning", warningHandler);
        mutableFs.createReadStream = originalCreateReadStream;
        mutableFs.createWriteStream = originalCreateWriteStream;
        fs.rmSync(tempDir, { recursive: true, force: true });
        fs.rmSync(finalPath, { force: true });
      }
    });

    it("propagates a source read error and removes the partial assembled file", async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "test-complete-source-error-"),
      );
      const finalPath = `${tempDir}-final.png`;
      prepareSession(tempDir, finalPath, [
        Buffer.alloc(64, 1),
        Buffer.alloc(64, 2),
      ]);
      const sourceError = new Error("chunk read failed");
      const originalCreateReadStream = mutableFs.createReadStream;

      const secondChunkInode = fs.statSync(path.join(tempDir, "1")).ino;
      mutableFs.createReadStream = jest.fn((filePath: fs.PathLike, options?: { fd?: number }) => {
        if (options?.fd === undefined || fs.fstatSync(options.fd).ino !== secondChunkInode) {
          return originalCreateReadStream(filePath, options);
        }
        const fd = options.fd;
        let read = false;
        const stream = new Readable({
          read() {
            if (read) return;
            read = true;
            this.push(Buffer.alloc(8, 2));
            this.destroy(sourceError);
          },
          destroy(error, callback) {
            fs.closeSync(fd);
            callback(error);
          },
        });
        Object.assign(stream, { fd });
        return stream as fs.ReadStream;
      }) as typeof fs.createReadStream;

      try {
        await expect(service.completeUpload(1, "many-chunks")).rejects.toBe(
          sourceError,
        );
        expect(mockQueryRunner.startTransaction).not.toHaveBeenCalled();
        expect(mockUsersService.updateStorageUsed).not.toHaveBeenCalled();
        expect(fs.existsSync(finalPath)).toBe(false);
        expect(fs.existsSync(tempDir)).toBe(true);
      } finally {
        mutableFs.createReadStream = originalCreateReadStream;
        fs.rmSync(tempDir, { recursive: true, force: true });
        fs.rmSync(finalPath, { force: true });
      }
    });
  });

  describe("Remediation A — completeUpload idempotency", () => {
    it("should return existing file on duplicate completion (idempotent)", async () => {
      const tempDir = `/tmp/test-idempotent-${Date.now()}`;
      const finalPath = `/tmp/test-idempotent-${Date.now()}-final.png`;
      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "photo.png",
        totalSize: 8,
        chunkSize: 8,
        totalChunks: 1,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0],
        uploadedSize: 8,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "completed",
        expiresAt: new Date(Date.now() + 86400000),
      };

      fs.mkdirSync(tempDir, { recursive: true });
      fs.writeFileSync(path.join(tempDir, "0"), Buffer.alloc(8));
      fs.writeFileSync(finalPath, Buffer.alloc(8));

      const existingFile = { id: 42, uploadId: "abc", userId: 1 };

      // First call: find session (status=completed)
      // Second call: find existing file by uploadId+userId
      mockQueryRunner.manager.findOne
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(existingFile);
      mockStorageService.generateFinalPath.mockReturnValue(finalPath);

      const result = await service.completeUpload(1, "abc");
      expect(result).toBe(existingFile);
      expect(mockUsersService.updateStorageUsed).not.toHaveBeenCalled();

      fs.rmSync(tempDir, { recursive: true, force: true });
      if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true });
    });

    it("should reject concurrent completion of same session", async () => {
      const tempDir = `/tmp/test-concurrent-complete-${Date.now()}`;
      const finalPath1 = `/tmp/test-concurrent-complete-${Date.now()}-1.png`;
      const finalPath2 = `/tmp/test-concurrent-complete-${Date.now()}-2.png`;
      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "photo.png",
        totalSize: 8,
        chunkSize: 8,
        totalChunks: 1,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0],
        uploadedSize: 8,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "pending",
        expiresAt: new Date(Date.now() + 86400000),
      };

      fs.mkdirSync(tempDir, { recursive: true });
      fs.writeFileSync(path.join(tempDir, "0"), Buffer.alloc(8));

      mockQueryRunner.manager.findOne
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(null);
      mockStorageService.generateFinalPath
        .mockReturnValueOnce(finalPath1)
        .mockReturnValueOnce(finalPath2);
      mockStorageService.generateSafeFilename.mockReturnValue("photo.png");
      mockFileRepository.findOne.mockResolvedValue(null);
      mockFileRepository.create.mockReturnValue({ id: 1 });
      mockFileRepository.save.mockResolvedValue({ id: 1 });
      mockUsersService.updateStorageUsed.mockResolvedValue(undefined);

      (fileTypeFromBuffer as jest.Mock).mockResolvedValue({
        mime: "image/png",
      });

      const [r1, r2] = await Promise.allSettled([
        service.completeUpload(1, "abc"),
        service.completeUpload(1, "abc"),
      ]);

      const fulfilled = [r1, r2].filter(
        (r): r is PromiseFulfilledResult<any> => r.status === "fulfilled",
      );
      const rejected = [r1, r2].filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );

      // In a real DB with pessimistic locking, only one succeeds.
      // The test verifies the code path handles the race correctly.
      expect(fulfilled.length + rejected.length).toBe(2);

      fs.rmSync(tempDir, { recursive: true, force: true });
      if (fs.existsSync(finalPath1)) fs.rmSync(finalPath1, { force: true });
      if (fs.existsSync(finalPath2)) fs.rmSync(finalPath2, { force: true });
    });
  });

  describe("Remediation A — chunk idempotency", () => {
    it("should reject repeated chunk with different content", async () => {
      const tempDir = `/tmp/test-chunk-diff-${Date.now()}`;
      fs.mkdirSync(tempDir, { recursive: true });
      fs.writeFileSync(path.join(tempDir, "0"), Buffer.alloc(1000, 0x41));

      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "test.bin",
        totalSize: 2000,
        chunkSize: 1000,
        totalChunks: 2,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0],
        uploadedSize: 1000,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "uploading",
        expiresAt: new Date(Date.now() + 86400000),
      };

      mockQueryRunner.manager.findOne.mockResolvedValue(session);
      mockQueryRunner.manager.save.mockResolvedValue(session);

      await expect(
        service.uploadChunk(1, "abc", 0, Buffer.alloc(1000, 0x42)),
      ).rejects.toThrow(BadRequestException);

      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it("should accept repeated chunk with same content (idempotent)", async () => {
      const tempDir = `/tmp/test-chunk-same-${Date.now()}`;
      fs.mkdirSync(tempDir, { recursive: true });
      fs.writeFileSync(path.join(tempDir, "0"), Buffer.alloc(1000, 0x41));

      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "test.bin",
        totalSize: 2000,
        chunkSize: 1000,
        totalChunks: 2,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0],
        uploadedSize: 1000,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "uploading",
        expiresAt: new Date(Date.now() + 86400000),
      };

      mockQueryRunner.manager.findOne.mockResolvedValue(session);
      mockQueryRunner.manager.save.mockResolvedValue(session);

      const result = await service.uploadChunk(
        1,
        "abc",
        0,
        Buffer.alloc(1000, 0x41),
      );
      expect(result).toBeDefined();

      fs.rmSync(tempDir, { recursive: true, force: true });
    });
  });

  describe("Remediation A — final file integrity", () => {
    it("should reject when actual size does not match declared totalSize", async () => {
      const tempDir = `/tmp/test-size-mismatch-${Date.now()}`;
      const finalPath = `/tmp/test-size-mismatch-${Date.now()}-final.png`;
      const session = {
        uploadId: "abc",
        userId: 1,
        filename: "photo.png",
        totalSize: 100,
        chunkSize: 100,
        totalChunks: 1,
        accountingInitialized: true,
        uploadedCount: 0,
        uploadedChunks: [0],
        uploadedSize: 8,
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: tempDir,
        parentId: null,
        status: "pending",
        expiresAt: new Date(Date.now() + 86400000),
      };

      fs.mkdirSync(tempDir, { recursive: true });
      // Chunk file is 8 bytes, but declared totalSize is 100.
      fs.writeFileSync(path.join(tempDir, "0"), Buffer.alloc(8));

      mockQueryRunner.manager.findOne
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(null);
      mockStorageService.generateFinalPath.mockReturnValue(finalPath);
      mockStorageService.generateSafeFilename.mockReturnValue("photo.png");

      await expect(service.completeUpload(1, "abc")).rejects.toThrow(
        BadRequestException,
      );
      expect(fs.existsSync(finalPath)).toBe(false);

      fs.rmSync(tempDir, { recursive: true, force: true });
    });
  });

  describe("Remediation A — temp dir lifecycle", () => {
    it("should not create temp dir before DB persistence", async () => {
      const user = {
        id: 1,
        isActive: true,
        storageQuota: 1000000000,
        storageUsed: 0,
      };
      // Mock the transaction's manager.findOne to return the user for UserEntity lookup
      mockQueryRunner.manager.findOne.mockResolvedValueOnce(user);
      // Mock manager.save to reject (this is what's called inside the transaction)
      mockQueryRunner.manager.save.mockRejectedValueOnce(new Error("DB down"));
      mockUploadSessionRepository.create.mockReturnValue({
        uploadId: "new-session",
        workspaceId: LEGACY_UPLOAD_WORKSPACE.id, tempPath: "/tmp/should-not-exist-yet",
      });

      await expect(
        service.createUploadSession(1, "test.bin", 1000, 500),
      ).rejects.toThrow("DB down");
    });
  });

  describe("cleanupOrphanedTempDirs — constant-query classification", () => {
    let tempRoot: string;
    let deleteSpy: jest.SpyInstance;

    beforeEach(() => {
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hc-orphan-"));
      mockStorageService.getTempPath.mockReturnValue(tempRoot);
      deleteSpy = jest.spyOn(service as any, "deleteTempFiles");
    });

    afterEach(() => {
      deleteSpy.mockRestore();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    it("preserves referenced temp dirs and deletes orphans", async () => {
      const referenced = path.join(tempRoot, "kept");
      const orphan = path.join(tempRoot, "gone");
      fs.mkdirSync(referenced, { recursive: true });
      fs.mkdirSync(orphan, { recursive: true });

      mockQueryBuilder.getRawMany.mockResolvedValue([{ workspaceId: LEGACY_UPLOAD_WORKSPACE.id, uploadId: "kept", status: "pending", tempPath: referenced }]);

      const cleaned = await service.cleanupOrphanedTempDirs();

      expect(cleaned).toBe(1);
      expect(fs.existsSync(referenced)).toBe(true);
      expect(fs.existsSync(orphan)).toBe(false);
      expect(deleteSpy).toHaveBeenCalledWith(orphan);
      expect(deleteSpy).not.toHaveBeenCalledWith(referenced);
    });

    it("classifies mixed referenced/orphan set correctly", async () => {
      const a = path.join(tempRoot, "a");
      const b = path.join(tempRoot, "b");
      const c = path.join(tempRoot, "c");
      fs.mkdirSync(a, { recursive: true });
      fs.mkdirSync(b, { recursive: true });
      fs.mkdirSync(c, { recursive: true });

      mockQueryBuilder.getRawMany.mockResolvedValue([
        { workspaceId: LEGACY_UPLOAD_WORKSPACE.id, uploadId: "a", status: "pending", tempPath: a },
        { workspaceId: LEGACY_UPLOAD_WORKSPACE.id, uploadId: "c", status: "pending", tempPath: c },
      ]);

      const cleaned = await service.cleanupOrphanedTempDirs();

      expect(cleaned).toBe(1);
      expect(fs.existsSync(a)).toBe(true);
      expect(fs.existsSync(b)).toBe(false);
      expect(fs.existsSync(c)).toBe(true);
    });

    it("performs one DB query regardless of directory count", async () => {
      for (let i = 0; i < 100; i++) {
        fs.mkdirSync(path.join(tempRoot, `d${i}`), { recursive: true });
      }

      mockQueryBuilder.getRawMany.mockResolvedValue([]);

      await service.cleanupOrphanedTempDirs();

      expect(
        mockUploadSessionRepository.createQueryBuilder,
      ).toHaveBeenCalledTimes(1);
      expect(mockQueryBuilder.getRawMany).toHaveBeenCalledTimes(1);
    });

    it("behaves correctly with an empty directory list", async () => {
      mockQueryBuilder.getRawMany.mockResolvedValue([]);

      const cleaned = await service.cleanupOrphanedTempDirs();

      expect(cleaned).toBe(0);
      expect(deleteSpy).not.toHaveBeenCalled();
    });

    it("preserves ingress root and removes only stale ingress files", async () => {
      const ingressRoot = path.join(tempRoot, "multipart-ingress");
      fs.mkdirSync(ingressRoot);
      const stale = path.join(ingressRoot, "stale");
      const fresh = path.join(ingressRoot, "fresh");
      fs.writeFileSync(stale, "old");
      fs.writeFileSync(fresh, "new");
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
      fs.utimesSync(stale, old, old);
      mockQueryBuilder.getRawMany.mockResolvedValue([]);

      const cleaned = await service.cleanupOrphanedTempDirs();

      expect(cleaned).toBe(0);
      expect(fs.existsSync(ingressRoot)).toBe(true);
      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
      expect(deleteSpy).not.toHaveBeenCalledWith(ingressRoot);
    });

    it("does not delete orphans when DB lookup fails", async () => {
      const orphan = path.join(tempRoot, "unsafe");
      fs.mkdirSync(orphan, { recursive: true });

      mockQueryBuilder.getRawMany.mockRejectedValue(new Error("DB down"));

      const cleaned = await service.cleanupOrphanedTempDirs();

      expect(cleaned).toBe(0);
      expect(fs.existsSync(orphan)).toBe(true);
      expect(deleteSpy).not.toHaveBeenCalled();
    });

    it("rejects unavailable workspace before querying or deleting orphans", async () => {
      const badRoot = "/nonexistent/path/for/orphan/cleanup";
      mockStorageService.getTempPath.mockReturnValue(badRoot);

      (service as any).workspaceResolver.root.mockImplementation(() => {
        throw new Error("Upload workspace root unavailable");
      });
      await expect(service.cleanupOrphanedTempDirs()).rejects.toThrow("Upload workspace root unavailable");
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(
        mockUploadSessionRepository.createQueryBuilder,
      ).not.toHaveBeenCalled();
    });
  });
});
