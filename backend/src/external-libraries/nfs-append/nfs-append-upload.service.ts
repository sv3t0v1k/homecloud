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
  async reserve(actor: UserInfo, id: string, folder: string, input: unknown) {
    try {
      const { p, repo, owner } = await this.context(actor, id, folder);
      const value = reservationInput(p, owner, input);
      if (
        !(await repo.load(p, {
          operationId: value.operationId,
          ownerId: owner,
        }))
      )
        await this.target.assertAppendWriterReady(actor, p, value.operationId);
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
      const row = expectCurrent(await repo.load(p, ref));
      const verified = await this.context(actor, id, folder, operation);
      if (verified.p.identity !== p.identity) throw new NotFoundException();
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
  ) {
    try {
      const revision = appendRevision(revisionInput),
        { p, repo, ref, authorizeCancel } = await this.context(
          actor,
          id,
          folder,
          operation,
          true,
        );
      const row = expectCurrent(await repo.load(p, ref));
      // Idempotent receipt on an already-confirmed immutable tombstone;
      // never DELETE the reservation or dispatch a worker.
      if (row.phase === "cancelled") return uploadView(row);
      expectCurrent(row, revision);
      if (uploadView(row).state !== "ready")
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
