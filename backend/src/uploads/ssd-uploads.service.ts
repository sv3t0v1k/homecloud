import { assertVersionRequestActive } from "../files/file-version-request";
import { reserveFileReplacement, requireVersionActor, type ReplacementAdmission } from "../files/file-version-store";
import { recordStorageBytes } from "../diagnostics/storage-telemetry";
import { findOwnerAdmissionReceipt, recordOwnerAdmissionReceipt, type OwnerAdmissionOperation } from "./owner-admission-replay";
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DataSource, EntityManager, In, LessThanOrEqual } from "typeorm";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { UploadSessionEntity } from "../entities/upload-session.entity";
import { UploadChunkEntity } from "../entities/upload-chunk.entity";
import { UploadWorkspaceEntity, SSD_UPLOAD_WORKSPACE } from "../entities/upload-workspace.entity";
import { UserEntity } from "../entities/user.entity";
import { FolderEntity } from "../entities/folder.entity";
import { FileEntity } from "../entities/file.entity";
import { StorageService } from "../storage/storage.service";
import {
  canAddStorageBytes,
  readStorageCommitments,
} from "../storage/storage-accounting";
import { PreparedSsdWorkspace } from "./prepared-ssd-workspace";
import { SecureFilesystem } from "./secure-filesystem";
import { IngressChunkFile, parseMaxChunkSize } from "./chunk-ingress";
import { PostgresSsdFinalizationStore } from "./ssd-finalization-store";
import { IsolatedSsdFinalizationFilesystem } from "./ssd-finalization-filesystem";
import { FINALIZER_BUFFER_BYTES, SsdCrossFsFinalizer } from "./ssd-cross-fs-finalizer";
import { SsdFinalizationRecovery } from "./ssd-finalization-recovery";
import { UPLOAD_RATE_POLICY } from "./upload-rate-limit";
import { allocateNamespaceName } from "../files/namespace-name";
import { PublicUploadAccess } from "./public-upload-access";
import { checkpointSsdMime } from "./ssd-mime";

import { requireSsdUpdateAdmission } from "./ssd-update-admission";
import { SsdIngressCohort } from "./ssd-ingress-cohort";
import { inspectBodySlots, lockSessionDirectory } from "./ssd-data-lease";

type SsdRootLease = { root: string; filesystem: SecureFilesystem; release(): void };

// This identity is issued only when the enrolled root is already locked and
// opening the bound session directory itself (not the root) returned ENOENT.
class MissingSsdSessionDirectory extends ServiceUnavailableException {
  constructor() { super("SSD upload directory not prepared"); }
}

export interface SsdIngressCapability {
  root: string;
  destination: string;
  filesystem: SecureFilesystem;
  guard(target: string): void;
  release(): void;
}

/** No transaction is held across file I/O. Root SH fences host maintenance;
 * an independent UUID-directory EX fences mutations of the same session. */
@Injectable()
export class SsdUploadsService {
  readonly enabled: boolean;
  private readonly logger = new Logger(SsdUploadsService.name);
  private readonly prepared: PreparedSsdWorkspace;
  private readonly ingress = new SsdIngressCohort<SsdRootLease>();
  private readonly capabilities = new WeakMap<SsdIngressCapability, { userId: number; uploadId: string; users: number; releaseRequested: boolean; startedAt:number; enterCommit(): Promise<() => void> }>();
  private readonly maxChunkSize: number;
  private readonly maxFileSize: number;
  private readonly maxTotalSize: number;
  private readonly maxChunks: number;
  private readonly ttlMs: number;
  private readonly recoveryMode: "manual" | "once";
  private startupAttempted = false;

  constructor(
    private readonly db: DataSource,
    private readonly storage: StorageService,
    config: ConfigService,
    private readonly store: PostgresSsdFinalizationStore,
  ) {
    const flag = config.get("UPLOAD_SSD_ENABLED");
    if (flag !== undefined && flag !== null && flag !== "false" && flag !== "true" && flag !== false && flag !== true)
      throw new Error("UPLOAD_SSD_ENABLED must be true or false");
    this.enabled = flag === "true" || flag === true;
    this.prepared = new PreparedSsdWorkspace(storage); // Does not inspect/open SSD.
    this.maxChunkSize = parseMaxChunkSize(config.get("MAX_CHUNK_SIZE"));
    this.maxFileSize = this.limit(config.get("MAX_FILE_SIZE"), 1099511627776, true);
    this.maxTotalSize = this.limit(config.get("MAX_TOTAL_SIZE"), 2199023255552, true);
    this.maxChunks = this.limit(config.get("MAX_UPLOAD_CHUNKS"), 100000);
    if (this.maxChunks > 2147483647) throw new Error("MAX_UPLOAD_CHUNKS exceeds database capacity");
    this.ttlMs = this.limit(config.get("UPLOAD_SESSION_TTL_HOURS"), 24) * 3600000;
    if (!Number.isSafeInteger(this.ttlMs)) throw new Error("Upload TTL exceeds safe capacity");
    const mode = config.get("UPLOAD_SSD_RECOVERY_MODE") ?? "manual";
    if (mode !== "manual" && mode !== "once") throw new Error("UPLOAD_SSD_RECOVERY_MODE must be manual or once");
    this.recoveryMode = mode;
  }

