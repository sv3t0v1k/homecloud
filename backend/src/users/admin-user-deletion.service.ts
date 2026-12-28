import { FILE_VERSION_PUBLICATION, queueVersionedFilesForDeletion } from "../files/file-version-store";
import {
  ConflictException,
  Injectable,
  Optional,
  Inject,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  UnauthorizedException,
} from "@nestjs/common";
import { DataSource, EntityManager } from "typeorm";

import { UserEntity, UserRole } from "../entities/user.entity";
import { FileEntity } from "../entities/file.entity";
import { UploadSessionEntity } from "../entities/upload-session.entity";
import { UploadWorkspaceEntity } from "../entities/upload-workspace.entity";
import {
  UserDeletionCleanupPayload,
  UserDeletionEntity,
} from "../entities/user-deletion.entity";
import {
  LEGACY_UPLOAD_WORKSPACE,
  LEGACY_UPLOAD_WORKSPACE_ID,
  UploadWorkspaceResolver,
} from "../uploads/upload-workspace";
import { StorageService } from "../storage/storage.service";
import { hasActiveAuthFamily } from "../auth/auth-family";
import { lockSessionUser, revokeLockedUserSessions } from "../auth/session-revocation";
import { lockAdminTransactions } from "./admin-transaction-lock";
import { assertAdminActor, AdminActor, validateActorIdentity } from "./admin-users-read.service";
import { parseAdminUserId, parseAdminPrivateShareRevocation } from "./dtos/admin-user.dto";
import { normalizeUserEmail } from "./user-email";
import { revokeAlternativeUserAccess } from "./account-access-revocation";

// New private-access admin actions use the current verified JWT family.
type AdminPrivateShareActor = AdminActor & { authFamilyId?: string };

export interface AdminUserDeletionResult {
  deleted: true;
  cleanupPending: boolean;
}

