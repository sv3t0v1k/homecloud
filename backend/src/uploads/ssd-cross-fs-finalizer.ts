import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { FileEntity } from "../entities/file.entity";
import {
  FinalizationFilesystem,
  FinalizationStore,
  FinalizationOperation,
} from "./ssd-finalization-contract";

import {
  acquireFinalizationSlot,
  assemble,
  close,
  identity,
  validateLayout,
} from "./ssd-finalization-stream";
export { FINALIZER_BUFFER_BYTES } from "./ssd-finalization-stream";
const sha256 = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One operation, constructed by the SSD runtime factory or explicit isolated tests.
 * No retries or destructive compensation.
 * A durable global journal reservation additionally fences other processes/restarts.
 */
export class SsdCrossFsFinalizer {
  constructor(
    private readonly store: FinalizationStore,
    private readonly filesystem: FinalizationFilesystem,
    private readonly checkpointMetadata?: (fd: number, operation: FinalizationOperation) => Promise<void>,
  ) {}

  async finalize(input: {
    userId: number;
    uploadId: string;
    expectedSha256: string;
  }, beforeReservation?: (openChunk: (index: number) => number) => Promise<void>): Promise<FileEntity> {
    if (
      !Number.isSafeInteger(input.userId) ||
      input.userId <= 0 ||
      !uuid.test(input.uploadId) ||
      !sha256.test(input.expectedSha256)
    )
      throw new Error("Invalid isolated finalization request");
    const release = acquireFinalizationSlot();
    const startedAt=performance.now();
    let fd: number | undefined;
    try {
      const id = randomUUID();
      const binding = this.filesystem.prepare(input.userId, input.uploadId, id);
      // Keep the native session lock from public checksum preflight through
      // journal creation. A bad client digest must not occupy the global slot.
      if (beforeReservation)
        await beforeReservation(index => this.filesystem.openChunk(binding, index));
      this.filesystem.prepareTemporary?.(binding);
      const operation = await this.store.begin({ ...input, id, binding });
      validateLayout(operation);
      if (
        operation.id !== id ||
        operation.userId !== input.userId ||
        operation.uploadId !== input.uploadId ||
        operation.expectedSha256 !== input.expectedSha256 ||
        Object.keys(operation.binding).length !== Object.keys(binding).length ||
        Object.entries(binding).some(
          ([key, value]) =>
            operation.binding[key as keyof typeof binding] !== value,
        )
      )
        throw new Error("Journal reservation mismatch");
      this.filesystem.assertBinding(binding);
      fd = this.filesystem.createTemporary(binding);
      await this.store.recordTarget(id, identity(fd));
      await assemble(operation, this.store, this.filesystem, fd);
      await this.store.transition(id, "assembling", "verified");
      if (this.checkpointMetadata) {
        if (!this.filesystem.openMetadata) throw new Error("Readable verified target capability required");
        const metadataFd = this.filesystem.openMetadata(binding);
        try { await this.checkpointMetadata(metadataFd, operation); }
        finally { await close(metadataFd); }
      }
      const completedFd = fd;
      fd = undefined;
      await close(completedFd);
      this.filesystem.assertBinding(binding);
      // Intent precedes rename: a crash/error can leave either name. Recovery
      // must inspect identity+bytes; never infer absence from the journal alone.
      await this.store.transition(id, "verified", "publishing");
      this.filesystem.publish(binding);
      await this.store.transition(id, "publishing", "published");
      this.filesystem.assertBinding(binding);
      return await this.store.commit(id,startedAt);
    } finally {
      try {
        // assemble drains any pending write before returning or throwing.
        if (fd !== undefined) await close(fd);
      } finally {
        try {
          this.filesystem.close();
        } finally {
          release();
        }
      }
    }
  }
}
