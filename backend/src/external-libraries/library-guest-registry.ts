import { constants } from "node:fs";
import { lstat, open, readFile, type FileHandle } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

const registryMount = "/external-link-registry";
const digestPattern = /^[a-f0-9]{64}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function code(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

type MountPin = {
  readonly device: string;
  readonly inode: string;
  readonly birthtimeNs: string;
};

export class GuestRegistryOperationExists extends Error {}

export class GuestLinkRegistry {
  constructor(
    private readonly directory?: string,
    private readonly pin?: MountPin,
  ) {}

  static fromConfiguration(raw: string | undefined): GuestLinkRegistry {
    if (!raw) return new GuestLinkRegistry();
    const pin = JSON.parse(raw) as MountPin;
    if (
      Object.keys(pin).length !== 3 ||
      ![pin.device, pin.inode, pin.birthtimeNs].every(
        (field) =>
          typeof field === "string" && /^[1-9][0-9]{0,20}$/.test(field),
      )
    )
      throw new Error("Invalid external guest registry pin");
    return new GuestLinkRegistry(registryMount, pin);
  }

  private key(hash: string): string {
    if (!digestPattern.test(hash))
      throw new Error("Invalid guest registry key");
    return hash;
  }

  private async withRoot<T>(
    operation: (directory: FileHandle, prefix: string) => Promise<T>,
  ): Promise<T> {
    const path = this.directory;
    if (
      !path ||
      !isAbsolute(path) ||
      path !== resolve(path) ||
      process.platform !== "linux"
    )
      throw new Error("External guest registry directory is unavailable");

    const directory = await open(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    // Keep the registered directory pinned across asynchronous filesystem work.
    try {
      const info = await directory.stat({ bigint: true });
      if (
        !info.isDirectory() ||
        info.uid !== BigInt(process.geteuid!()) ||
        (info.mode & 0o777n) !== 0o700n
      )
        throw new Error("External guest registry must be private");
      if (this.pin) {
        const [mounts, fdinfo] = await Promise.all([
          readFile("/proc/self/mountinfo", "utf8"),
          readFile(`/proc/self/fdinfo/${directory.fd}`, "utf8"),
        ]);
        const candidates = mounts
          .split("\n")
          .map((line) => line.split(" "))
          .filter(
            (fields) => fields[4] === path || fields[4]?.startsWith(path + "/"),
          );
        const mount = candidates[0];
        const id = /^mnt_id:\s+(\d+)$/m.exec(fdinfo)?.[1];
        const kind = mount?.[mount.indexOf("-") + 1];
        if (
          candidates.length !== 1 ||
          !mount ||
          mount[4] !== path ||
          !id ||
          mount[0] !== id ||
          !mount[5]?.split(",").includes("rw") ||
          (kind !== "ext4" && kind !== "xfs") ||
          this.pin.device !== String(info.dev) ||
          this.pin.inode !== String(info.ino) ||
          this.pin.birthtimeNs !== String(info.birthtimeNs)
        )
          throw new Error("External guest registry mount changed");
      }
      return await operation(directory, `/proc/self/fd/${directory.fd}/`);
    } finally {
      await directory.close();
    }
  }

  private async present(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if (code(error) === "ENOENT") return false;
      throw error;
    }
  }

  private async issued(path: string): Promise<boolean> {
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const info = await file.stat();
      return (
        info.isFile() &&
        info.nlink === 1 &&
        info.size === 0 &&
        info.uid === process.geteuid!() &&
        (info.mode & 0o777) === 0o600
      );
    } finally {
      await file.close();
    }
  }

  private async mark(
    directory: FileHandle,
    path: string,
    idempotent: boolean,
  ): Promise<void> {
    let file: FileHandle;
    try {
      file = await open(
        path,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      if (!idempotent || code(error) !== "EEXIST") throw error;
      // A repeated revoke still must flush any earlier directory entry.
      await directory.sync();
      return;
    }
    try {
      await file.sync();
      await directory.sync();
    } finally {
      await file.close();
    }
  }

  async issue(hash: string): Promise<void> {
    const key = this.key(hash);
    await this.withRoot(async (directory, prefix) => {
      if (await this.present(prefix + "r-" + key))
        throw new Error("Guest link already revoked");
      await this.mark(directory, prefix + "i-" + key, false);
    });
  }

  async revoke(hash: string): Promise<void> {
    const key = this.key(hash);
    await this.withRoot((directory, prefix) =>
      this.mark(directory, prefix + "r-" + key, true),
    );
  }

  async isActive(hash: string): Promise<boolean> {
    try {
      const key = this.key(hash);
      return await this.withRoot(
        async (_, prefix) =>
          (await this.issued(prefix + "i-" + key)) &&
          !(await this.present(prefix + "r-" + key)),
      );
    } catch {
      return false;
    }
  }

  async reserve(hash: string, requestId: string): Promise<void> {
    const key = this.key(hash);
    if (!uuidPattern.test(requestId))
      throw new Error("Invalid guest operation");
    await this.withRoot(async (directory, prefix) => {
      if (
        !(await this.issued(prefix + "i-" + key)) ||
        (await this.present(prefix + "r-" + key))
      )
        throw new Error("Guest link unavailable");
      try {
        await this.mark(
          directory,
          prefix + "u-" + key + "-" + requestId.toLowerCase(),
          false,
        );
      } catch (error) {
        if (code(error) === "EEXIST")
          throw new GuestRegistryOperationExists(
            "Guest operation already recorded",
          );
        throw error;
      }
    });
  }
}
