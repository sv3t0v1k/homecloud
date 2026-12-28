import type { Readable } from "node:stream";
import { assertActiveNfsAppendGeneration } from "./nfs-append-generation-registry";
import type {
  AppendOperationRepository,
  AppendOperationRef,
  AppendAuthorizeStage,
  AppendOperation,
} from "./nfs-append-operations";
import type { NfsAppendSource } from "./nfs-append-profile";
import type { CaptureAction } from "./nfs-append-capture-journal";
import type { CaptureEnrollment } from "./nfs-append-capture-wire";
import {
  openCaptureWriterChannel,
  observeWriterClose,
} from "./nfs-append-writer-client";
import { check } from "./nfs-append-writer-wire";

// The caller resolves the enrollment and source from trusted server state,
// never from the browser. The repository serializes each durable transition.
// Only the independently reaped worker can make confirmed bytes advance.
export class NfsAppendCaptureService {
  constructor(
    private readonly operations: AppendOperationRepository,
    private readonly activeGeneration = assertActiveNfsAppendGeneration,
  ) {}
  async step(
    p: NfsAppendSource,
    enrollment: CaptureEnrollment,
    ref: AppendOperationRef,
    revision: string,
    action: CaptureAction,
    part?: unknown,
    body?: Readable,
    authorizeCancel?: AppendAuthorizeStage,
  ): Promise<AppendOperation> {
    check(
      action === "capture-chunk"
        ? part !== undefined && body !== undefined
        : part === undefined && body === undefined,
    );
    // Refusal at socket admission must not consume a durable claim.
    const ch = await openCaptureWriterChannel(p, enrollment, {
      operationId: ref.operationId,
      ownerId: ref.ownerId,
      sourceIdentity: p.identity,
      action,
    });
    try {
      await this.activeGeneration(p, ch.generationId);
      const row = await this.operations.claimCapture(
        p,
        ref,
        revision,
        ch.generationId,
        action,
        part,
        authorizeCancel,
      );
      check(row.claim && row.capture);
      const reap = await ch.dispatch(
        row.claim,
        { reservation: row.reservation, capture: row.capture },
        body,
      );
      return await this.operations.finish(p, ref, reap);
    } finally {
      ch.close();
    }
  }
  async collectLost(
    p: NfsAppendSource,
    ref: AppendOperationRef,
    revision: string,
  ): Promise<AppendOperation> {
    const row = await this.operations.load(p, ref);
    check(row && row.revision === revision && row.claim && row.capture);
    // A socket timeout is not evidence that the worker stopped. The same
    // generation's trusted reap record or the host retirement gate is needed.
    const lost = await observeWriterClose(row.claim);
    return this.operations.finish(p, ref, lost);
  }
}