  private limit(raw: unknown, fallback: number, zero = false): number {
    const value = raw === undefined || raw === null ? fallback : Number(raw);
    if (String(raw).trim() === "" || !Number.isSafeInteger(value) || value < (zero ? 0 : 1))
      throw new BadRequestException("Invalid SSD upload limit");
    return value;
  }
  private requireEnabled(): void {
    if (!this.enabled) throw new ServiceUnavailableException("SSD uploads are disabled");
  }
  private active(session: UploadSessionEntity): void {
    if (!["pending", "uploading"].includes(session.status)) throw new BadRequestException(`Upload session is ${session.status}`);
    if (session.expiresAt && session.expiresAt <= new Date()) throw new BadRequestException("Upload session expired");
  }
  private async workspace(): Promise<UploadWorkspaceEntity> {
    this.requireEnabled();
    const record = await this.db.getRepository(UploadWorkspaceEntity).findOneBy({ id: SSD_UPLOAD_WORKSPACE.id });
    if (!record || Object.entries(SSD_UPLOAD_WORKSPACE).some(([key, value]) => record[key as keyof UploadWorkspaceEntity] !== value))
      throw new ServiceUnavailableException("SSD workspace is not enrolled");
    return record;
  }
  private async lock(sessionDirectory?: string, exclusiveRoot = false): Promise<SsdRootLease> {
    const record = await this.workspace();
    let fd: number | undefined;
    let sessionFd: number | undefined;
    try {
      const root = this.prepared.root(record);
      const filesystem = this.prepared.filesystem(record);
      const expected = filesystem.stat(root, true);
      fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      const actual = fs.fstatSync(fd);
      if (actual.dev !== expected.dev || actual.ino !== expected.ino) throw new Error("SSD root changed");
      if (exclusiveRoot) filesystem.lock(fd); else filesystem.lockShared(fd);
      if (sessionDirectory !== undefined) {
        try { sessionFd = lockSessionDirectory(filesystem, sessionDirectory); }
        catch (error) {
          if ((error as { code?: string }).code === "ENOENT") throw new MissingSsdSessionDirectory();
          throw error;
        }
      }
      const owned = fd;
      fd = undefined;
      let released = false;
      return { root, filesystem, release: () => {
        if (released) return;
        released = true;
        try { if (sessionFd !== undefined) fs.closeSync(sessionFd); }
        finally { fs.closeSync(owned); }
      } };
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      if (error instanceof MissingSsdSessionDirectory) throw error;
      throw new ServiceUnavailableException("SSD workspace unavailable or busy", { cause: error });
    }
  }
  private async authorize(manager: EntityManager, session: UploadSessionEntity, access?: PublicUploadAccess, lock = false): Promise<void> {
    if (!access) {
      if (session.origin !== "owner") throw new NotFoundException("Upload session not found");
      return;
    }
    if (session.origin !== "public" || session.workspaceId !== SSD_UPLOAD_WORKSPACE.id ||
        session.userId !== access.userId || session.shareLinkId !== access.shareLinkId ||
        session.shareRootFolderId !== access.shareRootFolderId || !session.parentId)
      throw new NotFoundException("Upload session not found");
    await access.authorize(manager, session.parentId, lock);
    if (session.status !== "completed" && session.expiresAt && session.expiresAt <= new Date())
      throw new BadRequestException("Upload session expired");
  }

  private async boundSession(userId: number, uploadId: string, access?: PublicUploadAccess): Promise<UploadSessionEntity> {
    this.requireEnabled();
    const session = await this.db.getRepository(UploadSessionEntity).findOneBy({
      userId, uploadId, workspaceId: SSD_UPLOAD_WORKSPACE.id,
      origin: access ? "public" : "owner",
      ...(access && { shareLinkId: access.shareLinkId, shareRootFolderId: access.shareRootFolderId }),
    });
    if (!session) throw new NotFoundException("Upload session not found");
    await this.authorize(this.db.manager, session, access);
    return session;
  }
  async getUploadSession(userId: number, uploadId: string, access?: PublicUploadAccess): Promise<UploadSessionEntity> {
    const session = await this.boundSession(userId, uploadId, access);
    if (!session.expectedSha256 || session.expectedSha256.length !== 64 || !/^[a-f0-9]{64}$/.test(session.expectedSha256))
      throw new ServiceUnavailableException("SSD session has no durable whole-file SHA256");
    const record = await this.workspace();
    this.prepared.resolve(session, record);
    return session;
  }
  private freeBytes(target: string): bigint {
    const stat = fs.statfsSync(target, { bigint: true });
    return stat.bavail * stat.bsize;
  }

  private async headroom(root: string | null, manager = this.db.manager, options: { occupied?: number; finalizing?: boolean } = {}): Promise<bigint> {
    // All uploads need a final file on HDD. Legacy sessions also need space
    // there for chunks that have not yet been written.
    const [totals] = await manager.query(
      `SELECT bool_or("workspaceId"<>$1) AS legacy,
              COALESCE(SUM("totalSize"-"uploadedSize") FILTER (WHERE "workspaceId"=$1),0)::text remaining,
              (COALESCE(SUM("totalSize"),0) +
               COALESCE(SUM("totalSize"-"uploadedSize") FILTER (WHERE "workspaceId"<>$1),0))::text hdd
       FROM upload_sessions WHERE status IN ('pending','uploading')`,
      [SSD_UPLOAD_WORKSPACE.id],
    );
    const chunk = BigInt(this.maxChunkSize);
    // The HDD journal still allows only one final assembly. Legacy uploads
    // can also stage their multipart bodies on the HDD.
    const slots = root === null || totals.legacy ? UPLOAD_RATE_POLICY.maxConcurrent : 1;
    const destination = this.freeBytes(this.storage.getStoragePath()) - BigInt(totals.hdd) - BigInt(slots) * chunk;
    // Finalization reads existing SSD chunks and reclaims them after commit;
    // do not strand a complete upload just because another body fills staging.
    if (root === null || options.finalizing) return destination;
    // All workers, including one that lost its DB connection, retain their
    // kernel slot until payload cleanup settles. Count duplicate multipart
    // bodies as well as future manifest bytes. Reserve one lane at idle, not
    // 16 idle maximum-size chunks that would strand smaller workspaces.
    const held = options.occupied ?? inspectBodySlots(root, this.prepared.filesystem(SSD_UPLOAD_WORKSPACE)).occupied;
    const staging = this.freeBytes(root) - BigInt(totals.remaining) - BigInt(Math.max(1, held)) * chunk;
    return staging < destination ? staging : destination;
  }

