export type LibraryFolderRule =
  | { readonly kind: "closed" }
  | { readonly kind: "all" }
  | { readonly kind: "users"; readonly userIds: readonly string[] };

export interface LibraryFolderPolicy {
  readonly id: string;
  readonly parentId: string | null;
  readonly rule?: LibraryFolderRule;
  /** Omitted inherits; an explicitly empty list denies upload for the branch. */
  readonly uploadUserIds?: readonly string[];
  readonly publishUserIds?: readonly string[];
  readonly manageUserIds?: readonly string[];
  readonly suspended?: boolean;
}

type Readers = "closed" | "all" | ReadonlySet<string>;
type EffectiveRule = { readonly suspended: boolean; readonly readers: Readers };

function readersFor(rule: LibraryFolderRule): Readers {
  switch (rule.kind) {
    case "all":
    case "closed":
      return rule.kind;
    case "users":
      return new Set(rule.userIds);
  }
  throw new Error("Invalid external library access rule");
}

/** One library and one consistent generation, populated only from server-owned data. */
export class LibraryAccess {
  private readonly folders = new Map<string, string | null>();
  private readonly children = new Map<string, string[]>();
  private readonly effective = new Map<string, EffectiveRule>();
  private readonly uploaders = new Map<string, ReadonlySet<string>>();
  private readonly publishers = new Map<string, ReadonlySet<string>>();
  private readonly managers = new Map<string, ReadonlySet<string>>();

  constructor(policies: readonly LibraryFolderPolicy[]) {
    const byId = new Map<string, LibraryFolderPolicy>();
    let root: string | null = null;
    for (const policy of policies) {
      if (!policy.id || byId.has(policy.id))
        throw new Error("Invalid library folder ID");
      byId.set(policy.id, policy);
      this.folders.set(policy.id, policy.parentId);
      if (policy.parentId === null) {
        if (root !== null) throw new Error("Multiple external library roots");
        root = policy.id;
      } else {
        const siblings = this.children.get(policy.parentId) ?? [];
        if (!this.children.has(policy.parentId))
          this.children.set(policy.parentId, siblings);
        siblings.push(policy.id);
      }
    }
    if (root === null) throw new Error("Missing external library root");

    const queue = [root];
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const id = queue[cursor]!;
      const policy = byId.get(id)!;
      const parent =
        policy.parentId === null
          ? undefined
          : this.effective.get(policy.parentId);
      const suspended = parent?.suspended === true || policy.suspended === true;
      const readers = suspended
        ? "closed"
        : policy.rule === undefined
          ? (parent?.readers ?? "closed")
          : readersFor(policy.rule);
      this.effective.set(id, { suspended, readers });
      if (!suspended) {
        this.inherit(
          this.uploaders,
          policy.id,
          policy.parentId,
          policy.uploadUserIds,
        );
        this.inherit(
          this.publishers,
          policy.id,
          policy.parentId,
          policy.publishUserIds,
        );
        this.inherit(
          this.managers,
          policy.id,
          policy.parentId,
          policy.manageUserIds,
        );
      }
      for (const child of this.children.get(id) ?? []) queue.push(child);
    }
    if (this.effective.size !== byId.size)
      throw new Error("Disconnected library folder tree");
  }

  private inherit(
    target: Map<string, ReadonlySet<string>>,
    id: string,
    parentId: string | null,
    explicit: readonly string[] | undefined,
  ): void {
    const allowed =
      explicit !== undefined
        ? new Set(explicit)
        : parentId === null
          ? undefined
          : target.get(parentId);
    if (allowed !== undefined) target.set(id, allowed);
  }

  canPublish(folderId: string, userId: string | null): boolean {
    return (
      userId !== null &&
      this.canRead(folderId, userId) &&
      this.publishers.get(folderId)?.has(userId) === true
    );
  }

  /** Guest traversal cannot cross a branch where the owner may not publish. */
  canPublishInside(rootId: string, folderId: string, userId: string): boolean {
    for (
      let current: string | null | undefined = folderId;
      current;
      current = this.folders.get(current)
    ) {
      if (!this.canPublish(current, userId)) return false;
      if (current === rootId) return true;
    }
    return false;
  }

  canRead(folderId: string, userId: string | null): boolean {
    if (!userId) return false;
    const readers = this.effective.get(folderId)?.readers;
    if (readers === undefined || readers === "closed") return false;
    return readers === "all" || readers.has(userId);
  }

  /** Authorization only; admission must separately verify source and write capability. */
  canUpload(folderId: string, userId: string | null): boolean {
    return (
      userId !== null &&
      this.canRead(folderId, userId) &&
      this.uploaders.get(folderId)?.has(userId) === true
    );
  }

  canManage(folderId: string, userId: string | null): boolean {
    return (
      userId !== null &&
      this.canRead(folderId, userId) &&
      this.managers.get(folderId)?.has(userId) === true
    );
  }

  // Access after a move must not increase or decrease for anyone, including
  // a user absent from the current request. An inherited branch can move
  // only between parents with exactly equal effective rights.
  samePolicy(left: string, right: string): boolean {
    const l = this.effective.get(left),
      r = this.effective.get(right);
    if (!l || !r || l.suspended || r.suspended) return false;
    const eq = (
      a: ReadonlySet<string> | undefined,
      b: ReadonlySet<string> | undefined,
    ) =>
      (a?.size ?? 0) === (b?.size ?? 0) &&
      [...(a ?? [])].every((x) => b?.has(x));
    const readers =
      typeof l.readers === "string" || typeof r.readers === "string"
        ? l.readers === r.readers
        : eq(l.readers, r.readers);
    return (
      readers &&
      eq(this.uploaders.get(left), this.uploaders.get(right)) &&
      eq(this.publishers.get(left), this.publishers.get(right)) &&
      eq(this.managers.get(left), this.managers.get(right))
    );
  }
  canManageSubtree(
    folderId: string,
    destinationParent: string,
    userId: string | null,
  ): boolean {
    const sourceParent = this.folders.get(folderId);
    if (
      !sourceParent ||
      !this.canManage(sourceParent, userId) ||
      !this.canManage(destinationParent, userId) ||
      !this.samePolicy(sourceParent, destinationParent)
    )
      return false;
    const queue = [folderId];
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i]!;
      if (current === destinationParent || !this.canManage(current, userId))
        return false;
      queue.push(...(this.children.get(current) ?? []));
    }
    return true;
  }

  visibleChildren(folderId: string, userId: string | null): string[] {
    if (!this.canRead(folderId, userId)) return [];
    return (this.children.get(folderId) ?? []).filter((id) =>
      this.canRead(id, userId),
    );
  }

  entryPoints(userId: string | null): string[] {
    if (!userId) return [];
    const result: string[] = [];
    for (const [id, parentId] of this.folders) {
      if (
        this.canRead(id, userId) &&
        (parentId === null || !this.canRead(parentId, userId))
      ) {
        result.push(id);
      }
    }
    return result;
  }
}
