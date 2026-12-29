import { storageTelemetry } from "../diagnostics/storage-telemetry";
import * as fs from "node:fs";
import { strict as assert } from "node:assert";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { SsdUploadsService } from "./ssd-uploads.service";
import { UploadSessionEntity } from "../entities/upload-session.entity";
import { UploadChunkEntity } from "../entities/upload-chunk.entity";
import { UploadWorkspaceEntity, SSD_UPLOAD_WORKSPACE, LEGACY_UPLOAD_WORKSPACE_ID } from "../entities/upload-workspace.entity";
import { UserEntity } from "../entities/user.entity";
import { FileEntity } from "../entities/file.entity";
import { SsdCrossFsFinalizer } from "./ssd-cross-fs-finalizer";
import { SsdFinalizationRecovery } from "./ssd-finalization-recovery";

const mutableFs = jest.requireActual<typeof import("node:fs")>("node:fs");
// Portable service orchestration only. Native confinement/flock are verified by
// Linux Docker suites; this boundary exercises real bounded file I/O on scratch.
jest.mock("./prepared-ssd-workspace", () => ({
  PreparedSsdWorkspace: class {
    constructor(private readonly storage: any) {}
    root() { return this.storage.getPreparedSsdRoot(); }
    resolve(session: any) {
      if (session.workspaceId !== SSD_UPLOAD_WORKSPACE.id || session.tempPath !== path.join(this.root(), session.uploadId)) throw new Error("Invalid SSD binding");
      return session.tempPath;
    }
    filesystem() { return this.storage.boundary; }
    ingress() { return path.join(this.root(), "multipart-ingress"); }
    close = jest.fn();
  },
}));

