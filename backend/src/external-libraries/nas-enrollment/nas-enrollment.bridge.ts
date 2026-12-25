import {
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "node:crypto";
import { constants as C, promises as fs, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  Action,
  disabled,
  NasRequest,
  nasRequest,
  NasStatus,
  queued,
  parseNasStatus,
} from "./nas-enrollment.contract";

type Paths = { inbox: string; statusDir: string };
type Ownership = { rootUid: number; backendUid: number; backendGid: number };
const installedOwners = { rootUid: 0, backendUid: 1001, backendGid: 65533 };
const limit = 4096,
  inlet = "/run/homecloud-update/inbox",
  receipts = "/run/homecloud-update/status";
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code;
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const busy = () =>
  new ConflictException({
    code: "HOST_BUSY",
    message: "Host operation already in progress",
  });
const unavailable = (code: "UNAVAILABLE" | "POLICY_DISABLED" = "UNAVAILABLE") =>
  new ServiceUnavailableException({
    code,
    message: "NAS host bridge unavailable",
  });

export function configuredNasBridge(
  config: ConfigService,
): NasEnrollmentBridge {
  // A legacy installer and an arbitrary web env path cannot opt in. Only the
  // signed installer has these fixed bind targets; the root policy is not mounted here.
  const enabled =
    config.get("UPDATE_INSTALL_BRIDGE_ENABLED") === "true" &&
    config.get("UPDATE_REQUEST_INBOX") === inlet &&
    config.get("UPDATE_STATUS_FILE") === join(receipts, "current.json") &&
    config.get("UPDATE_INSTALLED_LOCK_PATH") ===
      join(receipts, "installed-lock.json");
  return new NasEnrollmentBridge(
    enabled ? { inbox: inlet, statusDir: receipts } : null,
  );
}

/** Shared updater inlet: distinguish no NAS capability yet from a present
 * root receipt which must be reconciled before another ordinary update. */
export async function nasEnrollmentBlocksUpdate(config: ConfigService): Promise<boolean> {
  if (config.get("UPDATE_REQUEST_INBOX") !== inlet ||
      config.get("UPDATE_STATUS_FILE") !== join(receipts,"current.json") ||
      config.get("UPDATE_INSTALL_BRIDGE_ENABLED") !== "true") return false;
  try {
    if (!(await exists(join(receipts,"nas-enrollment.json")))) return false;
    const status = await configuredNasBridge(config).status();
    return ["queued","probing","verified","activating","manual-recovery-required"].includes(status.state)
      || status.reasonCode === "UNAVAILABLE" || status.reasonCode === "RECOVERY_REQUIRED";
  } catch { return true; }
}

async function exists(path: string) {
  try {
    await fs.lstat(path);
    return true;
  } catch (error) {
    if (codeOf(error) === "ENOENT") return false;
    throw error;
  }
}
function safeRequest(current: NasStatus, request: NasRequest) {
  if (!current.enabled)
    throw unavailable(
      current.reasonCode === "POLICY_DISABLED"
        ? "POLICY_DISABLED"
        : "UNAVAILABLE",
    );
  if (request.action === "probe") {
    if (!current.allowedServers.includes(request.server))
      throw new ForbiddenException({
        code: "ADDRESS_NOT_ALLOWED",
        message: "Address not approved by the host",
      });
    if (!["idle", "failed", "connected"].includes(current.state)) throw busy();
    return;
  }
  if (
    current.state === "queued" ||
    current.state === "activating" ||
    current.state === "probing"
  )
    throw busy();
  if (
    current.state !== "verified" ||
    request.requestId !== current.requestId ||
    request.receiptSha256 !== current.receiptSha256
  )
    throw new ConflictException({
      code: "STALE_RECEIPT",
      message: "The verified NAS selection has changed",
    });
}

export class NasEnrollmentBridge {
  constructor(
    private readonly paths: Paths | null,
    private readonly owners: Ownership = installedOwners,
  ) {}

  private async dir(path: string, mode: number): Promise<Stats> {
    const stat = await fs.lstat(path);
    if (
      !stat.isDirectory() ||
      stat.uid !== this.owners.rootUid ||
      stat.gid !== this.owners.backendGid ||
      (stat.mode & 0o7777) !== mode ||
      (await fs.realpath(path)) !== path
    )
      throw Error("Unsafe NAS directory");
    return stat;
  }
  private async receipt(statusDir: string): Promise<NasStatus> {
    const path = join(statusDir, "nas-enrollment.json");
    const seen = await fs.lstat(path);
    const valid = (s: Stats) =>
      s.isFile() &&
      s.nlink === 1 &&
      s.uid === this.owners.rootUid &&
      s.gid === this.owners.backendGid &&
      (s.mode & 0o7777) === 0o640 &&
      s.size >= 1 &&
      s.size <= limit &&
      s.size === seen.size &&
      same(s, seen) &&
      s.ctimeMs === seen.ctimeMs;
    if (!valid(seen)) throw Error("Unsafe NAS status");
    const fd = await fs.open(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    try {
      if (!valid(await fd.stat())) throw Error("NAS status changed");
      const bytes = Buffer.alloc(seen.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await fd.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (
        offset !== seen.size ||
        !valid(await fd.stat()) ||
        !valid(await fs.lstat(path))
      )
        throw Error("NAS status changed");
      return parseNasStatus(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          bytes.subarray(0, offset),
        ),
      );
    } finally {
      await fd.close();
    }
  }
  private async snapshot(paths: Paths): Promise<NasStatus> {
    const [inDir, statusDir] = await Promise.all([
      this.dir(paths.inbox, 0o770),
      this.dir(paths.statusDir, 0o750),
    ]);
    const status = await this.receipt(paths.statusDir);
    // Do not open or reflect any existing inlet or updater journal. The updater
    // consumes its request before finishing; archiving alone does not mean idle.
    const [pending, updating, archiving] = await Promise.all([
      exists(join(paths.inbox, "request.json")),
      exists(join(paths.statusDir, "current.json")),
      exists(join(paths.statusDir, "archiving.json")),
    ]);
    if (
      !same(inDir, await this.dir(paths.inbox, 0o770)) ||
      !same(statusDir, await this.dir(paths.statusDir, 0o750))
    )
      throw Error("NAS bridge changed");
    if (
      status.enabled &&
      (updating ||
        archiving ||
        (pending &&
          ["idle", "failed", "connected", "verified"].includes(status.state)))
    )
      return queued(status);
    return status;
  }

  async status(): Promise<NasStatus> {
    if (!this.paths) return disabled("POLICY_DISABLED");
    try {
      return await this.snapshot(this.paths);
    } catch {
      return disabled("UNAVAILABLE");
    }
  }
  async submit(action: Action, input: unknown): Promise<NasStatus> {
    const request = nasRequest(action, input);
    const paths = this.paths;
    if (!paths) throw unavailable("POLICY_DISABLED");
    try {
      const current = await this.snapshot(paths);
      safeRequest(current, request);
      const ack = await this.publish(paths, request);
      return queued(ack, request);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw unavailable(); // never expose file paths, raw JSON or host stderr
    }
  }

  private async publish(paths: Paths, request: NasRequest): Promise<NasStatus> {
    const body = Buffer.from(JSON.stringify(request) + "\n", "utf8");
    if (body.length > limit) throw unavailable();
    const seen = await this.dir(paths.inbox, 0o770);
    const dir = await fs.open(
      paths.inbox,
      C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW,
    );
    const tmp = join(paths.inbox, ".request-" + randomUUID() + ".tmp"),
      target = join(paths.inbox, "request.json");
    let file: FileHandle | undefined, own: Stats | undefined;
    try {
      if (!same(seen, await dir.stat())) throw Error("NAS directory changed");
      file = await fs.open(
        tmp,
        C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW,
        0o600,
      );
      own = await file.stat();
      const safe = (s: Stats) =>
        s.isFile() &&
        s.uid === this.owners.backendUid &&
        s.gid === this.owners.backendGid &&
        (s.mode & 0o7777) === 0o600 &&
        s.nlink === 1 &&
        same(own!, s) &&
        s.dev === seen.dev;
      if (!safe(own)) throw Error("Unsafe NAS staging");
      await file.writeFile(body);
      await file.sync();
      const current = await this.snapshot(paths);
      safeRequest(current, request); // not an authorization receipt: the root rechecks under its own lock
      const written = await file.stat();
      if (
        written.size !== body.length ||
        !safe(written) ||
        !safe(await fs.lstat(tmp)) ||
        !same(seen, await this.dir(paths.inbox, 0o770))
      )
        throw Error("NAS staging changed");
      try {
        await fs.link(tmp, target);
      } catch (error) {
        if (codeOf(error) === "EEXIST") throw busy();
        throw error;
      }
      // No rename over the shared inlet and no removal of a published request
      // on uncertain fsync/close. The caller must poll, not blindly repeat.
      await fs.unlink(tmp);
      own = undefined;
      await dir.sync();
      return current;
    } finally {
      try {
        try {
          if (own && same(own, await fs.lstat(tmp))) await fs.unlink(tmp);
        } finally {
          await file?.close();
        }
      } finally {
        await dir.close();
      }
    }
  }
}