  // Both admission paths hold the owner row first. Serialize the physical
  // reservation across owners until the new session becomes visible at commit.
  private async lockAdmission(manager: EntityManager): Promise<void> {
    await manager.query("SELECT pg_advisory_xact_lock(1792832100)");
  }

  async reserveLegacyCapacity(manager: EntityManager, bytes: number): Promise<void> {
    // Public uploads without a whole-file checksum can still use the legacy
    // path on an SSD ON host. Existing public replays return before reservation.
    await requireSsdUpdateAdmission(manager);
    await this.lockAdmission(manager);
    if (await this.headroom(null, manager) < 2n * BigInt(bytes))
      throw new ServiceUnavailableException("Insufficient HDD capacity");
  }

  // Advisory only. Admission rechecks both filesystems under the SSD lock.
  async availableUploadBytes(): Promise<number> {
    const record = await this.workspace();
    const remaining = await this.headroom(this.prepared.root(record));
    if (remaining <= 0n) return 0;
    return remaining > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(remaining);
  }
  private async capacity(root: string, additional: number, manager = this.db.manager): Promise<void> {
    if (await this.headroom(root, manager) < BigInt(additional))
      throw new ServiceUnavailableException("Insufficient SSD or HDD capacity");
  }
  private async durable(manager: EntityManager): Promise<void> {
    await manager.query("SET LOCAL synchronous_commit=on");
    const [settings] = await manager.query("SELECT current_setting('fsync') fsync,current_setting('full_page_writes') pages");
    if (settings.fsync !== "on" || settings.pages !== "on") throw new ServiceUnavailableException("Durable database settings required");
  }
  async createUploadSession(userId: number, filename: string, totalSize: number, chunkSize: number, parentId?: number | null, expectedSha256?: string, access?: PublicUploadAccess, operation?: OwnerAdmissionOperation, replacement?: ReplacementAdmission): Promise<UploadSessionEntity> {
    this.requireEnabled();
    if (replacement && (!operation || access)) throw new BadRequestException("Replacement requires owner request identity");
    if (operation && (access || operation.ownerId !== userId || operation.kind !== "session")) throw new BadRequestException("Invalid owner upload operation");
    if (typeof filename !== "string" || !filename.trim() || [".", ".."].includes(filename) || filename.length > 255 || filename.includes("/") || filename.includes("\\") || [...filename].some((character) => { const code = character.charCodeAt(0); return code < 32 || (code >= 127 && code <= 159); })) throw new BadRequestException("Invalid filename");
    if (!expectedSha256 || expectedSha256.length !== 64 || !/^[a-f0-9]{64}$/.test(expectedSha256)) throw new BadRequestException("SSD uploads require whole-file SHA256");
    if (!Number.isSafeInteger(totalSize) || totalSize <= 0 || !Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize > this.maxChunkSize || (this.maxFileSize && totalSize > this.maxFileSize) || Math.ceil(totalSize / chunkSize) > this.maxChunks) throw new BadRequestException("Invalid upload size");
    if (parentId !== undefined && parentId !== null && (!Number.isSafeInteger(parentId) || parentId <= 0)) throw new BadRequestException("Invalid target folder");
    const capability = await this.lock();
    let session: UploadSessionEntity | undefined;
    try {
      if (!access && !operation) await this.capacity(capability.root, totalSize);
      const uploadId = randomUUID();
      session = await this.db.transaction("READ COMMITTED", async (manager) => {
        await this.durable(manager);
        const user = await manager.findOne(UserEntity, { where: { id: userId }, lock: { mode: "pessimistic_write" } });
        if (!user || user.isActive !== true) {
          throw new ForbiddenException("User not found");
        }

        if(replacement?.actor) await requireVersionActor(manager,userId,replacement.actor);
        assertVersionRequestActive(replacement?.signal);
        const priorOwnerId = await findOwnerAdmissionReceipt(manager, operation);
        if (priorOwnerId !== undefined) {
          if (parentId && !(await manager.findOne(FolderEntity, { where: { id: parentId, userId, isDeleted: false } })))
            throw new ForbiddenException("Target folder unavailable");
          const prior = await manager.findOne(UploadSessionEntity, { where: { id: priorOwnerId, userId, origin: "owner", workspaceId: SSD_UPLOAD_WORKSPACE.id } });
          if (!prior || prior.status === "aborted" || (prior.expiresAt !== null && prior.expiresAt <= new Date()))
            throw new NotFoundException("Previously admitted upload is no longer available");
          return prior;
        }

        if (access) {
          if (access.userId !== userId || !parentId || !access.replay || !access.receipt)
            throw new ForbiddenException("Invalid public admission");
          await access.authorize(manager, parentId, true);
          const prior = await access.replay(manager);
          if (prior) {
            await this.authorize(manager, prior, access);
            return prior;
          }
          // Checksummed metadata is immutable. Include concurrent uploads
          // while holding the owner lock, before inserting the session.
          const active: { filename: string }[] = await manager.query(
            `SELECT filename FROM upload_sessions WHERE "userId"=$1 AND "parentId"=$2
             AND status IN ('pending','uploading')`, [userId, parentId],
          );
          filename = await allocateNamespaceName(
            manager, userId, parentId, filename, "file", undefined, active.map(row => row.filename),
          );
        }
        // A public replay above may continue an existing upload while the
        // updater waits. Only new sessions pass through the admission fence.
        await requireSsdUpdateAdmission(manager);
        await this.lockAdmission(manager);
        await this.capacity(capability.root, totalSize, manager);
        const accounting = await readStorageCommitments(
          manager,
          userId,
        );

        const requested = BigInt(totalSize);

        if (!canAddStorageBytes(accounting, requested)) {
          throw new BadRequestException("Storage quota exceeded");
        }

        if (
          this.maxTotalSize &&
          accounting.uploadBytes + requested >
            BigInt(this.maxTotalSize)
        ) {
          throw new BadRequestException("Active upload limit exceeded");
        }

        if (parentId && !(await manager.findOne(FolderEntity, { where: { id: parentId, userId, isDeleted: false } }))) throw new ForbiddenException("Target folder unavailable");
        assertVersionRequestActive(replacement?.signal);
        const saved = await manager.save(manager.create(UploadSessionEntity, {
          origin: access ? "public" : "owner",
          shareLinkId: access?.shareLinkId ?? null,
          shareRootFolderId: access?.shareRootFolderId ?? null,
          userId, uploadId, filename, totalSize, chunkSize, totalChunks: Math.ceil(totalSize / chunkSize), uploadedSize: 0, uploadedCount: 0, accountingInitialized: true, workspaceId: SSD_UPLOAD_WORKSPACE.id, tempPath: path.join(capability.root, uploadId), expectedSha256, parentId: parentId ?? null, status: "pending", expiresAt: new Date(Date.now() + this.ttlMs) }));
        if (replacement && operation) await reserveFileReplacement(manager, {
          ...replacement, userId, sessionId:saved.id, requestId:operation.key.slice(14),
        });
        await access?.receipt?.(manager, saved);
        await recordOwnerAdmissionReceipt(manager, operation, saved.id);
        assertVersionRequestActive(replacement?.signal);
        return saved;
      });
      if (session.status === "completed" || session.status === "aborted") return session;
      if (access || operation) this.prepared.resolve(session, SSD_UPLOAD_WORKSPACE);
      capability.filesystem.mkdir(session.tempPath);
      capability.filesystem.sync(session.tempPath, true);
      capability.filesystem.sync(capability.root, true);
      return session;
    } catch (error) {
      // Never delete an uncheckpointed directory. Its terminal row is retained.
      // A public receipt must remain resumable if directory preparation fails.
      if (session && !access && !operation) await this.db.getRepository(UploadSessionEntity).update({ id: session.id }, { status: "aborted" }).catch(() => this.logger.error("SSD admission compensation pending"));
      throw error;
    } finally { capability.release(); }
  }
  async acquireIngress(userId: number, uploadId: string, access?: PublicUploadAccess): Promise<SsdIngressCapability> {
    const lock = await this.ingress.acquire(userId, uploadId, async () => {
      const session = await this.getUploadSession(userId, uploadId, access);
      this.active(session);
      return this.lock(session.tempPath);
    }, !!access);
    let slot: number | undefined;
    const release = () => {
      try { if (slot !== undefined) { const owned = slot; slot = undefined; fs.closeSync(owned); } }
      finally { lock.release(); }
    };
    try {
      // Re-read authorization, state and journal under the file lease. A share
      // can be revoked or a finishing/aborting worker can win the race to it.
      const session = await this.getUploadSession(userId, uploadId, access);
      this.active(session);
      await this.requireUnreserved(session.id);
      // Serialize only metadata admission. No body I/O or hashing holds the
      // transaction, and closing its connection cannot free the kernel slot.
      await this.db.transaction("READ COMMITTED", async manager => {
        await this.lockAdmission(manager);
        const slots = inspectBodySlots(lock.root, lock.filesystem, true);
        slot = slots.fd;
        if (await this.headroom(lock.root, manager, { occupied: slots.occupied }) < 0n)
          throw new ServiceUnavailableException("SSD ingress busy: multipart headroom unavailable");
      });
      const destination = this.prepared.ingress(SSD_UPLOAD_WORKSPACE);
      lock.filesystem.mkdir(destination);
      lock.filesystem.sync(lock.root, true);
      const capability: SsdIngressCapability = {
        ...lock, destination,
        guard: (target) => {
          if (!this.capabilities.has(capability) || path.dirname(target) !== destination || target !== path.resolve(target)) throw new BadRequestException("Invalid SSD ingress capability");
          this.storage.assertPreparedSsdPath(target);
        },
        release: () => {
          const state = this.capabilities.get(capability);
          if (!state) return;
          state.releaseRequested = true;
          if (state.users === 0) { this.capabilities.delete(capability); release(); }
        },
      };
      this.capabilities.set(capability, { userId, uploadId, users: 0, releaseRequested: false, startedAt:performance.now(),
        enterCommit: lock.enterCommit });
      return capability;
    } catch (error) { release(); throw error; }
  }
  private async requireUnreserved(sessionId: number, manager: EntityManager = this.db.manager): Promise<void> {
    const rows = await manager.query(`SELECT id FROM ssd_finalization_operations WHERE "sessionId"=$1 AND "cleanupState"='pending'`, [sessionId]);
    if (rows.length) throw new ServiceUnavailableException("Upload finalization is reserved; recovery required");
  }
  private async hashChunk(fd: number, expectedSize: number, hash: ReturnType<typeof createHash>, bufferSize: number): Promise<void> {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.size !== expectedSize) throw new BadRequestException("Chunk size or type changed");
    const buffer = Buffer.allocUnsafe(bufferSize);
    for (let offset = 0; offset < expectedSize;) {
      const count = await new Promise<number>((resolve, reject) => fs.read(fd, buffer, 0, Math.min(buffer.length, expectedSize - offset), offset, (error, count) => error ? reject(error) : resolve(count)));
      if (!count) throw new BadRequestException("Truncated chunk");
      hash.update(buffer.subarray(0, count));
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (after.dev !== stats.dev || after.ino !== stats.ino || after.size !== stats.size || after.mtimeMs !== stats.mtimeMs || after.ctimeMs !== stats.ctimeMs) throw new BadRequestException("Chunk changed while hashing");
  }
  private async digest(fd: number, expectedSize: number): Promise<string> {
    const hash = createHash("sha256");
    // The 16 durable multipart slots bound ordinary ingress hashing to 4 MiB
    // of scratch space; larger reads reduce syscall overhead without changing
    // the SHA-256, identity checks, durability, or per-session commit lane.
    await this.hashChunk(fd, expectedSize, hash, 256 * 1024);
    return hash.digest("hex");
  }
  async uploadChunk(userId: number, uploadId: string, chunkIndex: number, data: Buffer | IngressChunkFile, capability?: SsdIngressCapability, access?: PublicUploadAccess): Promise<UploadSessionEntity> {
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) throw new BadRequestException("Invalid chunk index");
    let owned = false;
    if (capability) {
      const binding = this.capabilities.get(capability);
      if (!binding || binding.releaseRequested || binding.userId !== userId || binding.uploadId !== uploadId) throw new BadRequestException("Invalid SSD ingress ownership");
    } else { capability = await this.acquireIngress(userId, uploadId, access); owned = true; }
    const capabilityState = this.capabilities.get(capability)!;
    capabilityState.users++;
    let fd: number | undefined;
    let targetFd: number | undefined;
    let leaveCommit: (() => void) | undefined;
    try {
      const session = await this.getUploadSession(userId, uploadId, access);
      this.active(session); await this.requireUnreserved(session.id);
      const size = Buffer.isBuffer(data) ? data.length : data.size;
      const expected = chunkIndex === session.totalChunks - 1 ? session.totalSize - chunkIndex * session.chunkSize : session.chunkSize;
      if (chunkIndex >= session.totalChunks || size !== expected || size > this.maxChunkSize) throw new BadRequestException("Chunk size does not match expected size");
      let sha256: string;
      if (Buffer.isBuffer(data)) sha256 = createHash("sha256").update(data).digest("hex");
      else { capability.guard(data.path); fd = capability.filesystem.open(data.path); sha256 = await this.digest(fd, size); }
      // Hashing and multipart writes may overlap. The existing durable
      // read/check/rename/manifest commit stays indivisible for this session.
      leaveCommit = await capabilityState.enterCommit();
      const record = await this.db.getRepository(UploadChunkEntity).findOneBy({ sessionId: session.id, chunkIndex });
      if (record && (record.sha256 !== sha256 || record.byteSize !== size)) throw new BadRequestException("Chunk already uploaded with different content");
      const target = path.join(session.tempPath, String(chunkIndex));
      let exists = false;
      try {
        targetFd = capability.filesystem.open(target, "rw"); exists = true;
        if (await this.digest(targetFd, size) !== sha256) throw new BadRequestException("Untrusted existing chunk");
        fs.fsyncSync(targetFd);
      } catch (error) { if (exists || (error as { code?: string }).code !== "ENOENT") throw error; }
      if (!exists) {
        if (Buffer.isBuffer(data)) {
          targetFd = capability.filesystem.open(target, "wx");
          await new Promise<void>((resolve, reject) => fs.writeFile(targetFd!, data, (error) => error ? reject(error) : resolve()));
          fs.fsyncSync(targetFd);
        } else {
          fs.fsyncSync(fd!);
          capability.filesystem.rename(data.path, target);
          const current = capability.filesystem.stat(target), original = fs.fstatSync(fd!);
          if (current.dev !== original.dev || current.ino !== original.ino) throw new BadRequestException("Ingress identity changed");
          capability.filesystem.sync(capability.destination, true);
        }
      }
      capability.filesystem.sync(session.tempPath, true);
      let newCommittedBytes = 0;
      const result = await this.db.transaction(async (manager) => {
        await this.durable(manager);
        const current = await manager.findOne(UploadSessionEntity, { where: { id: session.id, workspaceId: SSD_UPLOAD_WORKSPACE.id }, lock: { mode: "pessimistic_write" } });
        if (!current) throw new NotFoundException("Upload session not found");
        await this.authorize(manager, current, access, true);
        this.active(current); await this.requireUnreserved(current.id, manager);
        const repository = manager.getRepository(UploadChunkEntity);
        const previous = await repository.findOneBy({ sessionId: current.id, chunkIndex });
        if (previous && (previous.sha256 !== sha256 || previous.byteSize !== size)) throw new BadRequestException("Chunk manifest changed");
        if (!previous) {
          await repository.insert({ sessionId: current.id, chunkIndex, byteSize: size, sha256 });
          current.uploadedCount++; current.uploadedSize += size;
          newCommittedBytes = size;
        }
        current.status = "uploading";
        return manager.save(current);
      });
      if (newCommittedBytes > 0) recordStorageBytes("intake", newCommittedBytes,capabilityState.startedAt);
      return result;
    } finally {
      try {
        try { if (targetFd !== undefined) fs.closeSync(targetFd); }
        finally {
          if (fd !== undefined) {
            try { capability.filesystem.removeOwned((data as IngressChunkFile).path, fd); }
            catch (error) { if ((error as { code?: string }).code !== "ENOENT") this.logger.warn("SSD ingress cleanup retained"); }
            finally { fs.closeSync(fd); }
          }
        }
      } finally {
        leaveCommit?.();
        capabilityState.users--;
        if (owned || capabilityState.releaseRequested) capability.release();
      }
    }
  }
  private filesystem(): IsolatedSsdFinalizationFilesystem {
    return new IsolatedSsdFinalizationFilesystem(this.storage, this.prepared, SSD_UPLOAD_WORKSPACE);
  }
  private async finalizationAttempt<T>(attempt: () => Promise<T>): Promise<T> {
    try { return await attempt(); }
    catch (error) {
      // Classify only known nonblocking locks/slot contention. Corruption and
      // ambiguous commit errors retain their identity and recovery semantics.
      let cause: unknown = error;
      for (let depth = 0; depth < 8 && cause && typeof cause === "object"; depth++) {
        const failure = cause as { code?: string; message?: string; cause?: unknown };
        // Long, retryable HDD-slot contention, not host maintenance, low
        // space, a suspended writer, or an ambiguous database error.
        if (failure.message === "Isolated finalizer is busy")
          throw new ServiceUnavailableException({ code: "SSD_FINALIZATION_BUSY", message: "SSD finalization is busy" }, { cause: error });
        if (failure.code === "EWOULDBLOCK" || failure.code === "EAGAIN")
          throw new ServiceUnavailableException("SSD finalization is busy", { cause: error });
        cause = failure.cause;
      }
      throw error;
    }
  }
  private recovery(id: string, store = this.store) {
    return this.finalizationAttempt(() => new SsdFinalizationRecovery(store, this.filesystem(), (fd, operation) => checkpointSsdMime(store, fd, operation)).recover(id));
  }
  private async verifySourceBeforeReservation(session: UploadSessionEntity, openChunk: (index: number) => number): Promise<void> {
    const whole = createHash("sha256");
    for (let index = 0; index < session.totalChunks; index++) {
      const size = Math.min(session.chunkSize, session.totalSize - index * session.chunkSize);
      const fd = openChunk(index);
      // Preflight authenticates only the complete ordered byte sequence. The
      // journal-backed assembly independently verifies each part and the whole file.
      try { await this.hashChunk(fd, size, whole, FINALIZER_BUFFER_BYTES); }
      finally { fs.closeSync(fd); }
    }
    if (whole.digest("hex") !== session.expectedSha256)
      throw new BadRequestException("Whole-file checksum mismatch");
  }

  async completeUpload(userId: number, uploadId: string, access?: PublicUploadAccess): Promise<FileEntity> {
    const store = access ? this.store.withPublicAccess(access) : this.store;
    const session = await this.boundSession(userId, uploadId, access);
    const [operation] = await this.db.query(`SELECT id FROM ssd_finalization_operations WHERE "userId"=$1 AND "uploadId"=$2`, [userId, uploadId]);
    if (operation) {
      const outcome = await store.lookup(operation.id);
      // A cleaned commit receipt releases the temporary filesystem dependency.
      // Replays must survive missing SSD and subsequent ordinary File lifecycle.
      if (outcome.operation.cleanupState === "cleaned") {
        if (!outcome.file) throw new NotFoundException("Completed upload file not found");
        return outcome.file;
      }
      const file = await this.recovery(operation.id, store);
      if (!file) throw new ServiceUnavailableException("Finalization outcome unavailable");
      return file;
    }
    await this.getUploadSession(userId, uploadId, access);
    this.active(session);
    if (session.uploadedCount !== session.totalChunks || session.uploadedSize !== session.totalSize) throw new BadRequestException("Upload is incomplete");
    const root = this.prepared.root(await this.workspace());
    if (await this.headroom(root, this.db.manager, { finalizing: true }) < 0n)
      throw new ServiceUnavailableException("Insufficient HDD capacity for finalization");
    const file = await this.finalizationAttempt(() => new SsdCrossFsFinalizer(
      store, this.filesystem(), (fd, operation) => checkpointSsdMime(store, fd, operation),
    ).finalize(
      { userId, uploadId, expectedSha256: session.expectedSha256! },
      openChunk => this.verifySourceBeforeReservation(session, openChunk),
    ));
    const [committed] = await this.db.query(`SELECT id FROM ssd_finalization_operations WHERE "userId"=$1 AND "uploadId"=$2`, [userId, uploadId]);
    if (committed) {
      // The scoped commit already succeeded. Cleanup needs no public proof
      // and the base store cannot publish an uncommitted public operation.
      try { await this.recovery(committed.id); }
      catch { this.logger.warn("Committed SSD upload cleanup pending"); }
    }
    return file;
  }
  private async abortLease(directory: string): Promise<{ lock: SsdRootLease; missing: boolean }> {
    try { return { lock: await this.lock(directory), missing: false }; }
    catch (error) { if (!(error instanceof MissingSsdSessionDirectory)) throw error; }
    // A worker may have died between committing its reservation and creating
    // the directory. Exclude host maintenance AND in-flight create/replay.
    const lock = await this.lock(undefined, true);
    try {
      try { lock.filesystem.stat(directory, true); }
      catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return { lock, missing: true };
        throw error;
      }
      throw new ServiceUnavailableException("SSD upload directory changed; retry");
    } catch (error) { lock.release(); throw error; }
  }
  async abortUpload(userId: number, uploadId: string, expiredOnly = false, access?: PublicUploadAccess): Promise<void> {
    // Expiry is internal maintenance. A revoked link cannot authorize itself.
    const session = expiredOnly
      ? await this.db.getRepository(UploadSessionEntity).findOneBy({ userId, uploadId, workspaceId: SSD_UPLOAD_WORKSPACE.id })
      : await this.getUploadSession(userId, uploadId, access);
    if (!session) throw new NotFoundException("Upload session not found");
    if (expiredOnly) this.prepared.resolve(session, SSD_UPLOAD_WORKSPACE);
    if (!access && this.store.versioningEnabled) {
      const cancellation=await this.store.requestVersionCancellation(userId,session.id,expiredOnly);
      if(cancellation) {
        await SsdFinalizationRecovery.cancelPublic(cancellation,this.store,this.filesystem());
        return;
      }
    }
    const { lock, missing } = await this.abortLease(session.tempPath);
    try {
      await this.db.transaction(async (manager) => {
        await this.durable(manager);
        const current = await manager.findOne(UploadSessionEntity, { where: { id: session.id }, lock: { mode: "pessimistic_write" } });
        if (!current) throw new NotFoundException("Upload session not found");
        if (expiredOnly && (!current.expiresAt || current.expiresAt > new Date())) return;
        if (!expiredOnly) await this.authorize(manager, current, access, true);
        if (current.status === "completed") throw new BadRequestException("Cannot abort a completed upload");
        if (missing) {
          // No filesystem mutation or data reconstruction on this path. Reject
          // inconsistent evidence, even after an earlier cancellation.
          if (current.userId !== userId || current.uploadId !== uploadId || current.workspaceId !== SSD_UPLOAD_WORKSPACE.id ||
              current.tempPath !== session.tempPath || current.origin !== session.origin ||
              !["pending", "aborted"].includes(current.status) || current.accountingInitialized !== true ||
              current.uploadedCount !== 0 || current.uploadedSize !== 0)
            throw new ServiceUnavailableException("Missing SSD session has recorded data; inspection required");
          const [row] = await manager.query(
            `SELECT (EXISTS(SELECT 1 FROM upload_chunks WHERE "sessionId"=$1)
                    OR EXISTS(SELECT 1 FROM ssd_finalization_operations WHERE "sessionId"=$1)
                    OR EXISTS(SELECT 1 FROM files WHERE "userId"=$2 AND "uploadId"=$3)
                    OR EXISTS(SELECT 1 FROM upload_sessions WHERE id=$1 AND "uploadedChunks" IS DISTINCT FROM '[]'::jsonb)) AS "hasData"`,
            [current.id, userId, uploadId],
          );
          if (row?.hasData !== false) throw new ServiceUnavailableException("Missing SSD session has recorded data; inspection required");
        } else await this.requireUnreserved(current.id, manager);
        if (current.status !== "aborted") { current.status = "aborted"; await manager.save(current); }
      });
      if (missing) return;
      const current = await this.db.getRepository(UploadSessionEntity).findOneByOrFail({ id: session.id });
      if (current.status !== "aborted") return;
      const chunks = await this.db.getRepository(UploadChunkEntity).find({ where: { sessionId: session.id }, order: { chunkIndex: "ASC" }, take: this.maxChunks });
      for (const chunk of chunks) {
        const target = path.join(session.tempPath, String(chunk.chunkIndex));
        let fd: number | undefined;
        try {
          fd = lock.filesystem.open(target);
          if (await this.digest(fd, chunk.byteSize) !== chunk.sha256) throw new Error("Chunk ownership mismatch");
          lock.filesystem.removeOwned(target, fd);
          lock.filesystem.sync(session.tempPath, true);
          await this.db.getRepository(UploadChunkEntity).delete({ sessionId: session.id, chunkIndex: chunk.chunkIndex });
        } catch (error) {
          if ((error as { code?: string }).code !== "ENOENT") this.logger.warn("Cancelled SSD chunk retained for inspection");
        } finally { if (fd !== undefined) fs.closeSync(fd); }
      }
      lock.filesystem.sync(session.tempPath, true);
      // Unknown names and directory identity are retained; never recursive delete.
    } finally { lock.release(); }
  }
  private metadata(session: UploadSessionEntity) {
    return { uploadId: session.uploadId, filename: session.filename, totalSize: session.totalSize, chunkSize: session.chunkSize, totalChunks: session.totalChunks, uploadedSize: session.uploadedSize, status: session.status, expiresAt: session.expiresAt, parentId: session.parentId ?? null };
  }
  async reconcileUploadSession(userId: number, uploadId: string, access?: PublicUploadAccess) {
    const session = await this.boundSession(userId, uploadId, access);
    if (session.status === "completed") {
      const file = await this.db.getRepository(FileEntity).findOneBy({ userId, uploadId });
      if (!file || (access && (file.isDeleted || file.parentId !== session.parentId)))
        throw new NotFoundException("Completed upload file not found");
      if (access) await this.authorize(this.db.manager, session, access);
      return { ...this.metadata(session), chunks: [], file: { id: file.id, name: file.name, size: Number(file.size), mimeType: file.mimeType, parentId: file.parentId ?? null, uploadId: file.uploadId } };
    }
    if (session.status === "aborted") return { ...this.metadata(session), uploadedSize: 0, chunks: [] };
    await this.getUploadSession(userId, uploadId, access);
    this.active(session);
    const chunks = await this.db.getRepository(UploadChunkEntity).find({ where: { sessionId: session.id }, order: { chunkIndex: "ASC" }, take: this.maxChunks });
    return { ...this.metadata(session), chunks: chunks.map(({ chunkIndex, byteSize, sha256 }) => ({ chunkIndex, byteSize, sha256 })) };
  }
  async listUploadSessions(userId: number) {
    this.requireEnabled();
    const sessions = await this.db.getRepository(UploadSessionEntity).find({ where: { userId, origin: "owner", workspaceId: SSD_UPLOAD_WORKSPACE.id, status: In(["pending", "uploading"]) }, order: { createdAt: "DESC" } });
    return sessions.map((session) => this.metadata(session));
  }
  async cleanupExpiredSessions(): Promise<number> {
    if (!this.enabled) return 0;
    let cleaned = 0;
    // A committed receipt can only move to cleaned. Resume that exact SSD
    // operation once per periodic pass; never complete an uncommitted upload
    // or reapply quota from background housekeeping.
    const [committed] = await this.db.query(
      `SELECT op.id FROM ssd_finalization_operations op
       JOIN upload_sessions s ON s.id=op."sessionId"
       WHERE op.state='committed' AND op."cleanupState"='pending'
         AND s."workspaceId"=$1 ORDER BY op.id LIMIT 1`,
      [SSD_UPLOAD_WORKSPACE.id],
    );
    if (committed) {
      try {
        await this.recovery(committed.id);
        cleaned++;
      } catch {
        this.logger.warn("Committed SSD cleanup retained; busy or inspection required");
      }
    }
    // The global journal has at most one pending entry. Revocation is
    // authoritative only after a second check inside beginCancellation.
    const [candidate] = await this.db.query(
      `SELECT op.id FROM ssd_finalization_operations op
       JOIN upload_sessions s ON s.id=op."sessionId"
       LEFT JOIN share_links l ON l.id=s."shareLinkId" AND l."userId"=s."userId"
       WHERE op."cleanupState"='pending' AND op.state <> 'committed'
         AND s.origin='public' AND s."workspaceId"=$1
         AND (op.state='cancelling' OR s."expiresAt" <= clock_timestamp()
              OR l."isActive"=false OR l."expiresAt" <= clock_timestamp()) LIMIT 1`,
      [SSD_UPLOAD_WORKSPACE.id],
    );
    if (candidate) {
      try {
        await SsdFinalizationRecovery.cancelPublic(candidate.id, this.store, this.filesystem());
        cleaned++;
      } catch {
        this.logger.warn("Public SSD cancellation retained; busy or inspection required");
      }
    }
    if (this.store.versioningEnabled) {
      try {
        const ownerCancellation=await this.store.versionCancellationCandidate();
        if(ownerCancellation) {
          await SsdFinalizationRecovery.cancelPublic(ownerCancellation,this.store,this.filesystem());
          cleaned++;
        }
      } catch { this.logger.warn("Owner SSD cancellation retained; busy or inspection required"); }
    }
    const sessions = await this.db.getRepository(UploadSessionEntity).find({ where: { workspaceId: SSD_UPLOAD_WORKSPACE.id, status: In(["pending", "uploading"]), expiresAt: LessThanOrEqual(new Date()) }, take: 128 });
    for (const session of sessions) {
      try { await this.abortUpload(session.userId, session.uploadId, true); cleaned++; }
      catch { this.logger.warn("Expired SSD upload retained; busy or recovery required"); }
    }
    return cleaned;
  }
  async onModuleInit(): Promise<void> {
    if (!this.enabled || this.startupAttempted || this.recoveryMode !== "once") return;
    this.startupAttempted = true;
    let cancelling: string | undefined;
    if(this.store.versioningEnabled) {
      try {
        cancelling=await this.store.versionCancellationCandidate();
        if(cancelling) await SsdFinalizationRecovery.cancelPublic(cancelling,this.store,this.filesystem());
      } catch { this.logger.warn("Owner SSD cancellation retained for inspection"); }
    }
    // One bounded pass. Historical journals rejected by SSD store remain barriers.
    const rows = await this.db.query(`SELECT op.id FROM ssd_finalization_operations op
      JOIN upload_sessions s ON s.id=op."sessionId"
      WHERE op."cleanupState"='pending' AND (s.origin='owner' OR op.state='committed')
        AND (op.state='committed' OR s."expiresAt" IS NULL OR s."expiresAt">clock_timestamp())
      ORDER BY op.id LIMIT 128`);
    for (const row of rows) {
      // A lock or integrity failure in cancellation retains its exact
      // journal; never hand that same operation to ordinary recovery.
      if (row.id === cancelling) continue;
      try { await this.recovery(row.id); }
      catch { this.logger.warn("SSD startup recovery retained operation for inspection"); }
    }
  }
  onModuleDestroy(): void { this.prepared.close(); }
}
