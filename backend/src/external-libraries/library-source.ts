import { closeSync, fstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  linuxMountIdentity,
  validateRoot,
  type ExpectedMount,
} from "../storage/storage-mount-registry";

type DirectoryIdentity = { dev: bigint; ino: bigint; birthtimeNs: bigint };

export interface ExternalLibraryMount {
  readonly root: string;
  readonly expectedMount: ExpectedMount;
  /** Enrolled by the operator after checking the actual volume, not supplied by an API caller. */
  readonly rootIdentity: DirectoryIdentity;
}

type NativeExternalRead = {
  openRoot(path: string): number;
  mountId(fd: number): string;
  openEntry(rootFd: number, key: string, directory: boolean): number;
};

export interface ExternalReadPort extends NativeExternalRead {
  readMountInfo(): string;
  identity(fd: number): DirectoryIdentity;
  close(fd: number): void;
}

const loadNative = createRequire(__filename);
function linuxReadPort(): ExternalReadPort {
  if (process.platform !== "linux")
    throw new Error("External libraries require Linux");
  const native = loadNative(
    join(__dirname, "../../native/external-read.node"),
  ) as NativeExternalRead;
  return {
    openRoot: native.openRoot,
    mountId: native.mountId,
    openEntry: native.openEntry,
    close: closeSync,
    readMountInfo: () => readFileSync("/proc/self/mountinfo", "utf8"),
    identity: (fd) => fstatSync(fd, { bigint: true }),
  };
}

export interface ExternalReadLease {
  readonly fd: number;
  close(): void;
}

export class LibrarySource {
  private readonly binding: ExternalLibraryMount;

  constructor(
    binding: ExternalLibraryMount,
    private readonly io: ExternalReadPort = linuxReadPort(),
  ) {
    validateRoot(binding.root);
    if (
      !binding.expectedMount.source ||
      !binding.expectedMount.filesystemRoot ||
      !binding.expectedMount.filesystemType ||
      binding.rootIdentity.ino === 0n ||
      binding.rootIdentity.birthtimeNs <= 0n
    ) {
      throw new Error("External library root is not enrolled");
    }
    this.binding = {
      root: binding.root,
      expectedMount: { ...binding.expectedMount },
      rootIdentity: { ...binding.rootIdentity },
    };
  }

  private liveMount() {
    const current = linuxMountIdentity(
      this.binding.root,
      this.io.readMountInfo(),
      this.binding.expectedMount,
    );
    if (!current?.readOnly)
      throw new Error("External library mount unavailable");
    return current;
  }

  verify(): void {
    this.withVerifiedRoot(() => undefined);
  }

  private withVerifiedRoot<T>(use: (fd: number) => T): T {
    const expected = this.liveMount();
    const [expectedId] = JSON.parse(expected.fingerprint) as [string];
    const root = this.io.openRoot(this.binding.root);
    try {
      const actual = this.io.identity(root);
      const pinned = this.binding.rootIdentity;
      if (
        this.io.mountId(root) !== expectedId ||
        actual.dev !== pinned.dev ||
        actual.ino !== pinned.ino ||
        actual.birthtimeNs !== pinned.birthtimeNs ||
        this.liveMount().fingerprint !== expected.fingerprint
      ) {
        throw new Error("External library root changed");
      }
      return use(root);
    } finally {
      this.io.close(root);
    }
  }

  open(
    parts: readonly string[],
    kind: "file" | "directory",
  ): ExternalReadLease {
    const key = parts.join("/");
    if (
      (kind === "file" && parts.length === 0) ||
      Buffer.byteLength(key) >= 4096 ||
      parts.some(
        (entry) =>
          !entry ||
          entry === "." ||
          entry === ".." ||
          entry.includes("/") ||
          entry.includes("\0") ||
          Buffer.byteLength(entry) > 255 ||
          Buffer.from(entry, "utf8").toString("utf8") !== entry,
      )
    ) {
      throw new Error("Invalid external library entry");
    }
    return this.withVerifiedRoot((root) => {
      const before = this.liveMount();
      const [mountId] = JSON.parse(before.fingerprint) as [string];
      if (this.io.mountId(root) !== mountId)
        throw new Error("External library root changed");
      const fd = this.io.openEntry(root, key || ".", kind === "directory");
      try {
        if (
          this.liveMount().fingerprint !== before.fingerprint ||
          this.io.mountId(root) !== mountId
        )
          throw new Error("External library root changed");
      } catch (error) {
        this.io.close(fd);
        throw error;
      }
      let open = true;
      return {
        get fd() {
          if (!open) throw new Error("External library read lease closed");
          return fd;
        },
        close: () => {
          if (!open) return;
          open = false;
          this.io.close(fd);
        },
      };
    });
  }
}
