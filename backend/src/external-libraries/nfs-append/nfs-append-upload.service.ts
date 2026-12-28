import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
} from "@nestjs/common";
import type { Request } from "express";
import { DataSource } from "typeorm";
import type { UserInfo } from "../../auth/jwt.strategy";
import { externalLibraryId } from "../library-navigation";
import { assertNfsActor } from "../nfs/nfs-library-adapter";
import { NFS_APPEND_OPERATIONS_TABLE as TABLE } from "./nfs-append-schema";
import { libraryPathKey } from "../library-store";
import { createNfsAppendAdmission } from "./nfs-append-admission";
import { isAppendOwnerId } from "./nfs-append-owner";
import { AppendOperationRepository } from "./nfs-append-operations";
import type { NfsAppendSource } from "./nfs-append-profile";
import { NfsAppendWriteService } from "./nfs-append-write-service";
import { uuid } from "./nfs-append-writer-wire";
import { verifyRetiredNfsAppendGeneration } from "./nfs-append-generation-registry";
import {
  appendError,
  appendRevision,
  expectCurrent,
  reservationInput,
  uploadBody,
  uploadView,
  outstandingView,
} from "./nfs-append-upload-api";

// Must be supplied by the integrated v3 reader; no default registry,
// user-supplied profile or fall-through to the v2/local writer.
export const NFS_APPEND_UPLOAD_TARGET = Symbol("NFS_APPEND_UPLOAD_TARGET");
export interface NfsAppendUploadTarget {
  resolveAppendUploadTarget(
    actor: UserInfo,
    id: string,
    folderKey: string,
  ): Promise<NfsAppendSource>;
  resolveAppendCancellationTarget(
    actor: UserInfo,
    id: string,
    key: string,
  ): Promise<NfsAppendSource>;
  knownAppendName(
    actor: UserInfo,
    id: string,
    key: string,
    p: NfsAppendSource,
    name: string,
  ): Promise<boolean>;
  // C2: live approved writer generation, checked before a new reservation.
  assertAppendWriterReady(
    actor: UserInfo,
    profile: NfsAppendSource,
    operationId: string,
  ): Promise<void>;
  // Must independently prove durable DONE for this exact owner/operationId
  // and current signed target; NOT a general non-admin reindex permission.
  refreshAfterNfsAppend(
    actor: UserInfo,
    id: string,
    folderKey: string,
    operationId: string,
  ): Promise<boolean>;
}
@Injectable()
export class NfsAppendUploadService {
  constructor(
    private readonly db: DataSource,
    @Inject(NFS_APPEND_UPLOAD_TARGET)
    private readonly target: NfsAppendUploadTarget,
  ) {}
  private async context(
    actor: UserInfo,
    id: string,
    folder: string,
    operation?: string,
    cancelling = false,
  ) {
    const owner = String(actor.userId);
    if (
      !externalLibraryId.test(id) ||
      !/^[a-f0-9]{64}$/.test(folder) ||
      !isAppendOwnerId(owner) ||
      typeof actor.userId !== "number" ||
      (operation !== undefined && !uuid(operation))
    )
      throw new NotFoundException();
    const p = cancelling
      ? await this.target.resolveAppendCancellationTarget(actor, id, folder)
      : await this.target.resolveAppendUploadTarget(actor, id, folder);
    if (
      p.version !== 3 ||
      p.kind !== "nfs4-appendonly" ||
      libraryPathKey([p.uploadDirectory]) !== folder
    )
      throw new NotFoundException();
    const a = createNfsAppendAdmission(p, actor, id),
      repo = new AppendOperationRepository(
        this.db,
        verifyRetiredNfsAppendGeneration,
        a.stage,
        a.reserve,
      ),
      service = new NfsAppendWriteService(repo, a.publish);
    return {
      p,
      repo,
      service,
      authorizeCancel: a.cancel,
      owner,
      ref: { operationId: operation ?? "", ownerId: owner },
    };
  }
  async outstanding(actor: UserInfo, id: string, folder: string) {
    try {
      // Metadata-only authority deliberately does not require the reader
      // mount or current ACL. Caller can see only their own exact source's
      // operation IDs/revisions/states, never names, hash, claim or paths.
      const { p, owner } = await this.context(
        actor,
        id,
        folder,
        undefined,
        true,
      );
      return await this.db.transaction("REPEATABLE READ", async (manager) => {
        await assertNfsActor(manager, actor);
        const library = await manager.query(
          "SELECT source_identity FROM external_libraries WHERE id=$1::uuid FOR SHARE",
          [id],
        );
        if (library.length !== 1 || library[0].source_identity !== p.identity)
          throw new NotFoundException();
        const rows = await manager.query<Record<string, unknown>[]>(
          `SELECT operation_id::text AS "operationId",revision::text,phase,claim IS NOT NULL AS active,
           stage_allowed AS "stageAllowed",hold_reason AS "holdReason",recovery,
           conflict_final_handle_sha256 IS NOT NULL AS "foreignProof",conflict_discard_approved AS "conflictDiscardApproved"
           FROM ${TABLE} WHERE owner_id=$1::integer AND source_identity=$2 AND protocol='append-v3' AND phase NOT IN ('done','cancelled')
           ORDER BY created_at,operation_id LIMIT 101`,
          [owner, p.identity],
        );
        if (rows.length > 100)
          throw Error("Outstanding operation bound exceeded");
        return rows.map(outstandingView);
      });
    } catch (e) {
      appendError(e);
    }
  }
  async reserve(actor: UserInfo, id: string, folder: string, input: unknown) {
    try {
      const { p, repo, owner } = await this.context(actor, id, folder);
      const value = reservationInput(p, owner, input);
      if (
        !(await repo.load(p, {
          operationId: value.operationId,
          ownerId: owner,
        }))
      ) {
        if (
          await this.target.knownAppendName(
            actor,
            id,
            folder,
            p,
            value.finalName,
          )
        )
          throw new ConflictException({
            code: "NFS_APPEND_NAME_EXISTS",
            message: "A visible indexed entry already uses this name",
          });
        await this.target.assertAppendWriterReady(actor, p, value.operationId);
      }
      const result = await repo.reserve(p, owner, value);
      const verified = await this.context(actor, id, folder, value.operationId);
      if (verified.p.identity !== p.identity) throw new NotFoundException();
      return uploadView(result);
    } catch (e) {
      appendError(e);
    }
  }
  async status(actor: UserInfo, id: string, folder: string, operation: string) {
    try {
      const { p, repo, ref } = await this.context(actor, id, folder, operation);
      const row = await repo.load(p, ref);
      const verified = await this.context(actor, id, folder, operation);
      if (verified.p.identity !== p.identity) throw new NotFoundException();
      // Only a missing owner-scoped journal after both authority checks can
      // prove that this local operation pointer has no server receipt.
      // Ordinary not-found (withdrawn ACL, hidden target) stays ambiguous.
      if (!row)
        throw new NotFoundException({
          code: "NFS_APPEND_OPERATION_ABSENT",
          message: "No append operation exists for this owner and target",
        });
      return uploadView(row);
    } catch (e) {
      appendError(e);
    }
  }
  async stage(
    actor: UserInfo,
    id: string,
    folder: string,
    operation: string,
    revisionInput: unknown,
    req: Request,
  ) {
    try {
      const revision = appendRevision(revisionInput),
        { p, repo, ref, service } = await this.context(
          actor,
          id,
          folder,
          operation,
        );
      const current = expectCurrent(await repo.load(p, ref), revision);
      if (uploadView(current).state !== "ready")
        throw new ConflictException("Check existing append operation");
      const source = uploadBody(req, current.reservation.size);
      try {
        const result = await service.stage(p, ref, revision, source);
        // Long-running request might outlive the session or ACL. Do not
        // return even the owner's metadata after the target is revoked.
        const verified = await this.context(actor, id, folder, operation);
        if (verified.p.identity !== p.identity) throw new NotFoundException();
        return uploadView(result);
      } finally {
        if (!source.destroyed) source.destroy();
      }
    } catch (e) {
      appendError(e);
    }
  }
  async cancel(
    actor: UserInfo,
    id: string,
    folder: string,
    operation: string,
    revisionInput: unknown,
    kind: "empty" | "discard-conflict" = "empty",
  ) {
    try {
      const revision = appendRevision(revisionInput),
        { p, repo, ref, service, authorizeCancel } = await this.context(
          actor,
          id,
          folder,
          operation,
          true,
        );
      const row = expectCurrent(await repo.load(p, ref)),
        state = uploadView(row).state;
      if (row.phase === "cancelled") {
        if ((kind === "discard-conflict") !== row.conflictDiscardApproved)
          throw new ConflictException("Different terminal cancellation");
        return uploadView(row);
      }
      expectCurrent(row, revision);
      if (kind === "discard-conflict") {
        if (state !== "discard-conflict" && state !== "discard-waiting")
          throw new ConflictException("No verified conflict discard");
        const result =
          state === "discard-waiting"
            ? await this.collectExact(service, repo, p, ref, revision)
            : await service.discardConflict(p, ref, revision, authorizeCancel);
        const confirmed = await this.context(
          actor,
          id,
          folder,
          operation,
          true,
        );
        if (confirmed.p.identity !== p.identity) throw new NotFoundException();
        return uploadView(result);
      }
      if (state !== "ready")
        throw new ConflictException(
          "Only a verified empty reservation can be cancelled",
        );
      return uploadView(
        await repo.cancelReserved(p, ref, revision, authorizeCancel),
      );
    } catch (e) {
      appendError(e);
    }
  }
  private async collectExact(
    service: NfsAppendWriteService,
    repo: AppendOperationRepository,
    p: NfsAppendSource,
    ref: { operationId: string; ownerId: string },
    revision: string,
  ) {
    try {
      return await service.collectLost(p, ref, revision);
    } catch {
      // Only C2's independently verified retired generation can clear a
      // lost-generation claim. Never infer from timeout, a new generation
      // or inaccessible socket. New raw actions still require inspect/ACL.
      return repo.reapOrphan(p, ref, revision);
    }
  }
  async advance(
    actor: UserInfo,
    id: string,
    folder: string,
    operation: string,
    revisionInput: unknown,
  ) {
    try {
      const revision = appendRevision(revisionInput),
        { p, repo, ref, service } = await this.context(
          actor,
          id,
          folder,
          operation,
        );
      const current = expectCurrent(await repo.load(p, ref), revision),
        state = uploadView(current).state;
      const result =
        state === "waiting"
          ? await this.collectExact(service, repo, p, ref, revision)
          : state === "inspect"
            ? await service.inspect(p, ref, revision)
            : state === "prepared" || state === "retry-publish"
              ? await service.publish(p, ref, revision)
              : state === "reconcile" || state === "verify-publish"
                ? await service.reconcile(p, ref, revision)
                : current;
      const verified = await this.context(actor, id, folder, operation);
      if (verified.p.identity !== p.identity) throw new NotFoundException();
      let indexed: boolean | undefined;
      if (result.phase === "done") {
        try {
          indexed = await this.target.refreshAfterNfsAppend(
            actor,
            id,
            folder,
            operation,
          );
        } catch {
          indexed = false;
        }
        // DONE is already durable; a refresh failure is not another upload.
        const final = await this.context(actor, id, folder, operation);
        if (final.p.identity !== p.identity) throw new NotFoundException();
      }
      return uploadView(result, indexed);
    } catch (e) {
      appendError(e);
    }
  }
}