@Injectable()
export class AdminUserDeletionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AdminUserDeletionService.name);
  private readonly workspaceResolver: UploadWorkspaceResolver;

  constructor(
    private readonly database: DataSource,
    private readonly storage: StorageService,
    @Optional() @Inject(FILE_VERSION_PUBLICATION) private readonly versionPublication=false,
  ) {
    this.workspaceResolver = new UploadWorkspaceResolver(storage);
  }

  onModuleInit(): Promise<void> {
    return this.resumeCleanup();
  }

  onModuleDestroy(): void {
    this.workspaceResolver.close();
  }

  // Count includes every unrevoked outgoing grant, including temporarily
  // hidden or inactive targets. The administrator receives no file metadata.
  async privateShareSummary(actor: AdminPrivateShareActor, rawId: unknown): Promise<{ activeOutgoing: number }> {
    return this.database.transaction("READ COMMITTED", async manager => {
      validateActorIdentity(actor);
      // The JWT guard precedes transaction admission. Hold the same shared
      // user lock that logout/session revocation takes exclusively; recheck
      // both the current role/version and the particular access family.
      const current = await manager.findOne(UserEntity, {
        select: { id:true, role:true, isActive:true, sessionVersion:true, legacyAccessRevoked:true },
        where: { id:actor.userId },
        lock: { mode:"pessimistic_read" },
      });
      assertAdminActor(actor,current);
      await this.assertPrivateShareFamily(manager,actor,current!);
      const id = parseAdminUserId(rawId);
      const [row] = await manager.query(
        `SELECT (SELECT count(*)::int FROM private_share_grants
          WHERE "ownerUserId" = u.id AND "revokedAt" IS NULL) AS "activeOutgoing"
         FROM users u WHERE u.id = $1`, [id]);
      if (!row) throw new NotFoundException({ code: "USER_NOT_FOUND", message: "User not found" });
      return { activeOutgoing: row.activeOutgoing };
    });
  }

  // This is an independent, explicitly confirmed revocation, never deletion.
  async revokeOutgoingPrivateShares(actor: AdminPrivateShareActor, rawId: unknown, rawBody: unknown): Promise<{ revokedCount: number }> {
    validateActorIdentity(actor);
    // Reject ordinary users before acquiring the global administrative lock.
    const current = await this.database.manager.findOne(UserEntity, {
      select: { id: true, role: true, isActive: true, sessionVersion: true },
      where: { id: actor.userId },
    });
    assertAdminActor(actor, current);
    const id = parseAdminUserId(rawId);
    const confirmation = parseAdminPrivateShareRevocation(rawBody);
    return this.database.transaction("READ COMMITTED", async manager => {
      await lockAdminTransactions(manager);
      const locked = await this.lockUsers(manager, actor, id);
      await this.assertPrivateShareFamily(manager, actor, locked.get(actor.userId)!);
      const target = locked.get(id);
      if (!target) throw new NotFoundException({ code: "USER_NOT_FOUND", message: "User not found" });
      if (await normalizeUserEmail(manager, confirmation) !== target.email) {
        throw new ConflictException({ code: "ADMIN_CONFIRMATION_MISMATCH", message: "Account confirmation does not match" });
      }
      // Grant creation uses the same ascending user locks and cannot race
      // between this update and its commit. A later new grant will still block
      // the separate deletion action.
      const [result] = await manager.query(
        `WITH revoked AS (
           UPDATE private_share_grants SET "revokedAt" = GREATEST(clock_timestamp(), "createdAt")
           WHERE "ownerUserId" = $1 AND "revokedAt" IS NULL RETURNING 1
         ) SELECT count(*)::int AS "revokedCount" FROM revoked`, [id]);
      return { revokedCount: result.revokedCount };
    });
  }

  // Caller already revalidated the admin account under the user-row lock.
  // Never authorize a revoked individual auth family just because account
  // sessionVersion has not changed; legacy JWTs have their own cutoff flag.
  private async assertPrivateShareFamily(manager: EntityManager, actor: AdminPrivateShareActor, user: Pick<UserEntity,"legacyAccessRevoked">): Promise<void> {
    const active = actor.authFamilyId === undefined
      ? user.legacyAccessRevoked === false
      : await hasActiveAuthFamily(manager, actor.userId, actor.authFamilyId);
    if (!active) throw new UnauthorizedException({ code: "UNAUTHORIZED", message: "Unauthorized" });
  }

  private async lockUsers(manager: EntityManager, actor: AdminActor, id: number): Promise<Map<number, UserEntity>> {
    const locked = new Map<number, UserEntity>();
    for (const userId of [...new Set([actor.userId, id])].sort((a,b) => a-b)) {
      const user = await lockSessionUser(manager, userId);
      if (user) locked.set(userId, user);
    }
    assertAdminActor(actor, locked.get(actor.userId) ?? null);
    return locked;
  }

  async delete(
    actor: AdminActor,
    rawId: unknown,
  ): Promise<AdminUserDeletionResult> {
    validateActorIdentity(actor);

    const current = await this.database.manager.findOne(UserEntity, {
      select: {
        id: true,
        role: true,
        isActive: true,
        sessionVersion: true,
      },
      where: { id: actor.userId },
    });

    assertAdminActor(actor, current);
    const id = parseAdminUserId(rawId);

    const payload = await this.database.transaction(
      "READ COMMITTED",
      async (manager) => {
        await lockAdminTransactions(manager);

        const locked = await this.lockUsers(manager, actor, id);
        const target = locked.get(id);

        if (!target) {
          const retained = await manager.findOne(UserDeletionEntity, {
            where: { userId: id },
          });

          if (retained) return retained.payload;

          throw new NotFoundException({
            code: "USER_NOT_FOUND",
            message: "User not found",
          });
        }

        if (target.id === actor.userId) {
          throw new ConflictException({
            code: "CANNOT_DELETE_SELF",
            message: "The current administrator cannot delete their own account",
          });
        }

        if (target.role === UserRole.ADMIN && target.isActive) {
          const activeAdmins = await manager.count(UserEntity, {
            where: { role: UserRole.ADMIN, isActive: true },
          });

          if (activeAdmins <= 1) {
            throw new ConflictException({
              code: "LAST_ACTIVE_ADMIN",
              message: "The last active administrator cannot be removed",
            });
          }
        }

        // A grant can be temporarily inaccessible (trash/disabled account)
        // and still must be explicitly revoked. Never silently revoke while
        // deleting the owner. Missing/unavailable schema fails closed.
        const outgoing = await manager.query(
          `SELECT id FROM private_share_grants
           WHERE "ownerUserId" = $1 AND "revokedAt" IS NULL LIMIT 1`, [id]);
        if (outgoing.length !== 0) {
          throw new ConflictException({
            code: "PRIVATE_SHARES_ACTIVE",
            message: "Explicitly revoke outgoing private shares before deleting the account",
          });
        }

        // Immutable recovery journals and live storage operations are explicit
        // operator barriers. Never discard them to make account deletion pass.
        const recovery = await manager.query(
          `SELECT id FROM "ssd_finalization_operations"
           WHERE "userId" = $1 LIMIT 1`,
          [id],
        );

        if (recovery.length !== 0) {
          throw new ConflictException({
            code: "USER_RECOVERY_REQUIRED",
            message: "User has retained storage recovery records",
          });
        }

        const activeCopies = await manager.query(
          `SELECT id FROM "file_copy_operations"
           WHERE "userId" = $1
             AND state IN ('reserved', 'cleanup_required')
           LIMIT 1`,
          [id],
        );

        if (activeCopies.length !== 0) {
          throw new ConflictException({
            code: "USER_STORAGE_OPERATIONS_ACTIVE",
            message: "User has unresolved storage operations",
          });
        }

        const files = await manager.find(FileEntity, {
          where: { userId: id, isFolder: false },
        });
        const sessions = await manager.find(UploadSessionEntity, {
          where: { userId: id },
        });

        // A pending legacy session can own an unpublished final hard link after
        // an uncertain COMMIT. Only completed/aborted sessions have a defined
        // physical lifecycle; all other states require their existing recovery.
        if (sessions.some((session) =>
          session.status === "pending" || session.status === "uploading"
        )) {
          throw new ConflictException({
            code: "USER_STORAGE_OPERATIONS_ACTIVE",
            message: "User has unresolved upload operations",
          });
        }

        if (sessions.some((session) =>
          session.workspaceId !== LEGACY_UPLOAD_WORKSPACE_ID ||
          (session.status !== "completed" && session.status !== "aborted")
        )) {
          throw new ConflictException({
            code: "USER_RECOVERY_REQUIRED",
            message: "User has uploads requiring operator inspection",
          });
        }

        // Resolve every physical destination before deleting its metadata.
        // The journal is committed atomically with the account tombstone.
        const queued=this.versionPublication ? await queueVersionedFilesForDeletion(manager,id,files.map(f=>f.id),false) : new Set<number>();
        if(this.versionPublication) {
          // Existing SSD recovery-record guard above remains intact. Legacy
          // terminal receipts may be removed; queued physical objects survive.
          await manager.query(`UPDATE file_version_cleanup SET "quotaHeld"=false WHERE "userId"=$1`,[id]);
          await manager.query(`DELETE FROM file_version_operations WHERE "userId"=$1 AND state IN ('committed','cancelled')`,[id]);
        }
        const payload: UserDeletionCleanupPayload = {
          files: files.flatMap((file) => !queued.has(file.id) && file.storagePath
            ? [{ path: this.storage.resolveFilePath(file, true) }]
            : []),
          uploads: sessions.map((session) => ({
            workspaceId: session.workspaceId,
            uploadId: session.uploadId,
            tempPath: session.tempPath,
          })),
        };

        await manager.insert(UserDeletionEntity, {
          userId: id,
          payload,
        });
        await revokeLockedUserSessions(manager, target);
        await revokeAlternativeUserAccess(manager, id);

        // Terminal copy receipts have no live reservation or filesystem claim.
        await manager.query(
          `DELETE FROM "file_copy_operations"
           WHERE "userId" = $1 AND state IN ('committed', 'released')`,
          [id],
        );

        const deleted = await manager.delete(UserEntity, id);
        if (deleted.affected !== 1) {
          throw new Error("Administrative user deletion failed");
        }

        return payload;
      },
    );

    return this.finishCleanup(id, payload);
  }

  private async resumeCleanup(): Promise<void> {
    try {
      const retained = await this.database.getRepository(
        UserDeletionEntity,
      ).find({ order: { userId: "ASC" } });

      for (const operation of retained) {
        await this.finishCleanup(operation.userId, operation.payload);
      }
    } catch {
      this.logger.error("Failed to resume retained user cleanup operations");
    }
  }

  private async finishCleanup(
    userId: number,
    rawPayload: UserDeletionCleanupPayload,
  ): Promise<AdminUserDeletionResult> {
    let cleanupPending = false;
    let payload: UserDeletionCleanupPayload;

    try {
      payload = validateCleanupPayload(rawPayload);
    } catch {
      this.logger.error(`Invalid retained cleanup payload for removed user ${userId}`);
      return { deleted: true, cleanupPending: true };
    }

    // Filesystem effects follow the committed account deletion and durable
    // journal. A crash leaves the journal available to retry or startup resume.
    for (const file of payload.files) {
      try {
        await this.storage.deleteFile(file.path);
      } catch {
        cleanupPending = true;
        this.logger.error(`Failed to delete physical file for removed user ${userId}`);
      }
    }

    for (const session of payload.uploads) {
      try {
        await this.cleanupLegacyUpload(session);
      } catch {
        cleanupPending = true;
        this.logger.error(`Failed to clean upload workspace for removed user ${userId}`);
      }
    }

    if (!cleanupPending) {
      try {
        cleanupPending = await this.database.transaction(async manager => {
          if (this.versionPublication) {
            const [queue] = await manager.query(
              `SELECT EXISTS(SELECT 1 FROM file_version_cleanup WHERE "userId"=$1) AS pending`,
              [userId],
            );
            if (!queue || typeof queue.pending !== "boolean") {
              throw new Error("Version cleanup state unavailable");
            }
            if (queue.pending) {
              // Legacy cleanup completed successfully. Retain the tombstone
              // until the owner's separate version journal has physically
              // drained, without re-unlinking completed legacy paths on retry.
              await manager.update(UserDeletionEntity, { userId }, {
                payload: { files: [], uploads: [] },
              });
              return true;
            }
          }
          await manager.delete(UserDeletionEntity, { userId });
          return false;
        });
      } catch {
        cleanupPending = true;
        this.logger.error(`Failed to close cleanup journal for removed user ${userId}`);
      }
    }

    return { deleted: true, cleanupPending };
  }

  private async cleanupLegacyUpload(
    session: UserDeletionCleanupPayload["uploads"][number],
  ): Promise<void> {
    const workspace = await this.database.getRepository(
      UploadWorkspaceEntity,
    ).findOne({ where: { id: session.workspaceId } });

    const tempPath = this.workspaceResolver.resolve(session, workspace);

    if (tempPath === this.workspaceResolver.root(LEGACY_UPLOAD_WORKSPACE)) {
      throw new Error("Temporary root deletion refused");
    }

    this.workspaceResolver.filesystem().remove(tempPath, true);
  }
}

function validateCleanupPayload(
  value: UserDeletionCleanupPayload,
): UserDeletionCleanupPayload {
  if (!value || typeof value !== "object" ||
      !Array.isArray(value.files) || !Array.isArray(value.uploads) ||
      value.files.some((file) => !file || typeof file.path !== "string") ||
      value.uploads.some((session) => !session ||
        typeof session.workspaceId !== "string" ||
        typeof session.uploadId !== "string" ||
        typeof session.tempPath !== "string")) {
    throw new Error("Invalid user cleanup payload");
  }

  return value;
}
