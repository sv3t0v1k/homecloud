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
import {
  verifyRetiredNfsAppendGeneration,
  assertActiveNfsAppendGeneration,
} from "./nfs-append-generation-registry";
import { openCaptureWriterChannel } from "./nfs-append-writer-client";
import { parseCaptureEnrollment } from "./nfs-append-capture-wire";
import { NfsAppendCaptureService } from "./nfs-append-capture-service";
import {
  captureReservationInput,
  captureView,
  captureBody,
  captureAction,
} from "./nfs-append-capture-api";
import { isCaptureAction } from "./nfs-append-capture-journal";
import type { CapturePart } from "./nfs-append-capture-cursor";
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
    protocol?: "append-v3" | "append-resumable-v1",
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
  private async captureContext(
    actor: UserInfo,
    id: string,
    folder: string,
    operation?: string,
    cancelling = false,
  ) {
    const { p, owner, ref } = await this.context(
      actor,
      id,
      folder,
      operation,
      cancelling,
    );
    // This value is supplied by the signed root host projection only. An
    // absent opt-in (including all old installations) cannot enable capture.
    const raw =
      process.env.HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES;
    if (raw === undefined || Buffer.byteLength(raw) > 64 * 1024)
      throw new NotFoundException();
    let enrollment;
    try {
      const rows: unknown = JSON.parse(raw);
      if (!Array.isArray(rows) || rows.length !== 1) throw Error();
      enrollment = parseCaptureEnrollment(p, rows[0]);
    } catch {
      throw new NotFoundException();
    }
    const a = createNfsAppendAdmission(p, actor, id, "append-resumable-v1");
    const repo = new AppendOperationRepository(
      this.db,
      verifyRetiredNfsAppendGeneration,
      a.stage,
      a.reserve,
      "append-resumable-v1",
    );
    return {
      p,
      owner,
      ref,
      enrollment,
      repo,
      a,
      service: new NfsAppendCaptureService(repo),
    };
  }
  async captureReserve(
    actor: UserInfo,
    id: string,
    folder: string,
    input: unknown,
  ) {
    try {
      const { p, owner, repo, enrollment } = await this.captureContext(
        actor,
        id,
        folder,
      );
      const value = captureReservationInput(p, owner, input);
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
        const ch = await openCaptureWriterChannel(p, enrollment, {
          operationId: value.operationId,
          ownerId: owner,
          sourceIdentity: p.identity,
          action: "capture-create",
        });
        try {
          await assertActiveNfsAppendGeneration(p, ch.generationId);
        } finally {
          ch.close();
        }
      }
      const result = await repo.reserve(p, owner, value);
      const current = await this.captureContext(
        actor,
        id,
        folder,
        value.operationId,
      );
      if (current.p.identity !== p.identity) throw new NotFoundException();
      return captureView(result);
    } catch (e) {
      appendError(e);
    }
  }
  async captureStatus(
    actor: UserInfo,
    id: string,
    folder: string,
    operation: string,
  ) {
    try {
      const { p, repo, ref } = await this.captureContext(
        actor,
        id,
        folder,
        operation,
      );
      const result = await repo.load(p, ref);
      const current = await this.captureContext(actor, id, folder, operation);
      if (current.p.identity !== p.identity) throw new NotFoundException();
      if (!result)
        throw new NotFoundException({
          code: "NFS_APPEND_OPERATION_ABSENT",
          message: "No capture for this owner and target",
        });
      return captureView(result);
    } catch (e) {
      appendError(e);
    }
  }
  async captureOutstanding(actor: UserInfo, id: string, folder: string) {
    try {
      const { p, owner, repo } = await this.captureContext(actor, id, folder);
      const ids = await this.db.transaction(
        "REPEATABLE READ",
        async (manager) => {
          await assertNfsActor(manager, actor);
          const library = await manager.query(
            "SELECT source_identity FROM external_libraries WHERE id=$1::uuid FOR SHARE",
            [id],
          );
          if (library.length !== 1 || library[0].source_identity !== p.identity)
            throw new NotFoundException();
          return manager.query<{ operationId: string }[]>(
            `SELECT operation_id::text AS "operationId" FROM ${TABLE} WHERE owner_id=$1::integer AND source_identity=$2 AND protocol='append-resumable-v1' AND phase NOT IN ('done','cancelled') ORDER BY created_at,operation_id LIMIT 5`,
            [owner, p.identity],
          );
        },
      );
      if (ids.length > 4) throw Error("Capture bound exceeded");
      const rows = await Promise.all(
        ids.map((r) =>
          repo.load(p, { operationId: r.operationId, ownerId: owner }),
        ),
      );
      const current = await this.captureContext(actor, id, folder);
      if (current.p.identity !== p.identity) throw new NotFoundException();
      return rows.flatMap((r) =>
        r && r.phase !== "done" && r.phase !== "cancelled"
          ? [captureView(r)]
          : [],
      );
    } catch (e) {
      appendError(e);
    }
  }
  async captureChunk(
    actor: UserInfo,
    id: string,
    folder: string,
    operation: string,
    revisionInput: unknown,
    part: CapturePart,
    req: Request,
  ) {
    try {
      const revision = appendRevision(revisionInput);
      const { p, ref, repo, service, enrollment } = await this.captureContext(
        actor,
        id,
        folder,
        operation,
      );
      const o = expectCurrent(await repo.load(p, ref), revision);
      if (
        o.phase !== "reserved" ||
        o.claim ||
        !o.capture?.allocated ||
        o.capture.cancelRequested
      )
        throw new ConflictException("Capture is not ready for a part");
      const body = captureBody(req, part.bytes);
      try {
        const result = await service.step(
          p,
          enrollment,
          ref,
          revision,
          "capture-chunk",
          part,
          body,
        );
        const current = await this.captureContext(actor, id, folder, operation);
        if (current.p.identity !== p.identity) throw new NotFoundException();
        return captureView(result);
      } finally {
        if (!body.destroyed) body.destroy();
      }
    } catch (e) {
      appendError(e);
    }
  }
  async captureAdvance(
    actor: UserInfo,
    id: string,
    folder: string,
    operation: string,
    revisionInput: unknown,
  ) {
    try {
      const revision = appendRevision(revisionInput);
      const { p, ref, repo, service, enrollment, a } =
        await this.captureContext(actor, id, folder, operation);
      const o = expectCurrent(await repo.load(p, ref), revision);
      let result = o;
      const action = captureAction(o);
      if (o.claim) {
        try {
          result = await service.collectLost(p, ref, revision);
        } catch {
          result = await repo.reapOrphan(p, ref, revision);
        }
      } else if (action && isCaptureAction(action)) {
        result = await service.step(p, enrollment, ref, revision, action);
      } else if (action === "link" || action === "reconcile") {
        result = await service.publication(
          p,
          enrollment,
          ref,
          revision,
          action,
          a.publish,
        );
      }
      let indexed: boolean | undefined;
      if (result.phase === "done") {
        try {
          indexed = await this.target.refreshAfterNfsAppend(
            actor,
            id,
            folder,
            operation,
            "append-resumable-v1",
          );
        } catch {
          indexed = false;
        }
      }
      const current = await this.captureContext(actor, id, folder, operation);
      if (current.p.identity !== p.identity) throw new NotFoundException();
      return captureView(result, indexed);
    } catch (e) {
      appendError(e);
    }
  }
  async captureCancel(
    actor: UserInfo,
    id: string,
    folder: string,
    operation: string,
    revisionInput: unknown,
    kind: "empty" | "discard-conflict",
  ) {
    try {
      const revision = appendRevision(revisionInput);
      const { p, ref, repo, service, enrollment, a } =
        await this.captureContext(actor, id, folder, operation, true);
      const o = expectCurrent(await repo.load(p, ref));
      if (o.phase === "cancelled") {
        if ((kind === "discard-conflict") !== o.conflictDiscardApproved)
          throw new ConflictException("Different terminal cancellation");
        return captureView(o);
      }
      expectCurrent(o, revision);
      if (o.claim) {
        if (!o.capture?.cancelRequested && !o.conflictDiscardApproved)
          throw new ConflictException("Active capture must first settle");
        let result;
        try {
          result = await service.collectLost(p, ref, revision);
        } catch {
          result = await repo.reapOrphan(p, ref, revision);
        }
        const current = await this.captureContext(
          actor,
          id,
          folder,
          operation,
          true,
        );
        if (current.p.identity !== p.identity) throw new NotFoundException();
        return captureView(result);
      }
      let result;
      if (kind === "discard-conflict") {
        result = await service.publication(
          p,
          enrollment,
          ref,
          revision,
          "discard-conflict",
          undefined,
          a.cancel,
        );
      } else if (!o.capture?.stageHandleSha256) {
        result = await repo.cancelEmptyCapture(p, ref, revision, a.cancel);
      } else {
        result = await service.step(
          p,
          enrollment,
          ref,
          revision,
          "capture-cancel",
          undefined,
          undefined,
          a.cancel,
        );
      }
      const current = await this.captureContext(
        actor,
        id,
        folder,
        operation,
        true,
      );
      if (current.p.identity !== p.identity) throw new NotFoundException();
      return captureView(result);
    } catch (e) {
      appendError(e);
    }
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
