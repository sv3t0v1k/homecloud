import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";

interface NativeBoundary {
  root(path: string): object;
  rootFromFd(fd: number): object;
  rootDescriptor(root: object): number;
  openReadLease(root: object, key: string): object;
  open(root: object, key: string, mode: "r" | "rw" | "wx"): number;
  openAnonymousSsdTemporary(root: object, key: string, parentFd: number): number;
  sealSsdTemporary(root: object, key: string, parentFd: number, fd: number, seal: string): void;
  linkSsdTemporary(root: object, key: string, parentFd: number, fd: number, seal: string): void;
  readSsdTemporarySeal(root: object, fd: number): string | undefined;
  ssdTemporaryBirth(root: object, fd: number): string;
  directory(root: object, key: string): number;
  mkdir(root: object, key: string): void;
  rename(root: object, source: string, destination: string): void;
  remove(root: object, key: string, recursive: boolean): void;
  list(root: object, key: string): string[];
  lock(root: object, fd: number): void;
  lockShared(root: object, fd: number): void;
  lockDirectory(root: object, key: string, fd: number): void;
  removeOwned(root: object, key: string, fd: number): void;
  removeVersionOwned(root: object, key: string, fd: number): void;
  hintWriteback?(root: object, key: string, fd: number, offset: number): Promise<boolean>;
  close(root: object): void;
}
const loadNative = createRequire(__filename);
let binding: NativeBoundary | undefined;
function native(): NativeBoundary {
  if (process.platform !== "linux")
    throw new Error("Secure upload filesystem requires Linux");
  // App-owned build artifact; no search in storage, env or working directory.
  return (binding ??= loadNative(
    path.join(__dirname, "../../native/secure-fs.node"),
  ) as NativeBoundary);
}

/** Paths are labels only. Every lookup/mutation is relative to a module-owned FD. */
export class SecureFilesystem {
  private readonly capability: object;
  private closed = false;
  constructor(
    readonly root: string,
    expected: Pick<fs.Stats, "dev" | "ino">,
    pinnedDescriptor?: number,
  ) {
    if (pinnedDescriptor !== undefined &&
      (!Number.isSafeInteger(pinnedDescriptor) ||
        pinnedDescriptor < 0 ||
        pinnedDescriptor > 2147483647)) {
      throw new Error("Invalid pinned root descriptor");
    }

    this.capability = pinnedDescriptor === undefined
      ? native().root(root)
      : native().rootFromFd(pinnedDescriptor);
    try {
      const actual = fs.fstatSync(
        native().rootDescriptor(this.capability),
      );
      if (actual.dev !== expected.dev || actual.ino !== expected.ino)
        throw new Error("Upload root changed during descriptor acquisition");
    } catch (error) {
      native().close(this.capability);
      throw error;
    }
  }
  /** Borrowed process-local FD; the caller must never close it. */
  pinnedDescriptor(): number {
    if (this.closed) throw new Error("Secure upload filesystem closed");
    return native().rootDescriptor(this.capability);
  }

  private key(absolute: string): string {
    if (this.closed) throw new Error("Secure upload filesystem closed");
    if (
      typeof absolute !== "string" ||
      absolute.includes("\0") ||
      absolute !== path.resolve(absolute)
    )
      throw new Error("Invalid upload path");
    const key = path.relative(this.root, absolute);
    if (key === "") return ".";
    if (key.startsWith("../") || key === ".." || path.isAbsolute(key))
      throw new Error("Upload path escapes root");
    return key;
  }
  openReadLease(absolute: string): {
    fd: number;
    close(): void;
  } {
    const capability = native().openReadLease(
      this.capability, this.key(absolute),
    );

    let closed = false;

    try {
      return {
        fd: native().rootDescriptor(capability),
        close() {
          if (closed) return;
          closed = true;
          native().close(capability);
        },
      };
    } catch (error) {
      native().close(capability);
      throw error;
    }
  }

  openAnonymousSsdTemporary(absolute: string, parentFd: number): number {
    return native().openAnonymousSsdTemporary(this.capability, this.key(absolute), parentFd);
  }

  sealSsdTemporary(absolute: string, parentFd: number, fd: number, seal: string): void {
    native().sealSsdTemporary(this.capability, this.key(absolute), parentFd, fd, seal);
  }

