import { assertActiveNfsAppendGeneration } from "./nfs-append-generation-registry";
import type { Readable } from "node:stream";
import {
  AppendOperationRepository,
  type AppendOperationRef,
  type AppendAuthorize,
  type AppendAuthorizeStage,
  type AppendOperation,
} from "./nfs-append-operations";
import type { NfsAppendSource } from "./nfs-append-profile";
import type { AppendWorkerAction } from "./nfs-append-supervision";
import {
  openWriterChannel,
  observeWriterClose,
} from "./nfs-append-writer-client";
import { check } from "./nfs-append-writer-wire";
import { createAppendConflictDiscard } from "./nfs-append-intent";

// Private service port only. No controller, public capability, user-supplied
// profile/claim, migration registration or auto-retry. The future caller must
// resolve owner and source from its authorized DB snapshot and enforce quota.
export class NfsAppendWriteService {
  constructor(
    private readonly operations: AppendOperationRepository,
    private readonly authorize: AppendAuthorize,
    private readonly activeGeneration = assertActiveNfsAppendGeneration,
  ) {}
  private async step(
    p: NfsAppendSource,
    ref: AppendOperationRef,
    revision: string,
    action: AppendWorkerAction,
    body?: Readable,
    authorizeDiscard?: AppendAuthorizeStage,
  ): Promise<AppendOperation> {
    // Socket admission FIRST: refusal for capacity does not consume DB claim.
    const ch = await openWriterChannel(p, {
      operationId: ref.operationId,
      ownerId: ref.ownerId,
      sourceIdentity: p.identity,
      action,
    });
    try {
      await this.activeGeneration(p, ch.generationId);
      const row =
        action === "link"
          ? await this.operations.claimPublish(
              p,
              ref,
              revision,
              ch.generationId,
              this.authorize,
            )
          : action === "discard-conflict"
            ? await this.operations.claimDiscardConflict(
                p,
                ref,
                revision,
                ch.generationId,
                authorizeDiscard!,
              )
            : await this.operations.claim(
                p,
                ref,
                revision,
                ch.generationId,
                action,
              );
      // The short SQL transaction has COMMITTED. No NFS work from the API.
      check(row.claim);
      const reap = await ch.dispatch(
        row.claim,
        action === "discard-conflict"
          ? createAppendConflictDiscard(
              p,
              row.intent,
              row.conflictFinalHandleSha256,
            )
          : (row.intent ?? row.reservation),
        body,
      );
      return await this.operations.finish(p, ref, reap);
    } finally {
      ch.close();
    }
  }
  stage(
    p: NfsAppendSource,
    ref: AppendOperationRef,
    revision: string,
    body: Readable,
  ) {
    return this.step(p, ref, revision, "stage", body);
  }
  inspect(p: NfsAppendSource, ref: AppendOperationRef, revision: string) {
    return this.step(p, ref, revision, "inspect");
  }
  publish(p: NfsAppendSource, ref: AppendOperationRef, revision: string) {
    return this.step(p, ref, revision, "link");
  }
  reconcile(p: NfsAppendSource, ref: AppendOperationRef, revision: string) {
    return this.step(p, ref, revision, "reconcile");
  }
  discardConflict(
    p: NfsAppendSource,
    ref: AppendOperationRef,
    revision: string,
    authorize: AppendAuthorizeStage,
  ) {
    return this.step(
      p,
      ref,
      revision,
      "discard-conflict",
      undefined,
      authorize,
    );
  }
  async collectLost(
    p: NfsAppendSource,
    ref: AppendOperationRef,
    revision: string,
  ) {
    const row = await this.operations.load(p, ref);
    check(row && row.revision === revision && row.claim);
    // Exact real close in SAME still-running writer generation only. Crash or
    // missing tombstone stays held until the trusted separate host retire gate.
    const lost = await observeWriterClose(row.claim);
    return this.operations.finish(p, ref, lost);
  }
}
