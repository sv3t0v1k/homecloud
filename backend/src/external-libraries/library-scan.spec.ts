import {
  DescriptorLibraryScan,
  libraryDescriptorIdentity,
  type LibraryScanPort,
} from "./library-scan";

function fixture() {
  const close: string[] = [];
  let generation = 1n;
  const entries = [
    { name: Buffer.from("Фото"), kind: "folder" as const },
    { name: Buffer.from("файл.txt"), kind: "file" as const },
    { name: Buffer.from("ссылка"), kind: "unsupported" as const },
  ];
  const port: LibraryScanPort = {
    verify: () => undefined,
    open(path, kind) {
      const key = path.join("/");
      return {
        fd: kind === "directory" ? 11 : 22,
        close() {
          close.push(key || ".");
        },
      };
    },
    inspect(fd) {
      return {
        dev: 1n,
        ino: BigInt(fd),
        birthtimeNs: 10n,
        ctimeNs: fd === 11 ? generation : 4n,
        mtimeNs: fd === 11 ? generation : 4n,
        size: fd === 22 ? 5n : 0n,
        nlink: 1n,
      };
    },
    async *entries() {
      yield* entries;
    },
  };
  return {
    scan: new DescriptorLibraryScan("test-source", port),
    clone: () => {
      generation++;
    },
    close,
  };
}

describe("scan through an enrolled library descriptor", () => {
  it("preserves indexed file and folder identities when the bound disk is renumbered", () => {
    const previous = {
      dev: 1n,
      ino: 11n,
      birthtimeNs: 10n,
      ctimeNs: 2n,
      mtimeNs: 3n,
      size: 5n,
      nlink: 1n,
    };
    const rebooted = { ...previous, dev: 2n };
    expect(libraryDescriptorIdentity(rebooted, "folder")).toBe(
      libraryDescriptorIdentity(previous, "folder"),
    );
    expect(libraryDescriptorIdentity(rebooted, "file")).toBe(
      libraryDescriptorIdentity(previous, "file"),
    );
    expect(
      libraryDescriptorIdentity({ ...rebooted, birthtimeNs: 11n }, "folder"),
    ).not.toBe(libraryDescriptorIdentity(previous, "folder"));
  });

  it("indexes normal files and directories without following other entries", async () => {
    const f = fixture();
    const nodes = [];
    for await (const entry of f.scan.children([])) nodes.push(entry);
    expect(nodes.map(({ name, kind }) => [name, kind])).toEqual([
      ["Фото", "folder"],
      ["файл.txt", "file"],
    ]);
    expect(nodes[1]).toHaveProperty("size", 5);
    expect(f.close).toEqual(["Фото", "файл.txt", ".", "."]);
  });

  it("rejects a directory changed while it was enumerated", async () => {
    const f = fixture();
    const iterator = f.scan.children([])[Symbol.asyncIterator]();
    await iterator.next();
    f.clone();
    await expect(async () => {
      while (!(await iterator.next()).done) continue;
    }).rejects.toThrow("directory changed");
    expect(f.close).toContain(".");
  });

  it("closes directory descriptors if the caller cancels an ongoing scan", async () => {
    const f = fixture();
    const abort = new AbortController();
    const iterator = f.scan.children([], abort.signal)[Symbol.asyncIterator]();
    await iterator.next();
    abort.abort();
    await expect(iterator.next()).rejects.toHaveProperty("name", "AbortError");
    expect(f.close).toEqual(["Фото", "."]);
  });
});
