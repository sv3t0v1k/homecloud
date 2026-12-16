import {
  LibraryIndexer,
  type LibraryScan,
  type LibrarySnapshot,
} from "./library-index";

function fixture(scan: LibraryScan) {
  const previous: LibrarySnapshot = { sourceIdentity: "old", entries: [] };
  let active = previous;
  const indexer = new LibraryIndexer(
    {
      async publish(_id, candidate) {
        active = candidate;
      },
    },
    { maxEntries: 4, maxDepth: 3 },
  );
  return { indexer, scan, active: () => active, previous };
}

describe("external library index generations", () => {
  it("publishes the whole nested tree after verifying the source", async () => {
    const f = fixture({
      sourceIdentity: "mounted-disk",
      async verify() {},
      async *children(path) {
        if (path.length === 0)
          yield { name: "Photos", kind: "folder", identity: "folder" };
        else
          yield { name: "pic.jpg", kind: "file", identity: "file", size: 11 };
      },
    });
    await f.indexer.reindex("library", f.scan);
    expect(f.active()).toEqual({
      sourceIdentity: "mounted-disk",
      entries: [
        { path: ["Photos"], kind: "folder", identity: "folder" },
        {
          path: ["Photos", "pic.jpg"],
          kind: "file",
          identity: "file",
          size: 11,
        },
      ],
    });
  });

  it("leaves the previous index active after an incomplete scan", async () => {
    const f = fixture({
      sourceIdentity: "mounted-disk",
      async verify() {},
      async *children() {
        yield { name: "pic.jpg", kind: "file", identity: "file", size: 11 };
        throw new Error("Сбой чтения");
      },
    });
    await expect(f.indexer.reindex("library", f.scan)).rejects.toThrow(
      "Сбой чтения",
    );
    expect(f.active()).toBe(f.previous);
  });

  it("does not publish after source verification fails at the end", async () => {
    let verifications = 0;
    const f = fixture({
      sourceIdentity: "mounted-disk",
      async verify() {
        if (++verifications === 2) throw new Error("Диск отключён");
      },
      async *children() {
        yield { name: "pic.jpg", kind: "file", identity: "file", size: 11 };
      },
    });
    await expect(f.indexer.reindex("library", f.scan)).rejects.toThrow(
      "Диск отключён",
    );
    expect(f.active()).toBe(f.previous);
  });

  it("does not publish a truncated index when the entry budget is exhausted", async () => {
    const f = fixture({
      sourceIdentity: "mounted-disk",
      async verify() {},
      async *children() {
        for (let n = 0; n < 5; n++)
          yield { name: String(n), kind: "file", identity: String(n), size: 0 };
      },
    });
    await expect(f.indexer.reindex("library", f.scan)).rejects.toThrow(
      "entry limit",
    );
    expect(f.active()).toBe(f.previous);
  });

  it("rejects a second scan of the same library and frees the slot after cancellation", async () => {
    const controller = new AbortController();
    const f = fixture({
      sourceIdentity: "mounted-disk",
      async verify() {},
      async *children() {
        controller.abort();
        yield { name: "pic.jpg", kind: "file", identity: "file", size: 11 };
      },
    });
    const first = f.indexer.reindex("library", f.scan, controller.signal);
    await expect(f.indexer.reindex("library", f.scan)).rejects.toThrow(
      "already running",
    );
    await expect(first).rejects.toHaveProperty("name", "AbortError");
    expect(f.active()).toBe(f.previous);
    await f.indexer.reindex("library", f.scan);
    expect(f.active()).not.toBe(f.previous);
  });
});
