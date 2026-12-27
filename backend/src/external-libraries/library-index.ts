type LibraryNode =
  | { readonly kind: "folder"; readonly identity: string }
  | { readonly kind: "file"; readonly identity: string; readonly size: number };

export interface LibraryScan {
  readonly sourceIdentity: string;
  verify(): Promise<void>;
  children(
    path: readonly string[],
    signal?: AbortSignal,
  ): AsyncIterable<LibraryNode & { readonly name: string }>;
}

export interface LibrarySnapshot {
  readonly sourceIdentity: string;
  readonly entries: readonly (LibraryNode & {
    readonly path: readonly string[];
  })[];
}

export interface LibrarySnapshotStore {
  /** Publish all entries in one transaction, fencing against changes to the library configuration. */
  publish(libraryId: string, snapshot: LibrarySnapshot): Promise<void>;
}

export class LibraryIndexer {
  private readonly running = new Set<string>();

  constructor(
    private readonly store: LibrarySnapshotStore,
    private readonly limits: Readonly<{ maxEntries: number; maxDepth: number }>,
  ) {
    if (
      !Number.isSafeInteger(limits.maxEntries) ||
      limits.maxEntries < 1 ||
      !Number.isSafeInteger(limits.maxDepth) ||
      limits.maxDepth < 1
    ) {
      throw new Error("Invalid external library scan limits");
    }
  }

  async reindex(
    libraryId: string,
    source: LibraryScan,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.running.has(libraryId))
      throw new Error("Library scan already running");
    this.running.add(libraryId);
    try {
      signal?.throwIfAborted();
      await source.verify();
      const entries: (LibraryNode & { path: readonly string[] })[] = [];
      const pending: (readonly string[])[] = [[]];
      while (pending.length > 0) {
        const directory = pending.pop()!;
        const names = new Set<string>();
        signal?.throwIfAborted();
        for await (const node of source.children(directory, signal)) {
          signal?.throwIfAborted();
          const name = node.name;
          if (
            !name ||
            name === "." ||
            name === ".." ||
            name.includes("/") ||
            name.includes("\0") ||
            Buffer.byteLength(name, "utf8") > 255 ||
            names.has(name) ||
            !node.identity
          ) {
            throw new Error("Invalid external library listing");
          }
          if (entries.length >= this.limits.maxEntries)
            throw new Error("Library scan entry limit exceeded");
          names.add(name);
          // Private management namespace is never indexed, even in a legacy
          // source or after rollback of the database. It cannot be browsed by
          // a fabricated path key.
          if (name.startsWith(".homecloud-management-")) continue;
          const path = [...directory, name];
          if (path.length > this.limits.maxDepth)
            throw new Error("Library scan depth limit exceeded");
          if (node.kind === "folder") {
            entries.push({ path, kind: "folder", identity: node.identity });
            pending.push(path);
          } else if (
            node.kind === "file" &&
            Number.isSafeInteger(node.size) &&
            node.size >= 0
          ) {
            entries.push({
              path,
              kind: "file",
              identity: node.identity,
              size: node.size,
            });
          } else {
            throw new Error("Invalid external library entry");
          }
        }
      }
      signal?.throwIfAborted();
      await source.verify();
      signal?.throwIfAborted();
      await this.store.publish(libraryId, {
        sourceIdentity: source.sourceIdentity,
        entries,
      });
    } finally {
      this.running.delete(libraryId);
    }
  }
}
