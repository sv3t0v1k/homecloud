import { fstatSync, type OpenDirOptions } from "node:fs";
import { opendir } from "node:fs/promises";
import type { LibraryScan } from "./library-index";
import type { ExternalReadLease, LibrarySource } from "./library-source";

type Entry = {
  readonly name: Buffer;
  readonly kind: "file" | "folder" | "unsupported";
};
type Observation = Readonly<{
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
  size: bigint;
  nlink: bigint;
}>;

export interface LibraryScanPort {
  verify(): void;
  open(path: readonly string[], kind: "file" | "directory"): ExternalReadLease;
  inspect(fd: number): Observation;
  entries(fd: number): AsyncIterable<Entry>;
}

export function libraryDescriptorIdentity(
  stat: Observation,
  kind: "file" | "folder",
): string {
  if (stat.ino === 0n || stat.birthtimeNs <= 0n)
    throw new Error("Missing file identity");
  // Index keys are scoped to a verified source. Linux device numbers can
  // change on reboot; exact mount and device checks occur before this call.
  const parts = [stat.ino, stat.birthtimeNs];
  if (kind === "file") {
    if (stat.nlink !== 1n) throw new Error("Unsupported library hard link");
    parts.push(stat.ctimeNs, stat.mtimeNs, stat.size);
  }
  return parts.join(":");
}

function sameDirectory(left: Observation, right: Observation): boolean {
  return (
    left.dev === right.dev &&
    libraryDescriptorIdentity(left, "folder") ===
      libraryDescriptorIdentity(right, "folder") &&
    left.ctimeNs === right.ctimeNs &&
    left.mtimeNs === right.mtimeNs
  );
}

async function* linuxEntries(fd: number): AsyncIterable<Entry> {
  const dir = await opendir(`/proc/self/fd/${fd}`, {
    encoding: "buffer" as OpenDirOptions["encoding"], // Node returns raw filenames; the runtime supports this option.
    bufferSize: 32,
  });
  for await (const entry of dir) {
    const name: unknown = entry.name;
    if (!Buffer.isBuffer(name))
      throw new Error("Cannot determine library file name");
    yield {
      name,
      kind: entry.isDirectory()
        ? "folder"
        : entry.isFile()
          ? "file"
          : "unsupported",
    };
  }
}

/** A fresh instance belongs to one scan of one approved source. */
export class DescriptorLibraryScan implements LibraryScan {
  private readonly discoveredFolders = new Map<string, string>();

  constructor(
    readonly sourceIdentity: string,
    private readonly io: LibraryScanPort,
  ) {}

  static fromSource(
    sourceIdentity: string,
    source: LibrarySource,
  ): DescriptorLibraryScan {
    return new DescriptorLibraryScan(sourceIdentity, {
      verify: () => source.verify(),
      open: (path, kind) => source.open(path, kind),
      inspect: (fd) => fstatSync(fd, { bigint: true }),
      entries: linuxEntries,
    });
  }

  async verify(): Promise<void> {
    this.io.verify();
  }

  async *children(
    path: readonly string[],
    signal?: AbortSignal,
  ): ReturnType<LibraryScan["children"]> {
    signal?.throwIfAborted();
    const folder = this.io.open(path, "directory");
    try {
      const current = this.io.inspect(folder.fd);
      const identity = libraryDescriptorIdentity(current, "folder");
      const key = JSON.stringify(path);
      if (path.length > 0 && this.discoveredFolders.get(key) !== identity) {
        throw new Error("External library directory changed");
      }
      this.discoveredFolders.delete(key);
      const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      for await (const entry of this.io.entries(folder.fd)) {
        signal?.throwIfAborted();
        if (entry.kind === "unsupported") continue;
        const name = decode.decode(entry.name);
        const childPath = [...path, name];
        const node = this.io.open(
          childPath,
          entry.kind === "folder" ? "directory" : "file",
        );
        let stat: Observation;
        try {
          stat = this.io.inspect(node.fd);
        } finally {
          node.close();
        }
        const identity = libraryDescriptorIdentity(stat, entry.kind);
        if (entry.kind === "folder") {
          this.discoveredFolders.set(JSON.stringify(childPath), identity);
          yield { name, kind: "folder", identity };
        } else {
          const size = Number(stat.size);
          if (!Number.isSafeInteger(size) || size < 0)
            throw new Error("Invalid library file size");
          yield { name, kind: "file", identity, size };
        }
      }
      signal?.throwIfAborted();
      const observed = this.io.open(path, "directory");
      try {
        if (!sameDirectory(current, this.io.inspect(observed.fd)))
          throw new Error("External library directory changed");
      } finally {
        observed.close();
      }
    } finally {
      folder.close();
    }
  }
}