  linkSsdTemporary(absolute: string, parentFd: number, fd: number, seal: string): void {
    native().linkSsdTemporary(this.capability, this.key(absolute), parentFd, fd, seal);
  }

  readSsdTemporarySeal(fd: number): string | undefined {
    if (this.closed) throw new Error("Secure upload filesystem closed");
    return native().readSsdTemporarySeal(this.capability, fd);
  }

  ssdTemporaryBirth(fd: number): string {
    if (this.closed) throw new Error("Secure upload filesystem closed");
    return native().ssdTemporaryBirth(this.capability, fd);
  }

  open(absolute: string, mode: "r" | "rw" | "wx" = "r"): number {
    return native().open(this.capability, this.key(absolute), mode);
  }
  /**
   * Open a directory relative to the pinned root descriptor.
   * Caller owns the returned FD and must close it.
   */
  directory(absolute: string): number {
    return native().directory(this.capability, this.key(absolute));
  }
  /** Nonblocking kernel fencing on an independently pinned root descriptor. */
  lock(fd: number): void {
    if (this.closed) throw new Error("Secure upload filesystem closed");
    native().lock(this.capability, fd);
  }
  lockShared(fd: number): void {
    if (this.closed) throw new Error("Secure upload filesystem closed");
    native().lockShared(this.capability, fd);
  }
  lockDirectory(absolute: string, fd: number): void {
    native().lockDirectory(this.capability, this.key(absolute), fd);
  }
  /** Older native builds remain functional without this performance hint. */
  async hintWriteback(absolute: string, fd: number, offset: number): Promise<boolean> {
    const key = this.key(absolute);
    const addon = native();
    return addon.hintWriteback ? addon.hintWriteback(this.capability, key, fd, offset) : false;
  }
  /** Delete one name only while it still identifies the caller's owned FD. */
  removeOwned(absolute: string, fd: number): void {
    native().removeOwned(this.capability, this.key(absolute), fd);
  }
  /** Exact version object; also accepts old read-only group/world mode bits. */
  removeVersionOwned(absolute: string, fd: number): void {
    native().removeVersionOwned(this.capability, this.key(absolute), fd);
  }
  stat(absolute: string, directory = false): fs.Stats {
    const fd = directory
      ? native().directory(this.capability, this.key(absolute))
      : this.open(absolute);
    try {
      return fs.fstatSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  readStream(absolute: string, maximumBytes?: number): fs.ReadStream {
    if (
      maximumBytes !== undefined &&
      (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0)
    )
      throw new Error("Invalid chunk read limit");
    const fd = this.open(absolute);
    try {
      return fs.createReadStream("", {
        fd,
        autoClose: true,
        ...(maximumBytes === undefined ? {} : { end: maximumBytes - 1 }),
      });
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }
  writeStream(absolute: string): fs.WriteStream {
    const fd = this.open(absolute, "wx");
    try {
      return fs.createWriteStream("", { fd, autoClose: true });
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }
  write(absolute: string, bytes: Buffer): void {
    const fd = this.open(absolute, "wx");
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  sync(absolute: string, directory = false): void {
    const fd = directory
      ? native().directory(this.capability, this.key(absolute))
      : this.open(absolute, "rw");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  async syncDirectory(absolute: string): Promise<void> {
    // Keep the original directory pinned until the kernel finishes the flush.
    const fd = this.directory(absolute);
    try {
      await new Promise<void>((resolve, reject) => {
        fs.fsync(fd, error => error ? reject(error) : resolve());
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        fs.close(fd, error => error ? reject(error) : resolve());
      });
    }
  }
  mkdir(absolute: string): void {
    native().mkdir(this.capability, this.key(absolute));
  }
  rename(source: string, destination: string): void {
    native().rename(this.capability, this.key(source), this.key(destination));
  }
  remove(absolute: string, recursive = false): void {
    try {
      native().remove(this.capability, this.key(absolute), recursive);
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
  }
  list(absolute: string): string[] {
    return native().list(this.capability, this.key(absolute));
  }
  close(): void {
    if (!this.closed) {
      this.closed = true;
      native().close(this.capability);
    }
  }
}
