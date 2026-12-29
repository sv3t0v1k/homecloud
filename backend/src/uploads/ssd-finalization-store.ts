import { recordFileActivity } from "../activity/activity-store";
import { lockedReplacementTarget, publishVerifiedReplacement } from "../files/file-version-store";
import { recordStorageBytes } from "../diagnostics/storage-telemetry";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DataSource, EntityManager } from "typeorm";
import { ConflictException, NotFoundException } from "@nestjs/common";
import type { PublicUploadAccess } from "./public-upload-access";
import type { UploadSessionEntity } from "../entities/upload-session.entity";
import { FileEntity } from "../entities/file.entity";
import { allocateNamespaceName } from "../files/namespace-name";
import { assertVisibleAncestors } from "../files/file-visibility";
import {
  LEGACY_UPLOAD_WORKSPACE_ID,
  SSD_UPLOAD_WORKSPACE_ID,
} from "../entities/upload-workspace.entity";
import { LEGACY_STORAGE_ID } from "../storage/storage-placement";
import {
  canAddStorageBytes,
  readStorageCommitments,
} from "../storage/storage-accounting";
import {
  FinalizationBinding,
  FinalizationChunk,
  FinalizationOperation,
} from "./ssd-finalization-contract";
import {
  ArtifactIdentity,
  PublicCancellationStore,
  RecoveryOperation,
  RecoveryStore,
} from "./ssd-recovery-contract";

interface JournalRow extends Omit<FinalizationOperation, "totalSize"> {
  totalSize: string;
  state: string;
  cancellationTransaction?: string | null;
  cancellationBytes?: string | null;
  fileId: number | null;
  targetArtifactDevice: string | null;
  targetArtifactInode: string | null;
  cleanupState: "pending" | "cleaned";
  mimeType?: string;
  mimeTypeCheckpointed?: boolean;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = /^[0-9a-f]{64}$/;
const sessionColumns = `origin,id,"userId","uploadId",filename,"parentId","totalSize","chunkSize","totalChunks","uploadedCount","uploadedSize","accountingInitialized","workspaceId",status,"expiresAt"`;

/** Payload I/O never enters a transaction. Production mode accepts only durable SSD sessions. */
export class PostgresSsdFinalizationStore implements RecoveryStore, PublicCancellationStore {
  constructor(
    private readonly db: DataSource,
    private readonly mode: "isolated" | "ssd" = "isolated",
    private readonly access?: PublicUploadAccess,
    private readonly versionPublication = false,
    private readonly activityRecording = false,
  ) {}

  withPublicAccess(access: PublicUploadAccess): PostgresSsdFinalizationStore {
    if (this.mode !== "ssd" || !access)
      throw new Error("Public finalization requires the SSD store");
    return new PostgresSsdFinalizationStore(this.db, "ssd", access, this.versionPublication, this.activityRecording);
  }

  private canFinalizeOwnerName(session: { origin?: string; workspaceId?: string }): boolean {
    return this.mode === "ssd" && !this.access &&
      session.origin === "owner" && session.workspaceId === SSD_UPLOAD_WORKSPACE_ID;
  }

  private async authorize(
    manager: EntityManager,
    session: UploadSessionEntity,
    lock: boolean,
  ): Promise<void> {
    const access = this.access;
    if (!access && session.origin === "owner") return;
    if (
      !access || this.mode !== "ssd" || session.origin !== "public" ||
      session.workspaceId !== SSD_UPLOAD_WORKSPACE_ID ||
      session.userId !== access.userId ||
      !session.shareLinkId || session.shareLinkId !== access.shareLinkId ||
      !session.shareRootFolderId || session.shareRootFolderId !== access.shareRootFolderId ||
      !session.parentId
    )
      throw new NotFoundException("Upload session unavailable");
    await access.authorize(manager, session.parentId, lock);
    if (session.status !== "completed" &&
        !(session.expiresAt && session.expiresAt.getTime() > Date.now()))
      throw new NotFoundException("Upload session unavailable");
  }

  private get selectedSessionColumns(): string {
    return (
      sessionColumns +
      (this.mode === "ssd" ? ',"expectedSha256","tempPath"' : "") +
      (this.access ? ',"shareLinkId","shareRootFolderId"' : "")
    );
  }

  private matchesSessionBinding(
    session: any,
    expectedSha256: string,
    binding: FinalizationBinding,
  ): boolean {
    if (this.mode === "isolated")
      return session.workspaceId === LEGACY_UPLOAD_WORKSPACE_ID;
    return (
      session.workspaceId === SSD_UPLOAD_WORKSPACE_ID &&
      session.expectedSha256 === expectedSha256 &&
      session.tempPath === binding.sourcePath
    );
  }

