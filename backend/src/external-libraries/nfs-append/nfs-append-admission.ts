import { randomUUID } from "node:crypto";
import { HttpException, HttpStatus, NotFoundException } from "@nestjs/common";
import type { EntityManager } from "typeorm";
import type { UserInfo } from "../../auth/jwt.strategy";
import { requireSsdUpdateAdmission } from "../../uploads/ssd-update-admission";
import { resolveDeliveryTarget } from "../library-delivery-target";
import { externalLibraryId } from "../library-navigation";
import { libraryPathKey } from "../library-store";
import { externalUploadMaxBytes } from "../library-publish-stream";
import { assertNfsActor } from "../nfs/nfs-library-adapter";
import type { AppendReservation } from "./nfs-append-intent";
import type {
  AppendAuthorize,
  AppendAuthorizeStage,
  AppendAuthorizeReserve,
} from "./nfs-append-operations";
import type { NfsAppendSource } from "./nfs-append-profile";
import { nfsAppendDirectoryIdentity } from "./nfs-append-directory-identity";
import { isAppendOwnerId } from "./nfs-append-owner";
import { NFS_APPEND_OPERATIONS_TABLE as TABLE } from "./nfs-append-schema";

// The profile and library id are resolved by trusted operator registration.
// This factory accepts the authenticated actor, never caller supplied claims.
// No NFS work is performed in SQL transactions. A durable approved claim is
// the linearization point before raw CREATE/LINK; later ACL changes cannot
// undo an already authorized side effect. Every new claim rechecks current ACL.
export function createNfsAppendAdmission(
  profile: NfsAppendSource,
  actor: UserInfo,
  libraryId: string,
  protocol: "append-v3" | "append-resumable-v1" = "append-v3",
): {
  reserve: AppendAuthorizeReserve;
  stage: AppendAuthorizeStage;
  publish: AppendAuthorize;
  cancel: AppendAuthorizeStage;
} {
  const ownerId = String(actor.userId);
  if (
    !isAppendOwnerId(ownerId) ||
    typeof actor.userId !== "number" ||
    !externalLibraryId.test(libraryId)
  )
    throw new NotFoundException();
  const key = libraryPathKey([profile.uploadDirectory]);
  const identity = nfsAppendDirectoryIdentity(
    profile,
    profile.uploadHandleSha256,
  );
  const capture = protocol === "append-resumable-v1";
  const maxBytes = BigInt(externalUploadMaxBytes);
  const quota = 10n * 1024n ** 3n; // same per-owner external deposit budget
  async function checkTarget(
    manager: EntityManager,
    r: AppendReservation,
    reserving = false,
  ): Promise<string> {
    if (
      r.ownerId !== ownerId ||
      r.sourceIdentity !== profile.identity ||
      (capture ? BigInt(r.size) <= 0n : BigInt(r.size) > maxBytes)
    )
      throw new NotFoundException();
    // Reserve serialized per real owner for quota correctness, not a global
    // queue. The short owner exclusive lock precedes fresh family/ACL checks.
    if (reserving) {
      await manager.query("SET LOCAL lock_timeout='1500ms'");
      const rows = await manager.query(
        "SELECT id FROM users WHERE id=$1 FOR UPDATE",
        [actor.userId],
      );
      if (rows.length !== 1) throw new NotFoundException();
    }
    await assertNfsActor(manager, actor);
    const { target, access } = await resolveDeliveryTarget(
      manager,
      libraryId,
      key,
      true,
    );
    if (
      target.sourceIdentity !== profile.identity ||
      target.folderIdentity !== identity ||
      target.path.length !== 1 ||
      target.path[0] !== profile.uploadDirectory ||
      !access.canUpload(key, ownerId)
    )
      throw new NotFoundException();
    const grants = await manager.query(
      "SELECT 1 FROM external_library_acl WHERE library_id=$1::uuid AND path_key=decode($2,'hex') AND folder_identity=$3 AND $4::integer=ANY(upload_users)",
      [libraryId, key, identity, actor.userId],
    );
    if (grants.length !== 1) throw new NotFoundException();
    const rows = await manager.query<{ revision: string }[]>(
      "SELECT revision::text FROM external_libraries WHERE id=$1::uuid AND NOT management_enabled AND NOT EXISTS(SELECT 1 FROM external_library_management_operations WHERE library_id=$1) AND NOT EXISTS(SELECT 1 FROM external_library_acl WHERE library_id=$1 AND manage_users IS NOT NULL)",
      [libraryId],
    );
    if (rows.length !== 1) throw new NotFoundException();
    return rows[0].revision;
  }
  return {
    reserve: async (manager, r) => {
      await requireSsdUpdateAdmission(manager);
      await checkTarget(manager, r, true);
      // Capture admission has no per-user byte quota or arbitrary 1GiB
      // request limit. The native ALLOCATE step reserves the physical NAS
      // capacity; held and uncertain reservations still consume an active slot.
      if (capture) {
        const [active] = await manager.query<{ n: number }[]>(
          `SELECT count(*)::int AS n FROM ${TABLE}
          WHERE source_identity=$1 AND owner_id=$2::integer AND operation_id<>$3::uuid
          AND protocol='append-resumable-v1' AND phase NOT IN ('done','cancelled')`,
          [profile.identity, ownerId, r.operationId],
        );
        if (!active || active.n >= 4)
          throw new HttpException(
            "Too many active NAS captures",
            HttpStatus.TOO_MANY_REQUESTS,
          );
        return true;
      }
      // Held/unfinished operations count regardless of age. Terminal completed
      // operations and conflict-discard tombstones (fully staged bytes) count
      // over 24h. Never count an exact empty cancellation or reservation twice.
      const [budget] = await manager.query<{ n: number; bytes: string }[]>(
        `SELECT count(*)::int AS n,
        coalesce(sum((reservation->>'size')::bigint),0)::text AS bytes FROM ${TABLE}
        WHERE source_identity=$1 AND owner_id=$2::integer AND operation_id<>$3::uuid AND protocol='append-v3'
          AND (phase NOT IN ('done','cancelled') OR (created_at>now()-interval '24 hours' AND (phase='done' OR (phase='cancelled' AND conflict_discard_approved))))`,
        [profile.identity, ownerId, r.operationId],
      );
      if (
        !budget ||
        budget.n >= 100 ||
        BigInt(budget.bytes) + BigInt(r.size) > quota
      )
        throw new HttpException(
          "Upload budget exhausted",
          HttpStatus.TOO_MANY_REQUESTS,
        );
      return true;
    },
    stage: async (manager, o) => {
      if (capture) await requireSsdUpdateAdmission(manager);
      await checkTarget(manager, o.reservation);
      return true;
    },
    cancel: async (manager, o) => {
      if (
        o.reservation.ownerId !== ownerId ||
        o.reservation.sourceIdentity !== profile.identity
      )
        throw new NotFoundException();
      await assertNfsActor(manager, actor);
      return true;
    },
    publish: async (manager, o) => {
      if (capture) await requireSsdUpdateAdmission(manager);
      return {
        authorizationId: randomUUID(),
        accessRevision: await checkTarget(manager, o.reservation),
      };
    },
  };
}
