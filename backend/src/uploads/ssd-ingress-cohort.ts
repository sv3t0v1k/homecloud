import { ServiceUnavailableException } from "@nestjs/common";

export const SSD_INGRESS_CONCURRENCY = 4;

/** The native root flock remains exclusive across processes and lifecycle
 * operations. Only admission and chunk commits share these process-local lanes. */
class SerialLane {
  private tail = Promise.resolve();
  async enter(): Promise<() => void> {
    const previous = this.tail;
    let leave!: () => void;
    this.tail = new Promise<void>((resolve) => { leave = resolve; });
    await previous;
    return leave;
  }
}
type RootLease = { release(): void };
type Cohort<T extends RootLease> = {
  userId: number;
  uploadId: string;
  root: T;
  members: number;
  commits: SerialLane;
};
export type SsdCohortLease<T extends RootLease> = T & {
  slots: number;
  enterCommit(): Promise<() => void>;
};

/** Share one already-exclusive root lease among bounded requests for the
 * same owner's upload. No other session or public ingress may join it. */
export class SsdIngressCohort<T extends RootLease> {
  private readonly admission = new SerialLane();
  private active?: Cohort<T>;

  async acquire(userId: number, uploadId: string, openRoot: () => Promise<T>): Promise<SsdCohortLease<T>> {
    const leave = await this.admission.enter();
    try {
      if (!this.active) {
        this.active = { userId, uploadId, root: await openRoot(), members: 0, commits: new SerialLane() };
      }
      const group = this.active;
      if (group.userId !== userId || group.uploadId !== uploadId || group.members >= SSD_INGRESS_CONCURRENCY) {
        throw new ServiceUnavailableException("SSD ingress busy");
      }
      const slots = ++group.members;
      let released = false;
      return {
        ...group.root,
        slots,
        enterCommit: () => group.commits.enter(),
        release: () => {
          if (released) return;
          released = true;
          if (--group.members === 0) {
            this.active = undefined;
            group.root.release();
          }
        },
      };
    } finally { leave(); }
  }
}