  private validateBinding(binding: FinalizationBinding): void {
    if (
      binding.temporaryOwnershipKey !== undefined &&
      (typeof binding.temporaryOwnershipKey !== "string" ||
        !hash.test(binding.temporaryOwnershipKey))
    )
      throw new Error("Invalid temporary ownership key");
    if (
      binding.sourceWorkspaceId !== SSD_UPLOAD_WORKSPACE_ID ||
      binding.targetStorageId !== LEGACY_STORAGE_ID
    )
      throw new Error("Invalid finalization identities");
    for (const key of [
      "sourceRoot",
      "sourcePath",
      "targetRoot",
      "temporaryPath",
      "storagePath",
    ] as const) {
      const value = binding[key];
      if (
        typeof value !== "string" ||
        !path.isAbsolute(value) ||
        path.normalize(value) !== value ||
        value.includes("\0") ||
        value.length > 500
      )
        throw new Error("Invalid finalization path");
    }
    for (const key of [
      "sourceDevice",
      "sourceInode",
      "targetDevice",
      "targetInode",
      "sourceDirectoryDevice",
      "sourceDirectoryInode",
      "targetDirectoryDevice",
      "targetDirectoryInode",
    ] as const) {
      if (!/^(0|[1-9][0-9]*)$/.test(binding[key]))
        throw new Error("Invalid filesystem identity");
    }
    if (
      binding.sourceDevice === binding.targetDevice ||
      binding.sourceDirectoryDevice !== binding.sourceDevice ||
      binding.targetDirectoryDevice !== binding.targetDevice ||
      binding.sourceRoot === binding.targetRoot ||
      !binding.sourcePath.startsWith(binding.sourceRoot + path.sep) ||
      !binding.storagePath.startsWith(binding.targetRoot + path.sep) ||
      !binding.temporaryPath.startsWith(binding.targetRoot + path.sep) ||
      path.dirname(binding.temporaryPath) !==
        path.dirname(binding.storagePath) ||
      binding.temporaryPath === binding.storagePath ||
      path.relative(binding.targetRoot, binding.storagePath) !==
        binding.relativeObjectKey ||
      binding.relativeObjectKey
        .split(path.sep)
        .some((part) => !part || part === "." || part === "..") ||
      binding.relativeObjectKey.startsWith(".tmp/") ||
      binding.relativeObjectKey.startsWith(".restore-")
    )
      throw new Error("Invalid finalization placement");
  }

  private operation(row: JournalRow): FinalizationOperation {
    const totalSize = Number(row.totalSize);
    if (!Number.isSafeInteger(totalSize))
      throw new Error("Unsafe finalization size");
    return {
      id: row.id,
      sessionId: row.sessionId,
      userId: row.userId,
      uploadId: row.uploadId,
      filename: row.filename,
      parentId: row.parentId,
      totalSize,
      chunkSize: row.chunkSize,
      totalChunks: row.totalChunks,
      expectedSha256: row.expectedSha256,
      binding: row.binding,
      ...(row.mimeType === undefined
        ? {}
        : {
            mimeType: row.mimeType,
            mimeTypeCheckpointed: row.mimeTypeCheckpointed,
          }),
    };
  }

  private async outcome(
    manager: EntityManager,
    row: JournalRow,
    cancellation = false,
  ): Promise<{ operation: RecoveryOperation; file: FileEntity | null }> {
    if (this.access && (row.state === "cancelling" || row.state === "cancelled"))
      throw new ConflictException("Public upload cancelled");
    const operation = this.operation(row);
    this.validateBinding(operation.binding);
    if (
      ![
        "assembling",
        "verified",
        "publishing",
        "published",
        "committed",
        ...(cancellation ? ["cancelling"] : []),
      ].includes(row.state) ||
      !["pending", "cleaned"].includes(row.cleanupState) ||
      (row.state === "committed") !== (row.fileId !== null) ||
      (row.cleanupState === "cleaned" && row.state !== "committed")
    )
      throw new Error("Ambiguous finalization journal");
    const targetIdentity =
      row.targetArtifactDevice === null && row.targetArtifactInode === null
        ? null
        : {
            device: row.targetArtifactDevice!,
            inode: row.targetArtifactInode!,
          };
    if (
      (targetIdentity &&
        (!/^(0|[1-9][0-9]*)$/.test(targetIdentity.device) ||
          !/^(0|[1-9][0-9]*)$/.test(targetIdentity.inode) ||
          targetIdentity.device !== row.binding.targetDevice)) ||
      (!["assembling", "cancelling"].includes(row.state) && targetIdentity === null)
    )
      throw new Error("Ambiguous finalization target identity");
    const recovery = {
      ...operation,
      state: row.state as RecoveryOperation["state"],
      targetIdentity,
      cleanupState: row.cleanupState,
    };
    const files = await manager.query(
      `SELECT * FROM files WHERE id=$1 OR ("userId"=$2 AND "uploadId"=$3) FOR SHARE`,
      [row.fileId, row.userId, row.uploadId],
    );
    // Once cleaned, ordinary file lifecycle is released. The retained journal remains the commit receipt.
    if (row.cleanupState === "cleaned") {
      const file = files.find((value: FileEntity) => value.id === row.fileId && value.uploadId === row.uploadId);
      if (this.access) {
        const [session] = await manager.query(
          `SELECT ${this.selectedSessionColumns} FROM upload_sessions WHERE id=$1 FOR SHARE`,
          [row.sessionId],
        );
        if (!session || session.status !== "completed" ||
            session.userId !== row.userId || session.uploadId !== row.uploadId ||
            session.parentId !== row.parentId || !file || file.isDeleted || file.isFolder ||
            file.userId !== row.userId || file.uploadId !== row.uploadId ||
            file.parentId !== row.parentId)
          throw new NotFoundException("Uploaded file unavailable");
        await this.authorize(manager, session, false);
      }
      return {
        operation: recovery,
        file: file
          ? Object.assign(new FileEntity(), file, { size: Number(file.size) })
          : null,
      };
    }
    const sessions = await manager.query(
      `SELECT ${this.selectedSessionColumns} FROM upload_sessions WHERE id=$1 FOR SHARE`,
      [row.sessionId],
    );
    const session = sessions[0];
    if (
      sessions.length !== 1 ||
      session.userId !== row.userId ||
      session.uploadId !== row.uploadId ||
      (session.filename !== row.filename &&
        (row.state !== "committed" || !this.canFinalizeOwnerName(session))) ||
      session.parentId !== row.parentId ||
      String(session.totalSize) !== String(row.totalSize) ||
      session.chunkSize !== row.chunkSize ||
      session.totalChunks !== row.totalChunks ||
      session.uploadedCount !== row.totalChunks ||
      String(session.uploadedSize) !== String(row.totalSize) ||
      !session.accountingInitialized ||
      !this.matchesSessionBinding(session, row.expectedSha256, row.binding) ||
      (row.state === "committed"
        ? session.status !== "completed"
        : !["pending", "uploading"].includes(session.status))
    )
      throw new Error("Ambiguous finalization session outcome");
    // Startup recovery has no proof. It can only clean an already committed
    // public operation. Resuming publication requires a fresh scoped request.
    if (cancellation) {
      if (this.access || this.mode !== "ssd" || (session.origin !== "public" && !(this.versionPublication && session.origin === "owner")) || row.state === "committed")
        throw new Error("Not a pending public SSD operation");
    } else if (this.access || row.state !== "committed")
      await this.authorize(manager, session, false);
    if (row.state !== "committed") {
      if (files.length) throw new Error("Ambiguous uncommitted File outcome");
      return { operation: recovery, file: null };
    }
    const file = files[0];
    if (
      files.length !== 1 ||
      file.id !== row.fileId ||
      file.userId !== row.userId ||
      file.uploadId !== row.uploadId ||
      file.name !== row.filename ||
      String(file.size) !== String(row.totalSize) ||
      file.checksum !== row.expectedSha256 ||
      file.parentId !== row.parentId ||
      file.isFolder ||
      file.isDeleted ||
      file.storageLocationId !== row.binding.targetStorageId ||
      file.relativeObjectKey !== row.binding.relativeObjectKey ||
      file.storagePath !== row.binding.storagePath ||
      (row.mimeType !== undefined && file.mimeType !== row.mimeType)
    )
      throw new Error("Ambiguous committed File outcome");
    return {
      operation: recovery,
      file: Object.assign(new FileEntity(), file, {
        size: operation.totalSize,
      }),
    };
  }