describe("SSD upload service portable API orchestration", () => {
  let root: string, hdd: string;
  let db: any, storage: any, store: any, manager: any;
  let service: SsdUploadsService;
  let sessions: UploadSessionEntity[];
  let chunks: any[];
  let inTransaction: boolean;
  let reserved: boolean;
  let free: bigint;
  let quota: number;
  let ownerActive: boolean;
  let updateAdmission: boolean | null;
  let manualPaused: boolean;
  let copyReservedBytes: bigint;
  const bytes = Buffer.from("whole-file durable content");
  const expectedSha256 = createHash("sha256").update(bytes).digest("hex");
  const configuration = (values: Record<string, unknown> = {}) => ({ get: (key: string) => ({ UPLOAD_SSD_ENABLED: "true", MAX_CHUNK_SIZE: "128", ...values })[key] });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-ssd-service-"));
    hdd = fs.mkdtempSync(path.join(os.tmpdir(), "hc-hdd-service-"));
    updateAdmission = true; manualPaused = false;
    sessions = []; chunks = []; inTransaction = false; reserved = false; free = 1000000n; quota = 1000000; ownerActive = true; copyReservedBytes = 0n;
    const sessionRepository = {
      create: jest.fn((data: any) => ({ origin: "owner", ...data, id: sessions.length + 1, createdAt: new Date() })),
      save: jest.fn(async (session: UploadSessionEntity) => { if (!sessions.includes(session)) sessions.push(session); return session; }),
      findOneBy: jest.fn(async (criteria: any) => sessions.find((session) => Object.entries(criteria).every(([key, value]) => session[key as keyof UploadSessionEntity] === value)) ?? null),
      findOneByOrFail: jest.fn(async ({ id }: any) => sessions.find((session) => session.id === id)),
      update: jest.fn(async ({ id }: any, values: any) => Object.assign(sessions.find((session) => session.id === id)!, values)),
      find: jest.fn(async () => sessions),
    };
    const chunkRepository = {
      findOneBy: jest.fn(async ({ sessionId, chunkIndex }: any) => chunks.find((chunk) => chunk.sessionId === sessionId && chunk.chunkIndex === chunkIndex) ?? null),
      insert: jest.fn(async (chunk: any) => { chunks.push(chunk); }),
      find: jest.fn(async ({ where }: any) => chunks.filter((chunk) => chunk.sessionId === where.sessionId)),
      delete: jest.fn(async ({ sessionId, chunkIndex }: any) => { chunks = chunks.filter((chunk) => chunk.sessionId !== sessionId || chunk.chunkIndex !== chunkIndex); }),
    };
    const repository = (entity: any) => entity === UploadSessionEntity ? sessionRepository : entity === UploadChunkEntity ? chunkRepository : entity === UploadWorkspaceEntity ? { findOneBy: jest.fn(async () => SSD_UPLOAD_WORKSPACE) } : { findOneBy: jest.fn(async () => null) };
    const query = jest.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes("SELECT manual_paused")) return [{ manual_paused: manualPaused }];
      if (sql.includes("pg_try_advisory_xact_lock_shared")) {
        if (!inTransaction) throw new Error("Admission lock requested outside a transaction");
        return updateAdmission === null ? [] : [{ acquired: updateAdmission }];
      }
      if (sql.includes("current_setting")) return [{ fsync: "on", pages: "on" }];
      if (sql.includes("SET LOCAL")) return [];
      if (sql.includes("remaining")) return [{ remaining: sessions.filter((session) => session.status !== "aborted").reduce((sum, session) => sum + session.totalSize - session.uploadedSize, 0), hdd: sessions.filter((session) => session.status !== "aborted").reduce((sum, session) => sum + session.totalSize, 0) }];
      if (sql.includes('FROM "users" u')) {
        const active = sessions
          .filter((session) =>
            ["pending", "uploading"].includes(session.status),
          )
          .reduce((sum, session) => sum + BigInt(session.totalSize), 0n);

        return [{
          id: params?.[0] ?? 7,
          isActive: ownerActive,
          quota: String(quota),
          used: "0",
          uploadBytes: String(active),
          copyBytes: String(copyReservedBytes),
          activeCopyCount: copyReservedBytes > 0n ? "1" : "0",
          invalidUploads: "0",
          invalidCopies: "0",
        }];
      }
      if (sql.includes('AS "hasData"')) return [{ hasData: reserved || chunks.some(c => c.sessionId === params?.[0]) }];
      if (sql.includes("ssd_finalization_operations")) return reserved ? [{ id: "existing-reservation" }] : [];
      return [];
    });
    manager = {
      query, getRepository: repository,
      findOne: jest.fn(async (entity: any, options: any) => entity === UserEntity ? { id: options.where.id, isActive: ownerActive, storageQuota: quota, storageUsed: 0 } : sessionRepository.findOneBy(options.where)),
      create: jest.fn((_entity: any, data: any) => sessionRepository.create(data)),
      save: sessionRepository.save,
    };
    db = { query, manager, getRepository: repository, transaction: jest.fn(async (isolationOrCallback: any, callback?: any) => {
      const work = typeof isolationOrCallback === "function"
        ? isolationOrCallback
        : callback;
      inTransaction = true;
      try { return await work(manager); }
      finally { inTransaction = false; }
    }) };
    const io = (callback: (...args: any[]) => any) => jest.fn((...args: any[]) => { expect(inTransaction).toBe(false); return callback(...args); });
    const locked = new Map<number, string>();
    const close = mutableFs.closeSync.bind(mutableFs);
    jest.spyOn(mutableFs, "closeSync").mockImplementation(fd => { locked.delete(fd); close(fd); });
    storage = {
      getPreparedSsdRoot: jest.fn(() => root), getStoragePath: jest.fn(() => hdd),
      assertPreparedSsdPath: jest.fn((target: string) => { if (!(target === root || target.startsWith(root + path.sep))) throw new Error("Invalid path"); return target; }),
      boundary: {
        open: io((target, mode = "r") => fs.openSync(target, mode === "rw" ? "r+" : mode)),
        stat: io((target) => fs.lstatSync(target)),
        mkdir: jest.fn((target: string) => {
          if (!path.basename(target).startsWith("18dbe8ff-575a-8c11-b76e-")) assert.equal(inTransaction, false);
          fs.mkdirSync(target, { recursive: true, mode: 0o700 });
        }),
        sync: io((target) => { const fd = fs.openSync(target, "r"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }),
        rename: io((source, target) => fs.renameSync(source, target)),
        directory: jest.fn((target: string) => fs.openSync(target, "r")),
        lockShared: jest.fn(),
        lock: jest.fn(),
        lockDirectory: jest.fn((target: string, fd: number) => {
          if ([...locked.values()].includes(target)) throw Object.assign(new Error("lock busy"), { code: "EWOULDBLOCK" });
          locked.set(fd, target);
        }),
        removeOwned: io((target, fd) => { const actual = fs.lstatSync(target), owned = fs.fstatSync(fd); if (actual.ino !== owned.ino || actual.dev !== owned.dev) throw new Error("Identity changed"); fs.unlinkSync(target); }),
      },
    };
    store = {};
    jest.spyOn(mutableFs, "statfsSync").mockImplementation(() => ({ bavail: free, bsize: 1n }) as fs.BigIntStatsFs);
    service = new SsdUploadsService(db, storage, configuration() as any, store);
  });
  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(hdd, { recursive: true, force: true });
  });

  it("verifies the whole-file preflight with exactly one SHA-256 state across all chunks", async () => {
    const parts = [Buffer.alloc(1024 * 1024 + 17, 0x5a), Buffer.alloc(17, 0x7b)];
    const expected = createHash("sha256").update(Buffer.concat(parts)).digest("hex");
    for (const [index, data] of parts.entries()) fs.writeFileSync(path.join(root, `profile-${index}`), data, { mode: 0o600 });
    const crypto = jest.requireActual<typeof import("node:crypto")>("node:crypto");
    const create = jest.spyOn(crypto, "createHash");
    const session = { totalChunks: 2, totalSize: parts[0].length + parts[1].length, chunkSize: parts[0].length, expectedSha256: expected } as UploadSessionEntity;
    try {
      await service["verifySourceBeforeReservation"](session, index => fs.openSync(path.join(root, `profile-${index}`), "r"));
      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith("sha256");
      fs.writeFileSync(path.join(root, "profile-1"), Buffer.alloc(17, 0x7c));
      await expect(service["verifySourceBeforeReservation"](session, index => fs.openSync(path.join(root, `profile-${index}`), "r"))).rejects.toThrow("Whole-file checksum mismatch");
    } finally { create.mockRestore(); }
  });

  it("keeps finalization preflight at one MiB and bounds ordinary chunk digest to 256 KiB", async () => {
    const data = Buffer.alloc(2 * 1024 * 1024 + 17, 0x5a);
    const filename = path.join(root, "profile-synthetic");
    fs.writeFileSync(filename, data, { mode: 0o600 });
    const read = jest.spyOn(mutableFs, "read");
    const fd = fs.openSync(filename, "r");
    try {
      const expected = createHash("sha256").update(data).digest("hex");
      const whole = createHash("sha256");
      await service["hashChunk"](fd, data.length, whole, 1024 * 1024);
      expect(whole.digest("hex")).toBe(expected);
      expect(Math.max(...read.mock.calls.map(call => Number((call as unknown[])[3])))).toBe(1024 * 1024);
      read.mockClear();
      expect(await service["digest"](fd, data.length)).toBe(expected);
      expect(Math.max(...read.mock.calls.map(call => Number((call as unknown[])[3])))).toBe(256 * 1024);
    } finally {
      fs.closeSync(fd);
      read.mockRestore();
    }
  });
  it("defaults OFF without opening SSD, querying journals or starting recovery", async () => {
    service = new SsdUploadsService(db, storage, { get: () => undefined } as any, store);
    expect(service.enabled).toBe(false);
    await service.onModuleInit();
    await expect(service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256)).rejects.toThrow("disabled");
    expect(storage.getPreparedSsdRoot).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });
  it.each(["1", "yes", "", "TRUE"])("rejects ambiguous feature flag %s", (value) => {
    expect(() => new SsdUploadsService(db, storage, configuration({ UPLOAD_SSD_ENABLED: value }) as any, store)).toThrow("must be true or false");
  });
  it("requires whole SHA256 before any SSD admission or DB reservation", async () => {
    await expect(service.createUploadSession(7, "file.txt", bytes.length, bytes.length)).rejects.toThrow("whole-file SHA256");
    expect(storage.getPreparedSsdRoot).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });
  it("limits the pre-hash estimate by both volumes and rechecks on admission", async () => {
    const stat = jest.spyOn(mutableFs, "statfsSync");
    const space = (available: bigint) => ({ bavail: available, bsize: 1n }) as fs.BigIntStatsFs;
    stat.mockImplementationOnce(() => space(150n)).mockImplementationOnce(() => space(300n));
    await expect(service.availableUploadBytes()).resolves.toBe(22);
    stat.mockImplementationOnce(() => space(300n)).mockImplementationOnce(() => space(140n));
    await expect(service.availableUploadBytes()).resolves.toBe(12);
    free = 127n;
    await expect(service.availableUploadBytes()).resolves.toBe(0);
    await expect(service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256))
      .rejects.toThrow("capacity");
    expect(sessions).toHaveLength(0);
  });
  it("rejects a SHA256 with trailing newline before opening the filesystem", async () => {
    await expect(service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, `${expectedSha256}\n`)).rejects.toThrow("whole-file SHA256");
    expect(storage.getPreparedSsdRoot).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });
  it.each(["host", "manual"])("defers new SSD sessions during a %s pause without blocking existing chunks", async kind => {
    const active = await service.createUploadSession(
      7, "active.bin", bytes.length, bytes.length, undefined, expectedSha256,
    );
    updateAdmission = kind !== "host";
    manualPaused = kind === "manual";
    await expect(service.createUploadSession(
      7, "waiting.bin", bytes.length, bytes.length, undefined, expectedSha256,
    )).rejects.toMatchObject({
      status: 503,
      response: { code: manualPaused ? "UPLOAD_MAINTENANCE_PAUSED" : "SSD_UPLOAD_ADMISSION_PAUSED" },
    });

    expect(sessions).toEqual([active]);
    expect(storage.boundary.mkdir).toHaveBeenCalledTimes(1);
    await service.uploadChunk(7, active.uploadId, 0, bytes);
    expect(fs.readFileSync(path.join(active.tempPath, "0"))).toEqual(bytes);

    updateAdmission = true; manualPaused = false;
    await expect(service.createUploadSession(
      7, "waiting.bin", bytes.length, bytes.length, undefined, expectedSha256,
    )).resolves.toMatchObject({ status: "pending" });
    expect(sessions).toHaveLength(2);
  });

  it("refuses ambiguous update admission before saving a reservation or writing SSD data", async () => {
    updateAdmission = null;
    await expect(service.createUploadSession(
      7, "unknown.bin", bytes.length, bytes.length, undefined, expectedSha256,
    )).rejects.toMatchObject({
      status: 503,
      response: { code: "SSD_UPLOAD_ADMISSION_UNAVAILABLE" },
    });
    expect(sessions).toHaveLength(0);
    expect(storage.boundary.mkdir).not.toHaveBeenCalled();
  });

  it("also defers new legacy public reservations on an SSD ON host", async () => {
    updateAdmission = false;
    await expect(db.transaction((tx: any) => service.reserveLegacyCapacity(tx, bytes.length)))
      .rejects.toMatchObject({
        status: 503,
        response: { code: "SSD_UPLOAD_ADMISSION_PAUSED" },
      });
    expect(sessions).toHaveLength(0);
    expect(manager.query).toHaveBeenCalledTimes(1);
    expect(storage.boundary.mkdir).not.toHaveBeenCalled();
  });

  it("uses durable short transactions and keeps SSD chunks separate from legacy", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    expect(session.workspaceId).toBe(SSD_UPLOAD_WORKSPACE.id);
    expect(session.expectedSha256).toBe(expectedSha256);
    await service.uploadChunk(7, session.uploadId, 0, bytes);
    expect(fs.readFileSync(path.join(session.tempPath, "0"))).toEqual(bytes);
    expect(chunks).toEqual([{ sessionId: session.id, chunkIndex: 0, byteSize: bytes.length, sha256: expectedSha256 }]);
    expect(db.query).toHaveBeenCalledWith("SET LOCAL synchronous_commit=on");
    session.workspaceId = LEGACY_UPLOAD_WORKSPACE_ID;
    await expect(service.getUploadSession(7, session.uploadId)).rejects.toThrow("not found");
  });

  it("blocks SSD admission when a copy reservation exhausts quota", async () => {
    quota = bytes.length + 2;
    copyReservedBytes = 3n;

    await expect(
      service.createUploadSession(
        7,
        "blocked.bin",
        bytes.length,
        bytes.length,
        undefined,
        expectedSha256,
      ),
    ).rejects.toThrow("Storage quota exceeded");

    expect(sessions).toHaveLength(0);
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM "file_copy_operations"'),
      [7],
    );
  });

  it("accepts exact SSD quota including copy reservations", async () => {
    quota = bytes.length + 2;
    copyReservedBytes = 2n;

    const session = await service.createUploadSession(
      7,
      "exact.bin",
      bytes.length,
      bytes.length,
      undefined,
      expectedSha256,
    );

    expect(session.status).toBe("pending");
    expect(sessions).toHaveLength(1);
  });

  it("fails closed when SSD copy reservation accounting is unavailable", async () => {
    const original = manager.query.getMockImplementation();

    manager.query.mockImplementation((sql: string, ...args: unknown[]) => {
      if (sql.includes('FROM "file_copy_operations"')) {
        throw new Error("Copy reservation database unavailable");
      }
      return original(sql, ...args);
    });

    await expect(
      service.createUploadSession(
        7,
        "unavailable.bin",
        bytes.length,
        bytes.length,
        undefined,
        expectedSha256,
      ),
    ).rejects.toThrow("Copy reservation database unavailable");

    expect(sessions).toHaveLength(0);
  });


  it("rejects an inactive SSD owner without creating a reservation", async () => {
    ownerActive = false;

    await expect(service.createUploadSession(
      7, "blocked.bin", bytes.length, bytes.length,
      undefined, expectedSha256,
    )).rejects.toThrow("User not found");

    expect(sessions).toHaveLength(0);
    expect(storage.boundary.mkdir).not.toHaveBeenCalled();
  });

  it("rejects corrupt shared accounting before SSD reservation", async () => {
    const original = manager.query.getMockImplementation();

    manager.query.mockImplementation(async (
      sql: string,
      ...args: unknown[]
    ) => {
      const result = await original(sql, ...args);

      if (sql.includes('FROM "users" u')) {
        return [{ ...result[0], invalidUploads: "1" }];
      }

      return result;
    });

    await expect(service.createUploadSession(
      7, "corrupt.bin", bytes.length, bytes.length,
      undefined, expectedSha256,
    )).rejects.toMatchObject({
      status: 503,
      response: { code: "STORAGE_ACCOUNTING_UNAVAILABLE" },
    });

    expect(sessions).toHaveLength(0);
  });

  it("keeps the active upload limit independent from copy reservations", async () => {
    service = new SsdUploadsService(
      db,
      storage,
      configuration({ MAX_TOTAL_SIZE: String(bytes.length) }) as any,
      store,
    );

    copyReservedBytes = 100n;

    await expect(service.createUploadSession(
      7, "exact.bin", bytes.length, bytes.length,
      undefined, expectedSha256,
    )).resolves.toMatchObject({ status: "pending" });

    await expect(service.createUploadSession(
      7, "over.bin", 1, 1,
      undefined, expectedSha256,
    )).rejects.toThrow("Active upload limit exceeded");

    expect(sessions).toHaveLength(1);
  });

  it("reserves owner quota across active sessions", async () => {
    quota = bytes.length;
    await service.createUploadSession(7, "first.txt", bytes.length, bytes.length, undefined, expectedSha256);
    await expect(service.createUploadSession(7, "second.txt", bytes.length, bytes.length, undefined, expectedSha256)).rejects.toThrow("quota");
    expect(sessions).toHaveLength(1);
  });
  it("accepts a null parent as a root folder upload", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, null, expectedSha256);
    expect(session.parentId).toBeNull();
  });
  it("replays a cleaned committed upload and reconciles metadata during SSD outage without filesystem access", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    session.status = "completed";
    const file = { id: 91, userId: 7, uploadId: session.uploadId, name: "file.txt", size: bytes.length, mimeType: "text/plain", parentId: null };
    const originalRepository = db.getRepository;
    db.getRepository = jest.fn((entity) => entity === FileEntity ? { findOneBy: jest.fn(async () => file) } : originalRepository(entity));
    const originalQuery = db.query.getMockImplementation();
    db.query.mockImplementation(async (sql: string, ...args: any[]) => sql.includes("ssd_finalization_operations") ? [{ id: "cleaned-receipt" }] : originalQuery(sql, ...args));
    store.lookup = jest.fn(async () => ({ operation: { cleanupState: "cleaned", state: "committed" }, file }));
    storage.getPreparedSsdRoot.mockClear();
    storage.getPreparedSsdRoot.mockImplementation(() => { throw new Error("SSD missing"); });
    const transactions = db.transaction.mock.calls.length;
    expect(await service.completeUpload(7, session.uploadId)).toBe(file);
    expect(await service.completeUpload(7, session.uploadId)).toBe(file);
    expect(await service.reconcileUploadSession(7, session.uploadId)).toMatchObject({ status: "completed", file: { id: 91 }, chunks: [] });
    expect(storage.getPreparedSsdRoot).not.toHaveBeenCalled();
    expect(db.transaction).toHaveBeenCalledTimes(transactions);
    expect(store.lookup).toHaveBeenCalledTimes(2);
    await expect(service.completeUpload(8, session.uploadId)).rejects.toThrow("not found");
    expect(store.lookup).toHaveBeenCalledTimes(2);
  });
  it("rejects capacity pressure and kernel busy immediately", async () => {
    free = 0n;
    await expect(service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256)).rejects.toThrow("capacity");
    expect(db.transaction).not.toHaveBeenCalled();
    free = 1000000n;
    storage.boundary.lockShared.mockImplementation(() => { throw new Error("busy"); });
    await expect(service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256)).rejects.toThrow("busy");
    expect(storage.boundary.lockShared).toHaveBeenCalledTimes(2);
  });
  it("admits another authenticated owner while four parts of the first owner's file hold their lease", async () => {
    const session = await service.createUploadSession(7, "file.txt", 4 * bytes.length, bytes.length, undefined, expectedSha256);
    const other = await service.createUploadSession(8, "other.txt", bytes.length, bytes.length, undefined, expectedSha256);
    const caps = await Promise.all(Array.from({ length: 4 }, () => service.acquireIngress(7, session.uploadId)));
    try {
      await expect(service.acquireIngress(7, session.uploadId)).rejects.toThrow("busy");
      await expect(service.acquireIngress(8, session.uploadId)).rejects.toThrow("not found");
      const independent = await service.acquireIngress(8, other.uploadId);
      try {
        const accepted = await service.uploadChunk(8, other.uploadId, 0, bytes, independent);
        expect(accepted.uploadedCount).toBe(1);
        await expect(service.abortUpload(7, session.uploadId)).rejects.toThrow("busy");
      } finally { independent.release(); }
      await service.abortUpload(8, other.uploadId);
      expect(other.status).toBe("aborted"); expect(session.status).toBe("pending");
      caps[0].release(); const replacement = await service.acquireIngress(7, session.uploadId); replacement.release();
    } finally { caps.forEach(cap => cap.release()); }
    await service.abortUpload(7, session.uploadId); expect(session.status).toBe("aborted");
  });
  it("commits parallel parts and identical replays once without replacing trusted content", async () => {
    const whole = Buffer.concat([bytes, bytes]);
    const session = await service.createUploadSession(7, "file.txt", whole.length, bytes.length, undefined, createHash("sha256").update(whole).digest("hex"));
    const caps = await Promise.all(Array.from({ length: 3 }, () => service.acquireIngress(7, session.uploadId)));
    try {
      await Promise.all([
        service.uploadChunk(7, session.uploadId, 0, bytes, caps[0]),
        service.uploadChunk(7, session.uploadId, 1, bytes, caps[1]),
        service.uploadChunk(7, session.uploadId, 0, bytes, caps[2]),
      ]);
      expect(chunks).toHaveLength(2);
      expect(session.uploadedCount).toBe(2);
      expect(session.uploadedSize).toBe(whole.length);
      expect(fs.readFileSync(path.join(session.tempPath, "0"))).toEqual(bytes);
      expect(fs.readFileSync(path.join(session.tempPath, "1"))).toEqual(bytes);
    } finally { caps.forEach(cap => cap.release()); }
  });
  it("releases the commit lane and capability even if closing a committed part errors", async () => {
    const whole = Buffer.concat([bytes, bytes]);
    const session = await service.createUploadSession(7, "file.txt", whole.length, bytes.length, undefined, createHash("sha256").update(whole).digest("hex"));
    const first = await service.acquireIngress(7, session.uploadId);
    const second = await service.acquireIngress(7, session.uploadId);
    const close = jest.mocked(mutableFs.closeSync).getMockImplementation()!;
    let injected = false;
    jest.spyOn(mutableFs, "closeSync").mockImplementation((fd) => {
      const isPart = fs.fstatSync(fd).isFile() && fs.fstatSync(fd).size === bytes.length;
      close(fd);
      if (isPart && !injected) { injected = true; throw Error("synthetic close error"); }
    });
    try {
      await expect(service.uploadChunk(7, session.uploadId, 0, bytes, first)).rejects.toThrow("synthetic close error");
      first.release();
      const result = await Promise.race([
        service.uploadChunk(7, session.uploadId, 1, bytes, second),
        new Promise<never>((_, reject) => setTimeout(() => reject(Error("commit lane wedged")), 200)),
      ]);
      expect(result.uploadedCount).toBe(2);
      expect(chunks).toHaveLength(2);
    } finally { first.release(); second.release(); }
    const before = storage.boundary.lockShared.mock.calls.length;
    const final = await service.acquireIngress(7, session.uploadId);
    final.release();
    expect(storage.boundary.lockShared).toHaveBeenCalledTimes(before + 1);
  });
  it("falls back to a single ingress slot when extra multipart headroom is unavailable", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    free = 200n;
    const one = await service.acquireIngress(7, session.uploadId);
    try { await expect(service.acquireIngress(7, session.uploadId)).rejects.toThrow("busy"); }
    finally { one.release(); }
    const again = await service.acquireIngress(7, session.uploadId);
    again.release();
  });
  it("holds one ingress flock through multipart chunk handling and rejects reused capability", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    const capability = await service.acquireIngress(7, session.uploadId);
    const target = path.join(capability.destination, "request.chunk");
    fs.writeFileSync(target, bytes);
    const locks = storage.boundary.lockShared.mock.calls.length;
    await service.uploadChunk(7, session.uploadId, 0, { path: target, size: bytes.length }, capability);
    expect(storage.boundary.lockShared).toHaveBeenCalledTimes(locks);
    capability.release();
    await expect(service.uploadChunk(7, session.uploadId, 0, bytes, capability)).rejects.toThrow("ownership");
    expect(fs.readFileSync(path.join(session.tempPath, "0"))).toEqual(bytes);
  });
  it("deduplicates identical chunks and rejects a changed duplicate", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    const observed = jest.spyOn(storageTelemetry, "bytes");
    try {
    await service.uploadChunk(7, session.uploadId, 0, bytes);
    await service.uploadChunk(7, session.uploadId, 0, bytes);
    expect(chunks).toHaveLength(1);
    expect(session.uploadedCount).toBe(1);
    const changed = Buffer.from(bytes); changed[0] ^= 1;
    await expect(service.uploadChunk(7, session.uploadId, 0, changed)).rejects.toThrow("different content");
    expect(fs.readFileSync(path.join(session.tempPath, "0"))).toEqual(bytes);
    expect(observed.mock.calls).toEqual([["intake", bytes.length, expect.any(Number)]]);
    expect(storageTelemetry.snapshot().intakeProcessing?.last.durationMs).toBeGreaterThan(0);
    } finally { observed.mockRestore(); }
  });
  it("defers ingress release while hashing/commit continues after request teardown", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    const capability = await service.acquireIngress(7, session.uploadId);
    const target = path.join(capability.destination, "paused.chunk"); fs.writeFileSync(target, bytes);
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    let started!: () => void;
    const hashing = new Promise<void>((resolve) => { started = resolve; });
    const original = (service as any).digest.bind(service);
    jest.spyOn(service as any, "digest").mockImplementation(async (...args: any[]) => { started(); await paused; return original(...args); });
    const completion = service.uploadChunk(7, session.uploadId, 0, { path: target, size: bytes.length }, capability);
    await hashing;
    capability.release();
    expect((service as any).capabilities.has(capability)).toBe(true);
    await expect(service.uploadChunk(7, session.uploadId, 0, bytes, capability)).rejects.toThrow("ownership");
    resume();
    await completion;
    expect((service as any).capabilities.has(capability)).toBe(false);
    expect(session.uploadedCount).toBe(1);
  });
  it("refuses a database without fsync before creating SSD bytes or a session", async () => {
    const original = db.query.getMockImplementation();
    db.query.mockImplementation(async (sql: string, ...args: any[]) => sql.includes("current_setting") ? [{ fsync: "off", pages: "on" }] : original(sql, ...args));
    await expect(service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256)).rejects.toThrow("Durable database");
    expect(sessions).toHaveLength(0);
    expect(fs.readdirSync(root)).toEqual([]);
  });
  it("reserved finalization fences both chunks and cancellation", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    reserved = true;
    await expect(service.uploadChunk(7, session.uploadId, 0, bytes)).rejects.toThrow("reserved");
    await expect(service.abortUpload(7, session.uploadId)).rejects.toThrow("reserved");
    expect(session.status).toBe("pending");
  });
  it.each(["EWOULDBLOCK", "EAGAIN", "slot"])("maps finalizer %s contention to HTTP 503 without retrying", async (code) => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    await service.uploadChunk(7, session.uploadId, 0, bytes);
    const failure = code === "slot" ? new Error("Isolated finalizer is busy") : new Error("root pin failed", { cause: Object.assign(new Error("native lock busy"), { code }) });
    const finalize = jest.spyOn(SsdCrossFsFinalizer.prototype, "finalize").mockRejectedValue(failure);
    const failureResponse = await service.completeUpload(7, session.uploadId).catch(error => error);
    expect(failureResponse.getStatus()).toBe(503);
    expect(failureResponse.getResponse().code).toBe(code === "slot" ? "SSD_FINALIZATION_BUSY" : undefined);
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(session.status).toBe("uploading");
  });
  it("finishes an already stored upload when no new SSD bodies fit, but never when HDD headroom is exhausted", async () => {
    const session = await service.createUploadSession(7, "final.txt", bytes.length, bytes.length, undefined, expectedSha256);
    await service.uploadChunk(7, session.uploadId, 0, bytes);
    const finish = jest.spyOn(SsdCrossFsFinalizer.prototype, "finalize").mockResolvedValue({ id: 11 } as FileEntity);
    const lowStaging = jest.spyOn(mutableFs, "statfsSync");
    lowStaging.mockImplementation(target => ({ bavail: target === root ? 0n : 100000n, bsize: 1n }) as fs.BigIntStatsFs);
    await expect(service.completeUpload(7, session.uploadId)).resolves.toMatchObject({ id: 11 });
    lowStaging.mockImplementation(() => ({ bavail: 0n, bsize: 1n }) as fs.BigIntStatsFs);
    await expect(service.completeUpload(7, session.uploadId)).rejects.toThrow("HDD capacity");
    expect(finish).toHaveBeenCalledTimes(1);
  });
  it("checks a personal upload's whole digest before reserving finalization", async () => {
    const wrongWhole = "0".repeat(64);
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, wrongWhole);
    await service.uploadChunk(7, session.uploadId, 0, bytes);
    expect(chunks[0].sha256).toBe(expectedSha256);
    const reserve = jest.fn();
    jest.spyOn(SsdCrossFsFinalizer.prototype, "finalize").mockImplementation(async (_request, preflight) => {
      if (preflight) await preflight(index => fs.openSync(path.join(session.tempPath, String(index)), "r"));
      reserve();
      throw new Error("unexpected reservation");
    });
    await expect(service.completeUpload(7, session.uploadId)).rejects.toMatchObject({
      status: 400, message: "Whole-file checksum mismatch",
    });
    expect(reserve).not.toHaveBeenCalled();
    await expect(service.abortUpload(7, session.uploadId)).resolves.toBeUndefined();
  });

  it("retries only committed pending SSD cleanup on a later periodic pass", async () => {
    const cleanupReads: [string, unknown][] = [];
    const original = db.query.getMockImplementation();
    db.query.mockImplementation((sql: string, ...args: unknown[]) => {
      if (sql.includes("op.state='committed'") && sql.includes(`op."cleanupState"='pending'`)) {
        cleanupReads.push([sql, args[0]]);
        return [{ id: "committed-receipt" }];
      }
      return original(sql, ...args);
    });
    const recovery = jest.spyOn(SsdFinalizationRecovery.prototype, "recover")
      .mockRejectedValueOnce(Object.assign(new Error("root busy"), { code: "EWOULDBLOCK" }))
      .mockResolvedValueOnce({ id: 1 } as FileEntity);
    await expect(service.cleanupExpiredSessions()).resolves.toBe(0);
    await expect(service.cleanupExpiredSessions()).resolves.toBe(1);
    expect(cleanupReads).toHaveLength(2);
    for (const [sql, parameters] of cleanupReads) {
      expect(sql).toContain('s."workspaceId"=$1');
      expect(sql).toContain("LIMIT 1");
      expect(parameters).toEqual([SSD_UPLOAD_WORKSPACE.id]);
    }
    expect(recovery.mock.calls).toEqual([["committed-receipt"], ["committed-receipt"]]);
  });

  it("maps recovery lock contention to HTTP 503 while preserving an ambiguous commit error", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    reserved = true;
    store.lookup = jest.fn(async () => ({ operation: { cleanupState: "pending" }, file: null }));
    const recover = jest.spyOn(SsdFinalizationRecovery.prototype, "recover").mockRejectedValue(Object.assign(new Error("native lock busy"), { code: "EWOULDBLOCK" }));
    await expect(service.completeUpload(7, session.uploadId)).rejects.toMatchObject({ status: 503 });
    const ambiguity = new Error("Commit response lost; outcome unknown");
    recover.mockRejectedValue(ambiguity);
    await expect(service.completeUpload(7, session.uploadId)).rejects.toBe(ambiguity);
    expect(recover).toHaveBeenCalledTimes(2);
    expect(session.status).toBe("pending");
  });
  it("aborts or expires a missing, never-prepared directory only behind an exclusive root fence", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    fs.rmdirSync(session.tempPath); // DB committed, worker exited before mkdir.
    await expect(service.abortUpload(8, session.uploadId)).rejects.toMatchObject({ status: 404 });
    storage.boundary.lock.mockImplementationOnce(() => { throw Object.assign(new Error("root busy"), { code: "EWOULDBLOCK" }); });
    await expect(service.abortUpload(7, session.uploadId)).rejects.toMatchObject({ status: 503 });
    expect(session.status).toBe("pending");
    storage.boundary.lock.mockImplementationOnce(() => { fs.mkdirSync(session.tempPath); });
    await expect(service.abortUpload(7, session.uploadId)).rejects.toMatchObject({ status: 503 });
    expect(storage.boundary.lock).toHaveBeenCalledTimes(2);
    expect(session.status).toBe("pending"); // replay prepared it before EX; retry normally.
    fs.rmdirSync(session.tempPath);
    await service.abortUpload(7, session.uploadId);
    await service.abortUpload(7, session.uploadId);
    expect(session.status).toBe("aborted");
    expect(fs.existsSync(session.tempPath)).toBe(false);
    const expired = await service.createUploadSession(7, "expired.txt", bytes.length, bytes.length, undefined, expectedSha256);
    fs.rmdirSync(expired.tempPath); expired.expiresAt = new Date(0);
    await service.cleanupExpiredSessions(); expect(expired.status).toBe("aborted");
  });
  it("retains a missing directory for inspection if accounting, a journal, or a chunk claim exists", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    fs.rmdirSync(session.tempPath);
    session.uploadedCount = 1;
    await expect(service.abortUpload(7, session.uploadId)).rejects.toMatchObject({ status: 503 });
    session.uploadedCount = 0; reserved = true;
    await expect(service.abortUpload(7, session.uploadId)).rejects.toMatchObject({ status: 503 });
    reserved = false; chunks.push({ sessionId: session.id, chunkIndex: 0 });
    await expect(service.abortUpload(7, session.uploadId)).rejects.toMatchObject({ status: 503 });
    expect(session.status).toBe("pending"); expect(chunks).toHaveLength(1);
  });
  it("cancels and removes only content-verified manifest chunks, preserving unknown artifacts", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    await service.uploadChunk(7, session.uploadId, 0, bytes);
    const unknown = path.join(session.tempPath, "unknown.bin"); fs.writeFileSync(unknown, "retain");
    await service.abortUpload(7, session.uploadId);
    expect(session.status).toBe("aborted");
    expect(fs.existsSync(path.join(session.tempPath, "0"))).toBe(false);
    expect(fs.readFileSync(unknown, "utf8")).toBe("retain");
    expect(sessions).toHaveLength(1);
    expect(chunks).toHaveLength(0);
  });
  it("expiry cancellation preserves a changed recorded chunk rather than guessing ownership", async () => {
    const session = await service.createUploadSession(7, "file.txt", bytes.length, bytes.length, undefined, expectedSha256);
    await service.uploadChunk(7, session.uploadId, 0, bytes);
    fs.writeFileSync(path.join(session.tempPath, "0"), "wrong");
    session.expiresAt = new Date(0);
    await service.cleanupExpiredSessions();
    expect(session.status).toBe("aborted");
    expect(fs.readFileSync(path.join(session.tempPath, "0"), "utf8")).toBe("wrong");
    expect(chunks).toHaveLength(1);
  });

  it("prioritizes an exact owner cancellation before the unrelated bounded expiry page", async () => {
    store.versioningEnabled = true;
    store.versionCancellationCandidate = jest.fn(async () => "exact-global-journal");
    const cancellation = jest.spyOn(SsdFinalizationRecovery,"cancelPublic").mockResolvedValue(undefined);
    const attempts: string[] = [];
    for (let index=0; index<128; index++) sessions.push({
      id:index+1, userId:7, uploadId:`unrelated-${index}`, status:"uploading", expiresAt:new Date(0),
    } as UploadSessionEntity);
    const abort = jest.spyOn(service,"abortUpload").mockImplementation(async (_owner,uploadId) => {
      attempts.push(uploadId);
      assert.equal(cancellation.mock.calls.length,1);
      throw new Error("Unrelated blocked session");
    });
    expect(await service.cleanupExpiredSessions()).toBe(1);
    expect(cancellation).toHaveBeenCalledWith("exact-global-journal",store,expect.anything());
    expect(abort).toHaveBeenCalledTimes(128);
    expect(attempts).toEqual(sessions.map(session=>session.uploadId));
  });

  it("does not send an exact outstanding cancellation through ordinary startup recovery", async () => {
    store.versioningEnabled = true;
    store.versionCancellationCandidate = jest.fn(async () => "existing-reservation");
    reserved = true;
    service = new SsdUploadsService(db, storage, configuration({UPLOAD_SSD_RECOVERY_MODE:"once"}) as any,store);
    const cancellation = jest.spyOn(SsdFinalizationRecovery,"cancelPublic").mockRejectedValue(new Error("Native lock busy"));
    const recover = jest.spyOn(service as any,"recovery").mockResolvedValue(null);
    await service.onModuleInit();
    expect(cancellation).toHaveBeenCalledWith("existing-reservation",store,expect.anything());
    expect(recover).not.toHaveBeenCalled();
  });

  it("allows valid ordinary pending startup recovery when no cancellation is due", async () => {
    store.versioningEnabled = true;
    store.versionCancellationCandidate = jest.fn(async () => undefined);
    reserved = true;
    service = new SsdUploadsService(db, storage, configuration({UPLOAD_SSD_RECOVERY_MODE:"once"}) as any,store);
    const cancellation = jest.spyOn(SsdFinalizationRecovery,"cancelPublic").mockResolvedValue(undefined);
    const recover = jest.spyOn(service as any,"recovery").mockResolvedValue(null);
    await service.onModuleInit();
    expect(cancellation).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledWith("existing-reservation");
  });
  it("startup recovery is explicit and makes one bounded pass without retries", async () => {
    await service.onModuleInit();
    expect(db.query).not.toHaveBeenCalled();
    service = new SsdUploadsService(db, storage, configuration({ UPLOAD_SSD_RECOVERY_MODE: "once" }) as any, store);
    reserved = true;
    const recover = jest.spyOn(service as any, "recovery").mockRejectedValue(new Error("unknown artifact"));
    await service.onModuleInit(); await service.onModuleInit();
    expect(recover).toHaveBeenCalledTimes(1);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("LIMIT 128"));
  });
});
