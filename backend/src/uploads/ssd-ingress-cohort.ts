import { ServiceUnavailableException } from "@nestjs/common";

export const SSD_INGRESS_CONCURRENCY = 4;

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
type Cohort<T extends RootLease> = { root: Promise<T>; members: number; commits: SerialLane };
export type SsdCohortLease<T extends RootLease> = T & { enterCommit(): Promise<() => void> };

/** A single kernel session lease can be shared by an owner's parts in this
 * process. Unrelated sessions never await each other's admission/commit. */
export class SsdIngressCohort<T extends RootLease> {
  private readonly sessions = new Map<string, Cohort<T>>();
  private readonly owners = new Map<number, number>();

  async acquire(userId: number, uploadId: string, openSession: () => Promise<T>, single = false): Promise<SsdCohortLease<T>> {
    const ownerCount = this.owners.get(userId) ?? 0;
    const key = `${userId}:${uploadId}`;
    let group = this.sessions.get(key);
    if (ownerCount >= SSD_INGRESS_CONCURRENCY || (single && group))
      throw new ServiceUnavailableException("SSD ingress busy");
    if (!group) {
      group = { root: Promise.resolve().then(openSession), members: 0, commits: new SerialLane() };
      this.sessions.set(key, group);
    }
    ++group.members;
    this.owners.set(userId, ownerCount + 1);
    let released = false;
    const drop = (lease?: T) => {
      if (released) return;
      released = true;
      const remaining = this.owners.get(userId)! - 1;
      if (remaining) this.owners.set(userId, remaining); else this.owners.delete(userId);
      if (--group.members === 0) { this.sessions.delete(key); lease?.release(); }
    };
    try {
      const lease = await group.root;
      return { ...lease, enterCommit: () => group.commits.enter(), release: () => drop(lease) };
    } catch (error) { drop(); throw error; }
  }
}