  async lookup(
    id: string,
  ): Promise<{ operation: RecoveryOperation; file: FileEntity | null }> {
    if (!uuid.test(id)) throw new Error("Invalid operation identity");
    // A primary transaction and row locks give one authoritative outcome; never infer commit from an exception.
    return this.db.transaction(async (manager) => {
      const [row]: JournalRow[] = await manager.query(
        `SELECT * FROM ssd_finalization_operations WHERE id=$1 FOR UPDATE`,
        [id],
      );
      if (!row) throw new Error("Unknown finalization operation");
      return this.outcome(manager, row);
    });
  }

  async recordTarget(id: string, identity: ArtifactIdentity): Promise<void> {
    if (
      !uuid.test(id) ||
      !/^(0|[1-9][0-9]*)$/.test(identity.device) ||
      !/^(0|[1-9][0-9]*)$/.test(identity.inode)
    )
      throw new Error("Invalid target identity checkpoint");
    await this.db.transaction(async (manager) => {
      await this.requireDurability(manager);
      const [row]: JournalRow[] = await manager.query(
        `SELECT * FROM ssd_finalization_operations WHERE id=$1 FOR UPDATE`,
        [id],
      );
      if (
        !row ||
        row.state !== "assembling" ||
        identity.device !== row.binding.targetDevice
      )
        throw new Error(
          "Target identity checkpoint requires assembling operation",
        );
      if (
        row.targetArtifactDevice !== null ||
        row.targetArtifactInode !== null
      ) {
        if (
          row.targetArtifactDevice !== identity.device ||
          row.targetArtifactInode !== identity.inode
        )
          throw new Error("Target identity checkpoint is immutable");
        return;
      }
      await manager.query(
        `UPDATE ssd_finalization_operations SET "targetArtifactDevice"=$2,"targetArtifactInode"=$3,"updatedAt"=now() WHERE id=$1`,
        [id, identity.device, identity.inode],
      );
    });
  }

  async recordMimeType(id: string, mimeType: string): Promise<void> {
    if (
      !uuid.test(id) ||
      typeof mimeType !== "string" ||
      mimeType.length > 255 ||
      mimeType.trim() !== mimeType ||
      !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mimeType)
    )
      throw new Error("Invalid MIME checkpoint");
    await this.db.transaction(async (manager) => {
      await this.requireDurability(manager);
      const [row]: JournalRow[] = await manager.query(
        `SELECT * FROM ssd_finalization_operations WHERE id=$1 FOR UPDATE`,
        [id],
      );
      if (!row || row.state !== "verified")
        throw new Error("MIME checkpoint requires verified operation");
      await this.outcome(manager, row);
      if (row.mimeTypeCheckpointed) {
        if (row.mimeType !== mimeType)
          throw new Error("Finalization MIME checkpoint is immutable");
        return;
      }
      await manager.query(
        `UPDATE ssd_finalization_operations SET "mimeType"=$2,"mimeTypeCheckpointed"=true,"updatedAt"=now() WHERE id=$1`,
        [id, mimeType],
      );
    });
  }

