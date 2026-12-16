import { closeSync, fstatSync, readFileSync, statfsSync, write } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { linuxMountIdentity } from "../storage/storage-mount-registry";
import type { RegisteredLibrarySource } from "./library-catalog";
import { collectExternalUpload } from "./library-publish-stream";
import { libraryDescriptorIdentity } from "./library-scan";
import { LibrarySource } from "./library-source";

interface PublishPort {
  root(path: string): number;
  directory(root: number, key: string): number;
  mountId(fd: number): string;
  stage(directory: number): number;
  publish(directory: number, staged: number, name: string): boolean;
}

export type ExternalUploadReceipt = {
  readonly bytes: number;
  readonly sha256: string;
  readonly inode: string;
};

const loadNative = createRequire(__filename);
const reserveBytes = 256n * 1024n * 1024n;

export function parseWriterKeys(input: unknown): ReadonlySet<string> {
  const keys = new Set<string>();
  if (input === undefined || input === "") return keys;
  if (typeof input !== "string" || input.length > 1024)
    throw new Error("Invalid external library writer keys");
  for (const key of input.split(",")) {
    if (
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(key) ||
      keys.has(key) ||
      keys.size >= 16
    ) {
      throw new Error("Invalid external library writer keys");
    }
    keys.add(key);
  }
  return keys;
}

export function externalUploadName(raw: string): string {
  const name = raw.normalize("NFC");
  if (
    !name ||
    name !== name.trim() ||
    name.startsWith(".") ||
    name.includes("/") ||
    name.includes("\\") ||
    Buffer.byteLength(name) > 200 ||
    Buffer.from(name).toString("utf8") !== name ||
    Array.from(name).some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
    )
  ) {
    throw new Error("Unsupported external upload name");
  }
  return name;
}

function append(fd: number, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    let written = 0;
    function next() {
      if (written === data.length) {
        resolve();
        return;
      }
      write(fd, data, written, data.length - written, null, (error, bytes) => {
        if (error || bytes <= 0) {
          reject(error ?? new Error("External upload write stopped"));
          return;
        }
        written += bytes;
        next();
      });
    }
    next();
  });
}

function objectIdentity(fd: number): string {
  const st = fstatSync(fd, { bigint: true });
  if (st.birthtimeNs <= 0n || st.ino === 0n)
    throw new Error("Missing external publication identity");
  return [st.dev, st.ino, st.birthtimeNs].join(":");
}

/** Optional native writer; configuration and final account/link admission are separate gates. */
export class LibraryPublisher {
  private readonly writer: PublishPort;
  private readonly reader: LibrarySource;
  private readonly writableRoot: string;

  constructor(private readonly enrollment: RegisteredLibrarySource) {
    if (process.platform !== "linux")
      throw new Error("External publication requires Linux");
    this.writer = loadNative(
      join(__dirname, "../../native/external-publish.node"),
    ) as PublishPort;
    this.reader = new LibrarySource(enrollment.binding);
    this.writableRoot = `/external-deposits/${enrollment.key}`;
  }

  private liveWriter() {
    const current = linuxMountIdentity(
      this.writableRoot,
      readFileSync("/proc/self/mountinfo", "utf8"),
      this.enrollment.binding.expectedMount,
    );
    if (!current || current.readOnly)
      throw new Error("External library write mount unavailable");
    return current;
  }

  private matchRoot(root: number, fingerprint: string): void {
    const [mountId] = JSON.parse(fingerprint) as [string];
    const st = fstatSync(root, { bigint: true });
    const enrolled = this.enrollment.binding.rootIdentity;
    if (
      this.writer.mountId(root) !== mountId ||
      st.dev !== enrolled.dev ||
      st.ino !== enrolled.ino ||
      st.birthtimeNs !== enrolled.birthtimeNs ||
      this.liveWriter().fingerprint !== fingerprint
    ) {
      throw new Error("External library write mount changed");
    }
    this.reader.verify();
  }

  async stage<T>(
    path: readonly string[],
    folderIdentity: string,
    declared: number,
    body: AsyncIterable<unknown>,
    signal: AbortSignal,
    commit: (
      receipt: ExternalUploadReceipt,
      link: (name: string) => boolean,
    ) => Promise<T>,
  ): Promise<T> {
    const approved = this.liveWriter();
    const root = this.writer.root(this.writableRoot);
    let directory: number | undefined, staged: number | undefined;
    try {
      this.matchRoot(root, approved.fingerprint);
      const relative = path.join("/") || ".";
      // The reader validates all path components and the corresponding real directory first.
      const readFolder = this.reader.open(path, "directory");
      try {
        directory = this.writer.directory(root, relative);
        if (
          objectIdentity(directory) !== objectIdentity(readFolder.fd) ||
          (path.length > 0 &&
            libraryDescriptorIdentity(
              fstatSync(readFolder.fd, { bigint: true }),
              "folder",
            ) !== folderIdentity)
        ) {
          throw new Error("External library target folder changed");
        }
      } finally {
        readFolder.close();
      }
      const fs = statfsSync(`/proc/self/fd/${directory}`, { bigint: true });
      if (fs.bavail * fs.bsize < BigInt(declared) + reserveBytes)
        throw new Error("External library drive has insufficient space");
      staged = this.writer.stage(directory);
      const fd = staged,
        parent = directory;
      const receipt = await collectExternalUpload(
        body,
        { append: (buffer) => append(fd, buffer) },
        declared,
        signal,
      );
      let attempted = false;
      return await commit({ ...receipt, inode: objectIdentity(fd) }, (name) => {
        if (attempted)
          throw new Error("External publication already attempted");
        attempted = true;
        signal.throwIfAborted();
        this.matchRoot(root, approved.fingerprint);
        const confirm = this.reader.open(path, "directory");
        try {
          if (objectIdentity(confirm.fd) !== objectIdentity(parent))
            throw new Error("External library folder changed");
          if (
            path.length > 0 &&
            libraryDescriptorIdentity(
              fstatSync(confirm.fd, { bigint: true }),
              "folder",
            ) !== folderIdentity
          ) {
            throw new Error("External library target folder changed");
          }
          return this.writer.publish(parent, fd, externalUploadName(name));
        } finally {
          confirm.close();
        }
      });
    } finally {
      try {
        if (staged !== undefined) closeSync(staged);
      } finally {
        try {
          if (directory !== undefined) closeSync(directory);
        } finally {
          closeSync(root);
        }
      }
    }
  }
}