  get versioningEnabled(): boolean { return this.versionPublication && this.mode==="ssd" && !this.access; }

  /** Explicit owner cancellation, or expiry cleanup, of an exact pending
   * journal. Durable intent precedes all filesystem removal and fences commit. */
  async requestVersionCancellation(userId:number,sessionId:number,expiredOnly:boolean): Promise<string | undefined> {
    if (!this.versioningEnabled) return undefined;
    return this.db.transaction(async manager => {
      await this.requireDurability(manager);
      const [journal]=await manager.query(`SELECT id,state FROM ssd_finalization_operations WHERE "sessionId"=$1 AND "userId"=$2 AND "cleanupState"='pending' FOR UPDATE`,[sessionId,userId]);
      if(!journal || journal.state==="committed") return undefined;
      const [session]=await manager.query(`SELECT "expiresAt"<=clock_timestamp() AS expired FROM upload_sessions WHERE id=$1 AND "userId"=$2 AND origin='owner' AND status IN ('pending','uploading') FOR UPDATE`,[sessionId,userId]);
      if(!session || (expiredOnly && !session.expired)) return undefined;
      // Use the journal -> session -> owner lock order of publication. A
      // receipt may authorize expiry only for this exact, still-pending owner.
      const [owner] = await manager.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [userId]);
      if (!owner) return undefined;
      const [intent]=await manager.query(`SELECT id,"cancelRequested" FROM file_version_operations WHERE "sessionId"=$1 AND "userId"=$2 AND kind='replace' AND state='reserved' FOR UPDATE`,[sessionId,userId]);
      if (intent) {
        if(!intent.cancelRequested) await manager.query(`UPDATE file_version_operations SET "cancelRequested"=true,"updatedAt"=now() WHERE id=$1`,[intent.id]);
      } else {
        // A separate immutable receipt authorizes only this ordinary SSD
        // operation. A replacement must continue through its version intent.
        const [other] = await manager.query(`SELECT id FROM file_version_operations WHERE "sessionId"=$1`, [sessionId]);
        if (other) throw new ConflictException("Version cancellation state unavailable");
        await manager.query(`INSERT INTO ssd_owner_cancellation_requests ("operationId","sessionId","userId")
          VALUES ($1,$2,$3) ON CONFLICT ("operationId") DO NOTHING`, [journal.id,sessionId,userId]);
      }
      return journal.id;
    });
  }

  async versionCancellationCandidate(): Promise<string | undefined> {
    if(!this.versioningEnabled) return undefined;
    // The global journal is a single writer barrier. Prioritize its exact
    // expired ordinary owner session, independently of the bounded generic
    // cleanup page. Selection itself never removes data or releases quota.
    const [row] = await this.db.query(`SELECT j.id,j."sessionId",j."userId",
      (v.id IS NULL AND c."operationId" IS NULL AND s."expiresAt"<=clock_timestamp()) AS "requestExpiry"
      FROM ssd_finalization_operations j JOIN upload_sessions s ON s.id=j."sessionId"
      LEFT JOIN file_version_operations v ON v."sessionId"=s.id AND v."userId"=s."userId"
      LEFT JOIN ssd_owner_cancellation_requests c ON c."operationId"=j.id
        AND c."sessionId"=s.id AND c."userId"=s."userId"
      JOIN users u ON u.id=s."userId"
      WHERE j."cleanupState"='pending' AND j.state IN ('assembling','verified','publishing','published','cancelling')
        AND j."fileId" IS NULL AND s.origin='owner' AND s."workspaceId"=$1
        AND s.status IN ('pending','uploading') AND s."userId"=j."userId" AND s."uploadId"=j."uploadId"
        AND ((v.kind='replace' AND v.state='reserved' AND
          (j.state='cancelling' OR v."cancelRequested" OR s."expiresAt"<=clock_timestamp() OR NOT u."isActive"))
          OR (v.id IS NULL AND (c."operationId" IS NOT NULL OR s."expiresAt"<=clock_timestamp())))
      LIMIT 1`, [SSD_UPLOAD_WORKSPACE_ID]);
    if (row?.requestExpiry === true) {
      // Re-read expiry and ownership after locks; the immutable request's DB
      // trigger compares the exact operation/session/source before admission.
      const requested = await this.requestVersionCancellation(row.userId,row.sessionId,true);
      if (requested !== row.id) return undefined;
    }
    return row?.id;
  }

  // Maintenance only. The API store cannot convert an authorization failure
  // (for example an expired proof) into permission to erase a pending upload.
  private async cancellationSnapshot(manager: EntityManager, id: string): Promise<RecoveryOperation> {
    if (this.access || this.mode !== "ssd" || !uuid.test(id))
      throw new Error("Invalid cancellation context");
    const [row]: JournalRow[] = await manager.query(
      `SELECT * FROM ssd_finalization_operations WHERE id=$1 FOR UPDATE`, [id],
    );
    if (!row || row.cleanupState !== "pending" || row.fileId !== null || row.state === "committed")
      throw new Error("Finalization is not cancellable");
    if ((row.state === "cancelling") !== (row.cancellationTransaction != null))
      throw new Error("Ambiguous cancellation checkpoint");
    const [session] = await manager.query(
      `SELECT origin,"shareLinkId", "expiresAt" <= clock_timestamp() AS expired
       FROM upload_sessions WHERE id=$1 AND "workspaceId"=$2 FOR UPDATE`,
      [row.sessionId, SSD_UPLOAD_WORKSPACE_ID],
    );
    if (!session || (session.origin!=="public" && !this.versionPublication)) throw new Error("Public SSD session unavailable");
    if (session.origin==="owner") {
      const [version]=await manager.query(`SELECT v."cancelRequested",u."isActive" FROM file_version_operations v JOIN users u ON u.id=v."userId"
        WHERE v."sessionId"=$1 AND v."userId"=$2 AND v.kind='replace' AND v.state='reserved' FOR UPDATE OF v,u`,[row.sessionId,row.userId]);
      if (version) {
        if (row.state!=="cancelling" && !version.cancelRequested && !session.expired && version.isActive)
          throw new Error("Owner replacement may still resume");
      } else {
        const [request] = await manager.query(`SELECT "operationId" FROM ssd_owner_cancellation_requests
          WHERE "operationId"=$1 AND "sessionId"=$2 AND "userId"=$3
          AND NOT EXISTS (SELECT 1 FROM file_version_operations WHERE "sessionId"=$2)`,
          [row.id,row.sessionId,row.userId]);
        if (!request) throw new Error("Owner upload may still resume");
      }
    } else if (row.state !== "cancelling" && !session.expired) {
      const [share] = await manager.query(
        `SELECT id FROM share_links WHERE id=$1 AND "userId"=$2
         AND (NOT "isActive" OR "expiresAt" <= clock_timestamp()) FOR UPDATE`,
        [session.shareLinkId, row.userId],
      );
      if (!share) throw new Error("Public upload may still resume");
    }
    const { operation } = await this.outcome(manager, row, true);
    const { binding } = operation;
    const references = await manager.query(
      `SELECT id FROM files WHERE "storagePath" IN ($1,$2)
         OR ("storageLocationId"=$3 AND "relativeObjectKey" IN ($4,$5)) LIMIT 1 FOR SHARE`,
      [binding.storagePath, binding.temporaryPath, binding.targetStorageId,
        binding.relativeObjectKey, path.relative(binding.targetRoot, binding.temporaryPath)],
    );
    if (references.length) throw new Error("Cancellation target is referenced");
    if(this.versionPublication) {
      const [other]=await manager.query(`SELECT EXISTS(SELECT 1 FROM file_versions WHERE "storageLocationId"=$1 AND "relativeObjectKey" IN ($2,$3))
        OR EXISTS(SELECT 1 FROM file_version_cleanup WHERE "storageLocationId"=$1 AND "relativeObjectKey" IN ($2,$3)) AS referenced`,[binding.targetStorageId,binding.relativeObjectKey,path.relative(binding.targetRoot,binding.temporaryPath)]);
      if(other.referenced) throw new Error("Cancellation target is referenced");
    }
    if (row.state === "cancelling") {
      const bytes = row.cancellationBytes == null ? null : Number(row.cancellationBytes);
      if ((bytes === null) !== (operation.targetIdentity === null) ||
          (bytes !== null && (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > operation.totalSize)))
        throw new Error("Invalid cancellation size checkpoint");
      operation.cancellationBytes = bytes;
    }
    return operation;
  }

  inspectCancellation(id: string): Promise<RecoveryOperation> {
    return this.db.transaction(manager => this.cancellationSnapshot(manager, id));
  }

  async beginCancellation(operation: RecoveryOperation, bytes: number | null): Promise<RecoveryOperation> {
    return this.db.transaction(async manager => {
      await this.requireDurability(manager);
      const current = await this.cancellationSnapshot(manager, operation.id);
      if (!isDeepStrictEqual(current, operation))
        throw new Error("Cancellation journal changed during acquisition");
      if (current.state !== "cancelling") {
        const [checkpoint] = await manager.query(
          `WITH changed AS (
             UPDATE ssd_finalization_operations SET state='cancelling',"cancellationBytes"=$2,"updatedAt"=now()
             WHERE id=$1 RETURNING state,"cancellationTransaction","cleanupState"
           ) SELECT 1 FROM changed WHERE state='cancelling' AND "cleanupState"='pending'
             AND "cancellationTransaction"=pg_current_xact_id()`,
          [operation.id, bytes],
        );
        if (!checkpoint) throw new Error("Missing durable cancellation checkpoint");
        return { ...operation, state: "cancelling" as const, cancellationBytes: bytes };
      }
      return current;
    });
  }

  async finishCancellation(operation: RecoveryOperation): Promise<void> {
    // Cleanup has synced both directories. Release the reservation and
    // discard the active manifest atomically, without touching storageUsed.
    await this.db.transaction(async manager => {
      await this.requireDurability(manager);
      const current = await this.cancellationSnapshot(manager, operation.id);
      if (current.state !== "cancelling" || !isDeepStrictEqual(current, operation))
        throw new Error("Cancellation intent is missing or changed");
      await manager.query(
        `UPDATE ssd_finalization_operations SET state='cancelled',"cleanupState"='cleaned',"updatedAt"=now() WHERE id=$1`,
        [operation.id],
      );
      await manager.query(
        `UPDATE upload_sessions SET status='aborted',"updatedAt"=now() WHERE id=$1`, [operation.sessionId],
      );
      await manager.query('DELETE FROM upload_chunks WHERE "sessionId"=$1', [operation.sessionId]);
    });
  }

  async finishCleanup(id: string): Promise<void> {
    if (!uuid.test(id)) throw new Error("Invalid operation identity");
    // Caller holds the filesystem fence and has synced the verified HDD object and owned chunk removals.
    await this.db.transaction(async (manager) => {
      await this.requireDurability(manager);
      const [row]: JournalRow[] = await manager.query(
        `SELECT * FROM ssd_finalization_operations WHERE id=$1 FOR UPDATE`,
        [id],
      );
      if (!row || row.state !== "committed")
        throw new Error("Cleanup requires authoritative committed outcome");
      if (row.cleanupState === "cleaned") return;
      await this.outcome(manager, row);
      await manager.query(
        `SELECT id FROM upload_sessions WHERE id=$1 FOR UPDATE`,
        [row.sessionId],
      );
      await manager.query(
        `UPDATE ssd_finalization_operations SET "cleanupState"='cleaned',"updatedAt"=now() WHERE id=$1`,
        [id],
      );
      await manager.query(`DELETE FROM upload_chunks WHERE "sessionId"=$1`, [
        row.sessionId,
      ]);
    });
  }

  async *pending(): AsyncIterable<string> {
    let after = "";
    while (true) {
      const rows: Array<{ id: string }> = await this.db.query(
        `SELECT id FROM ssd_finalization_operations WHERE "cleanupState"='pending' AND id::text>$1 ORDER BY id LIMIT 128`,
        [after],
      );
      if (!rows.length) return;
      for (const row of rows) {
        after = row.id;
        yield row.id;
      }
    }
  }

  async begin(input: {
    id: string;
    userId: number;
    uploadId: string;
    expectedSha256: string;
    binding: FinalizationBinding;
  }): Promise<FinalizationOperation> {
    if (
      !uuid.test(input.id) ||
      !uuid.test(input.uploadId) ||
      !Number.isSafeInteger(input.userId) ||
      input.userId <= 0 ||
      input.expectedSha256.length !== 64 ||
      !hash.test(input.expectedSha256)
    )
      throw new Error("Invalid finalization request");
    this.validateBinding(input.binding);
    if (
      input.binding.sourcePath !==
        path.join(input.binding.sourceRoot, input.uploadId) ||
      input.binding.relativeObjectKey !==
        `${input.userId}/${input.id}.ssd-finalized` ||
      input.binding.temporaryPath !==
        path.join(
          input.binding.targetRoot,
          String(input.userId),
          `.${input.id}.assembling`,
        )
    )
      throw new Error("Invalid isolated finalization paths");
    return this.db.transaction(async (manager) => {
      await this.requireDurability(manager);
      const sessions = await manager.query(
        `SELECT ${this.selectedSessionColumns} FROM upload_sessions WHERE "userId"=$1 AND "uploadId"=$2 AND origin=$3 FOR UPDATE`,
        [input.userId, input.uploadId, this.access ? "public" : "owner"],
      );
      if (sessions.length !== 1)
        throw new Error("Unique owned upload session required");
      const session = sessions[0];
      const totalSize = Number(session.totalSize);
      if (
        !this.matchesSessionBinding(
          session,
          input.expectedSha256,
          input.binding,
        ) ||
        !["pending", "uploading"].includes(session.status) ||
        !session.accountingInitialized ||
        !Number.isSafeInteger(totalSize) ||
        totalSize <= 0 ||
        !Number.isSafeInteger(session.chunkSize) ||
        session.chunkSize <= 0 ||
        !Number.isSafeInteger(session.totalChunks) ||
        session.totalChunks <= 0 ||
        session.totalChunks !== Math.ceil(totalSize / session.chunkSize) ||
        session.uploadedCount !== session.totalChunks ||
        Number(session.uploadedSize) !== totalSize ||
        (session.expiresAt &&
          new Date(session.expiresAt).getTime() <= Date.now())
      )
        throw new Error("Upload manifest metadata is not complete");
      if (
        (
          await manager.query(
            `SELECT 1 FROM files WHERE "userId"=$1 AND "uploadId"=$2`,
            [input.userId, input.uploadId],
          )
        ).length
      )
        throw new Error("Upload already has a File");
      const layout = (
        await manager.query(
          `SELECT count(*)::int AS count, min("chunkIndex") AS minimum, max("chunkIndex") AS maximum,
        COALESCE(sum("byteSize"),0)::text AS bytes,
        count(*) FILTER (WHERE sha256 !~ '^[0-9a-f]{64}$' OR "chunkIndex">=$2 OR "byteSize" <> CASE WHEN "chunkIndex"=$2-1 THEN $3::bigint-"chunkIndex"::bigint*$4 ELSE $4 END)::int AS invalid
        FROM upload_chunks WHERE "sessionId"=$1`,
          [session.id, session.totalChunks, totalSize, session.chunkSize],
        )
      )[0];
      if (
        layout.count !== session.totalChunks ||
        layout.minimum !== 0 ||
        layout.maximum !== session.totalChunks - 1 ||
        Number(layout.bytes) !== totalSize ||
        layout.invalid !== 0
      )
        throw new Error("Upload chunk manifest is invalid");
      await this.validateOwnerAndParent(
        manager,
        input.userId,
        session,
      );
      if (this.versionPublication && !this.access)
        await lockedReplacementTarget(manager, session);
      if (this.access) {
        const name = await allocateNamespaceName(
          manager, input.userId, session.parentId, session.filename, "file",
        );
        if (name !== session.filename)
          throw new ConflictException("Upload destination already exists");
      }
      // TypeORM query errors retain their parameters. Never surface the
      // private temporary-ownership key through an exception or an API.
      const [row] = await manager.query(
        `INSERT INTO ssd_finalization_operations
        (id,"sessionId","userId","uploadId",filename,"parentId","totalSize","chunkSize","totalChunks","expectedSha256",binding)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) RETURNING *`,
        [
          input.id,
          session.id,
          input.userId,
          session.uploadId,
          session.filename,
          session.parentId,
          totalSize,
          session.chunkSize,
          session.totalChunks,
          input.expectedSha256,
          JSON.stringify(input.binding),
        ],
      ).catch((error: unknown) => {
        // Independent processes, or a previous committed receipt awaiting
        // cleanup, can legitimately occupy the one durable HDD writer slot.
        // Only its exact constraint is retryable. Never expose query params.
        const pg = error as { code?: string; constraint?: string } | null;
        if (pg?.code === "23505" && pg.constraint === "UQ_ssd_finalization_active")
          throw Object.assign(new Error("Isolated finalizer is busy"), { code: "23505" });
        if (input.binding.temporaryOwnershipKey !== undefined)
          throw new Error("SSD finalization reservation was not confirmed");
        throw error;
      });
      await manager.query(
        `INSERT INTO ssd_finalization_chunks ("operationId","chunkIndex","byteSize",sha256)
        SELECT $1,"chunkIndex","byteSize",sha256 FROM upload_chunks WHERE "sessionId"=$2`,
        [input.id, session.id],
      );
      return this.operation(row);
    });
  }

  async *chunks(operationId: string): AsyncIterable<FinalizationChunk> {
    if (!uuid.test(operationId)) throw new Error("Invalid operation identity");
    let after = -1;
    while (true) {
      const rows: FinalizationChunk[] = await this.db.query(
        `SELECT "chunkIndex","byteSize",sha256 FROM ssd_finalization_chunks
        WHERE "operationId"=$1 AND "chunkIndex">$2 ORDER BY "chunkIndex" LIMIT 128`,
        [operationId, after],
      );
      if (!rows.length) return;
      for (const row of rows) {
        after = row.chunkIndex;
        yield row;
      }
    }
  }

  async transition(
    operationId: string,
    from: "assembling" | "verified" | "publishing",
    to: "verified" | "publishing" | "published",
  ): Promise<void> {
    await this.db.transaction(async (manager) => {
      await this.requireDurability(manager);
      const rows = await manager.query(
        `WITH changed AS (UPDATE ssd_finalization_operations SET state=$3,"updatedAt"=now() WHERE id=$1 AND state=$2 RETURNING id) SELECT id FROM changed`,
        [operationId, from, to],
      );
      if (rows.length !== 1) throw new Error("Finalization state conflict");
    });
  }

  private async requireDurability(manager: EntityManager): Promise<void> {
    await manager.query(`SET LOCAL synchronous_commit = on`);
    const [settings] = await manager.query(
      `SELECT current_setting('fsync') AS fsync`,
    );
    if (settings.fsync !== "on")
      throw new Error("Durable finalization requires PostgreSQL fsync=on");
  }

  private async validateOwnerAndParent(
    manager: EntityManager,
    userId: number,
    session: UploadSessionEntity,
  ): Promise<void> {
    const [owner] = await manager.query(
      `SELECT "storageUsed","storageQuota","isActive" FROM users WHERE id=$1 FOR UPDATE`,
      [userId],
    );
    if (!owner || !owner.isActive)
      throw new Error("Finalization owner unavailable");
    await this.authorize(manager, session, true);
    const parentId = session.parentId;
    if (parentId !== null) {
      const [parent] = await manager.query(
        `SELECT "userId","isDeleted" FROM folders WHERE id=$1 FOR UPDATE`,
        [parentId],
      );
      if (!parent || parent.userId !== userId || parent.isDeleted)
        throw new NotFoundException("Finalization parent unavailable");
      // All owner namespace writers hold the user row first. Check exactly
      // the same root-reachable, live-mirror chain as ordinary file reads,
      // both before reserving the journal and at metadata publication.
      try {
        await assertVisibleAncestors(manager, userId, parentId);
      } catch (error) {
        if (error instanceof NotFoundException)
          throw new NotFoundException("Finalization parent unavailable");
        throw error;
      }
    }
  }

  async commit(operationId: string,startedAt?:number): Promise<FileEntity> {
    let newCommittedBytes = 0;
    const result = await this.db.transaction(async (manager) => {
      await this.requireDurability(manager);
      const [row]: JournalRow[] = await manager.query(
        `SELECT * FROM ssd_finalization_operations WHERE id=$1 FOR UPDATE`,
        [operationId],
      );
      if (row?.state === "committed") {
        const result = await this.outcome(manager, row);
        if (!result.file) throw new Error("Committed File no longer available");
        return result.file;
      }
      if (!row || row.state !== "published")
        throw new Error("Finalization requires published operation");
      if (this.mode === "ssd" && !row.mimeTypeCheckpointed)
        throw new Error("SSD commit requires durable MIME checkpoint");
      await this.outcome(manager, row);
      const [session] = await manager.query(
        `SELECT ${this.selectedSessionColumns}, "expiresAt"<=clock_timestamp() AS "expired" FROM upload_sessions WHERE id=$1 FOR UPDATE`,
        [row.sessionId],
      );
      const operation = this.operation(row);
      this.validateBinding(operation.binding);
      if (
        !session ||
        !["pending", "uploading"].includes(session.status) ||
        session.userId !== row.userId ||
        session.uploadId !== row.uploadId ||
        session.filename !== row.filename ||
        session.parentId !== row.parentId ||
        String(session.totalSize) !== String(row.totalSize) ||
        session.chunkSize !== row.chunkSize ||
        session.totalChunks !== row.totalChunks ||
        session.uploadedCount !== row.totalChunks ||
        String(session.uploadedSize) !== String(row.totalSize) ||
        !session.accountingInitialized ||
        !this.matchesSessionBinding(session, row.expectedSha256, row.binding)
      )
        throw new Error("Finalization session changed");
      // A stale ordinary-owner recovery must not publish after authoritative
      // expiry, even if maintenance has not yet written a cancellation receipt.
      if (this.versioningEnabled && session.expired === true)
        throw new ConflictException("Upload session expired");
      await this.validateOwnerAndParent(
        manager,
        row.userId,
        session,
      );
      if (this.versioningEnabled) {
        const [request] = await manager.query(`SELECT 1 FROM ssd_owner_cancellation_requests
          WHERE "operationId"=$1 AND "sessionId"=$2 AND "userId"=$3`, [row.id,row.sessionId,row.userId]);
        if (request) throw new ConflictException("Upload cancellation requested");
      }
      // The session reservation is already part of the shared accounting;
      // commit only transfers it into storageUsed, so the guard checks
      // total commitment coverage (uploads and copies included).
      const accounting = await readStorageCommitments(manager, row.userId);
      if (!canAddStorageBytes(accounting, 0n))
        throw new Error("Finalization quota exceeded");
      if (
        (
          await manager.query(
            `SELECT 1 FROM files WHERE "userId"=$1 AND "uploadId"=$2`,
            [row.userId, row.uploadId],
          )
        ).length
      )
        throw new Error("Upload already has a File");
      const replacement = this.versionPublication && !this.access
        ? await lockedReplacementTarget(manager, session) : undefined;
      const chosenName = replacement?.name ?? await allocateNamespaceName(
        manager, row.userId, row.parentId, row.filename, "file",
      );
      if (chosenName !== session.filename && !this.canFinalizeOwnerName(session))
        throw new ConflictException("Upload destination already exists");
      const id: number = replacement?.id ?? (await manager.query(
        `SELECT nextval(pg_get_serial_sequence('files','id'))::int AS id`,
      ))[0].id;
      await manager.query(
        `UPDATE ssd_finalization_operations SET state='committed',"fileId"=$2,filename=$3,"updatedAt"=now() WHERE id=$1`,
        [operationId, id, chosenName],
      );
      const file = replacement ? await publishVerifiedReplacement(manager, replacement, {
        storageLocationId: row.binding.targetStorageId, relativeObjectKey: row.binding.relativeObjectKey,
        storagePath: row.binding.storagePath, size: String(row.totalSize), mimeType: row.mimeType ?? "application/octet-stream",
        sha256: row.expectedSha256, uploadId: row.uploadId,
      }) : (await manager.query(
        `INSERT INTO files
        (id,name,"storagePath","storageLocationId","relativeObjectKey",size,"mimeType",checksum,"parentId","userId","uploadId"${this.mode === "ssd" ? ',"contentGeneration","contentSha256","contentSize"' : ""})
        VALUES ($1,$2,$3,$4,$5,$6,$11,$7,$8,$9,$10${this.mode === "ssd" ? ",gen_random_uuid(),$7::text,$6" : ""}) RETURNING *`,
        [
          id,
          chosenName,
          row.binding.storagePath,
          row.binding.targetStorageId,
          row.binding.relativeObjectKey,
          row.totalSize,
          row.expectedSha256,
          row.parentId,
          row.userId,
          row.uploadId,
          row.mimeType ?? "application/octet-stream",
        ],
      ))[0];
      await manager.query(
        `UPDATE users SET "storageUsed"="storageUsed"+$2::bigint,"updatedAt"=now() WHERE id=$1`,
        [row.userId, row.totalSize],
      );
      await manager.query(
        `UPDATE upload_sessions SET status='completed',"updatedAt"=now() WHERE id=$1`,
        [row.sessionId],
      );
      // Locks prevent revocation and moves, but a proof or link can still
      // expire while waiting for namespace allocation or quota updates.
      if (this.activityRecording) {
        await recordFileActivity(manager,row.userId,id,
          replacement ? "replace" : session.origin === "public" ? "public-upload" : "upload",
          replacement ? `replace:${replacement.operationId}` : `upload:${id}`);
      }
      if (this.access) await this.authorize(manager, session, false);
      if (this.mode === "ssd") newCommittedBytes = operation.totalSize;
      return Object.assign(new FileEntity(), file, {
        size: operation.totalSize,
      });
    });
    if (newCommittedBytes > 0) recordStorageBytes("durable", newCommittedBytes,startedAt);
    return result;
  }
}
