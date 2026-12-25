import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataSource } from "typeorm";
import { UserRole } from "../../entities/user.entity";
import {
  NasEnrollmentBridge,
  configuredNasBridge,
  nasEnrollmentBlocksUpdate,
} from "./nas-enrollment.bridge";
import { NasEnrollmentService } from "./nas-enrollment.service";

const hash = "b".repeat(64),
  requestId = "603cc798-84e6-40d0-9263-f7c5aa3c7920";
const probe = {
  mode: "read-only",
  sourceKey: "nas-media",
  server: "192.168.20.25",
  exportPath: "/media/videos",
  markerSha256: hash,
};
const append = {
  ...probe,
  mode: "append-only",
  uploadDirectory: "Загрузка",
  serverDurability: "operator-confirmed-sync",
  exportIsolation: "operator-confirmed-no-alias",
};
const idle = {
  format: "homecloud-nas-enrollment-status-v1",
  enabled: true,
  state: "idle",
  allowedServers: [probe.server],
  requestId: null,
  sourceKey: null,
  server: null,
  exportPath: null,
  mode: null,
  markerSha256: null,
  uploadDirectory: null,
  receiptSha256: null,
  reasonCode: null,
  updatedAt: "2026-12-25T10:00:00Z",
};
const verified = {
  ...idle,
  state: "verified",
  requestId,
  sourceKey: probe.sourceKey,
  server: probe.server,
  exportPath: probe.exportPath,
  mode: probe.mode,
  markerSha256: probe.markerSha256,
  receiptSha256: hash,
};
const receipt = { requestId, receiptSha256: hash };
const unavailable = {
  enabled: false,
  state: "disabled",
  allowedServers: [],
  reasonCode: "UNAVAILABLE",
  requestId: null,
  receiptSha256: null,
};
describe("NAS and ordinary updater mutual exclusion", () => {
  const config = new ConfigService({
    UPDATE_INSTALL_BRIDGE_ENABLED: "true",
    UPDATE_REQUEST_INBOX: "/run/homecloud-update/inbox",
    UPDATE_STATUS_FILE: "/run/homecloud-update/status/current.json",
    UPDATE_INSTALLED_LOCK_PATH: "/run/homecloud-update/status/installed-lock.json",
  });
  afterEach(() => jest.restoreAllMocks());
  it("blocks pending and invalid present root receipts but not absent legacy capability", async () => {
    const lstat = jest.spyOn(fs, "lstat").mockResolvedValue({} as never);
    const status = jest.spyOn(NasEnrollmentBridge.prototype, "status");
    for (const state of ["queued", "probing", "verified", "activating", "manual-recovery-required"] as const) {
      status.mockResolvedValue({ ...verified, state } as never);
      await expect(nasEnrollmentBlocksUpdate(config)).resolves.toBe(true);
    }
    status.mockResolvedValue({ ...idle } as never);
    await expect(nasEnrollmentBlocksUpdate(config)).resolves.toBe(false);
    status.mockResolvedValue({ ...unavailable } as never);
    await expect(nasEnrollmentBlocksUpdate(config)).resolves.toBe(true);
    lstat.mockRejectedValue(Object.assign(new Error("absent"), { code: "ENOENT" }));
    await expect(nasEnrollmentBlocksUpdate(config)).resolves.toBe(false);
  });
});
describe("NAS enrollment: bounded shared host bridge", () => {
  let base: string,
    inbox: string,
    statusDir: string,
    statusPath: string,
    target: string,
    owners: { rootUid: number; backendUid: number; backendGid: number },
    bridge: NasEnrollmentBridge;
  const installStatus = async (value: unknown) => {
    await fs.writeFile(statusPath, JSON.stringify(value), { mode: 0o640 });
    await fs.chmod(statusPath, 0o640);
  };
  beforeEach(async () => {
    base = await fs.realpath(
      await fs.mkdtemp(join(tmpdir(), "hc-nas-bridge-")),
    );
    inbox = join(base, "inbox");
    statusDir = join(base, "status");
    statusPath = join(statusDir, "nas-enrollment.json");
    target = join(inbox, "request.json");
    await fs.mkdir(inbox);
    await fs.chmod(inbox, 0o770);
    await fs.mkdir(statusDir);
    await fs.chmod(statusDir, 0o750);
    const { uid, gid } = await fs.stat(inbox);
    owners = { rootUid: uid, backendUid: uid, backendGid: gid };
    bridge = new NasEnrollmentBridge({ inbox, statusDir }, owners);
    await installStatus(idle);
  });
  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });
  it("only enables the exact signed deployment paths; never provisions missing host state", async () => {
    expect(
      await configuredNasBridge(
        new ConfigService({
          UPDATE_INSTALL_BRIDGE_ENABLED: "true",
          UPDATE_REQUEST_INBOX: inbox,
          UPDATE_STATUS_FILE: join(statusDir, "current.json"),
        }),
      ).status(),
    ).toMatchObject({ enabled: false });
    expect(await bridge.status()).toEqual(idle);
    await fs.unlink(statusPath);
    expect(await bridge.status()).toMatchObject(unavailable);
    await expect(bridge.submit("probe", probe)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(await fs.readdir(inbox)).toEqual([]);
  });
  it("fails closed on mode/owner/alias/size or uncontrolled status fields without exposing them", async () => {
    const wrongOwner = new NasEnrollmentBridge(
      { inbox, statusDir },
      { ...owners, rootUid: owners.rootUid + 1 },
    );
    expect(await wrongOwner.status()).toMatchObject(unavailable);
    await fs.chmod(statusPath, 0o644);
    expect(await bridge.status()).toMatchObject(unavailable);
    await fs.chmod(statusPath, 0o640);
    await fs.link(statusPath, join(base, "second"));
    expect(await bridge.status()).toMatchObject(unavailable);
    await fs.unlink(join(base, "second"));
    await fs.rename(statusPath, join(base, "regular"));
    await fs.symlink(join(base, "regular"), statusPath);
    expect(await bridge.status()).toMatchObject(unavailable);
    await fs.unlink(statusPath);
    await installStatus({ ...idle, reasonCode: "host stderr" });
    expect(await bridge.status()).toMatchObject(unavailable);
    await fs.writeFile(
      statusPath,
      JSON.stringify(idle).replace(
        '"state":"idle"',
        '"state":"disabled","state":"idle"',
      ),
    );
    expect(await bridge.status()).toMatchObject(unavailable);
    await installStatus({ ...idle, privateOutput: "root output" });
    expect(await bridge.status()).toMatchObject(unavailable);
    await installStatus({ ...idle, allowedServers: ["127.0.0.1"] });
    expect(await bridge.status()).toMatchObject(unavailable);
    await installStatus({ ...verified, markerSha256: null });
    expect(await bridge.status()).toMatchObject(unavailable);
    await installStatus({
      ...verified,
      mode: "append-only",
      uploadDirectory: null,
    });
    expect(await bridge.status()).toMatchObject(unavailable);
    await installStatus({ ...verified, receiptSha256: null });
    expect(await bridge.status()).toMatchObject(unavailable);
    await installStatus({ ...idle, reasonCode: "x".repeat(5000) });
    expect(await bridge.status()).toMatchObject(unavailable);
    await installStatus(idle);
    await fs.chmod(inbox, 0o777);
    expect(await bridge.status()).toMatchObject(unavailable);
    await expect(bridge.submit("probe", probe)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(await fs.readdir(inbox)).toEqual([]);
  });
  it("publishes one typed probe inode only; unrelated updater and two simultaneous callers do not replace it", async () => {
    for (const name of ["current.json", "archiving.json"]) {
      const busy = join(statusDir, name);
      await fs.writeFile(busy, "occupied");
      await expect(bridge.submit("probe", probe)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(await bridge.status()).toMatchObject({
        state: "queued",
        reasonCode: "HOST_BUSY",
      });
      await fs.unlink(busy);
    }
    await fs.writeFile(target, "ordinary update");
    expect(await bridge.status()).toMatchObject({
      state: "queued",
      reasonCode: "HOST_BUSY",
      requestId: null,
    });
    await expect(bridge.submit("probe", probe)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(await fs.readFile(target, "utf8")).toBe("ordinary update");
    await fs.unlink(target);
    const calls = await Promise.allSettled([
      bridge.submit("probe", append),
      new NasEnrollmentBridge({ inbox, statusDir }, owners).submit(
        "probe",
        append,
      ),
    ]);
    expect(calls.filter((c) => c.status === "fulfilled")).toHaveLength(1);
    expect(calls.find((c) => c.status === "rejected")).toMatchObject({
      reason: expect.any(ConflictException),
    });
    const body = JSON.parse(await fs.readFile(target, "utf8"));
    const info = await fs.stat(target);
    expect(body).toEqual({
      format: "homecloud-nas-enrollment-v1",
      action: "probe",
      requestId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      ...append,
    });
    expect(await fs.readdir(inbox)).toEqual(["request.json"]);
    expect(info.mode & 0o7777).toBe(0o600);
    expect(info.nlink).toBe(1);
    expect(calls.find((c) => c.status === "fulfilled")).toMatchObject({
      value: {
        state: "queued",
        requestId: body.requestId,
        receiptSha256: null,
      },
    });
  });
  it("rejects unknown fields, noncanonical data and missing append attestation; accepts only operator-authorized endpoints", async () => {
    for (const input of [
      { ...probe, port: 2049 },
      { ...probe, sourceKey: 7 },
      { ...probe, sourceKey: "ABC" },
      { ...probe, mode: "read-write" },
      { ...probe, server: "10.01.2.3" },
      { ...probe, server: "localhost" },
      { ...probe, server: "8.8.8.8" },
      { ...probe, markerSha256: "0".repeat(64) },
      { ...probe, exportPath: "/x/../y" },
      { ...probe, exportPath: "/x//y" },
      { ...probe, uploadDirectory: "extra" },
      { ...append, exportIsolation: false },
      { ...append, uploadDirectory: ".homecloud-nfs-source" },
      { ...append, uploadDirectory: "x/y" },
      { ...append, uploadDirectory: "中".repeat(86) },
      { ...append, uploadDirectory: String.fromCharCode(0xd800) },
    ]) {
      await expect(bridge.submit("probe", input)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
    await expect(
      bridge.submit("probe", { ...probe, server: "10.0.0.7" }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await installStatus({ ...verified, state: "probing", receiptSha256: null });
    await expect(bridge.submit("probe", probe)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(await fs.readdir(inbox)).toEqual([]);
  });
  it.each(["activate", "cancel"] as const)(
    "publishes %s only for the exact currently verified request + receipt",
    async (action) => {
      await expect(bridge.submit(action, receipt)).rejects.toBeInstanceOf(
        ConflictException,
      );
      await installStatus(verified);
      for (const value of [
        { ...receipt, receiptSha256: "e".repeat(64) },
        { ...receipt, requestId: "603cc798-84e6-40d0-9263-f7c5aa3c7921" },
      ])
        await expect(bridge.submit(action, value)).rejects.toBeInstanceOf(
          ConflictException,
        );
      await expect(
        bridge.submit(action, { ...receipt, server: probe.server }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        bridge.submit(action, { ...receipt, receiptSha256: "0".repeat(64) }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(await fs.readdir(inbox)).toEqual([]);
      expect(await bridge.submit(action, receipt)).toMatchObject({
        state: "queued",
        requestId,
        receiptSha256: null,
      });
      expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
        format: "homecloud-nas-enrollment-v1",
        action,
        ...receipt,
      });
      await expect(bridge.submit(action, receipt)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(await bridge.status()).toMatchObject({
        state: "queued",
        receiptSha256: null,
      });
    },
  );
});
describe("NAS enrollment: live operator authorization", () => {
  const actor = {
    userId: 1,
    email: "operator@example.invalid",
    sessionVersion: "1",
    authFamilyId: requestId,
  };
  it("checks designated ID, active administrator, current session version and active family before even reading policy", async () => {
    const manager = { findOne: jest.fn(), existsBy: jest.fn() };
    const dataSource = {
      transaction: jest.fn(
        async (_level: string, fn: (m: unknown) => unknown) => fn(manager),
      ),
    } as unknown as DataSource;
    const bridge = {
      status: jest.fn().mockResolvedValue(idle),
      submit: jest.fn().mockResolvedValue(idle),
    } as unknown as NasEnrollmentBridge;
    const service = new NasEnrollmentService(
      dataSource,
      new ConfigService({ UPDATE_ADMIN_USER_ID: "1" }),
      bridge,
    );
    await expect(
      service.status({ ...actor, userId: 2 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(manager.findOne).not.toHaveBeenCalled();
    const admin = {
      id: 1,
      isActive: true,
      role: UserRole.ADMIN,
      sessionVersion: "1",
    };
    for (const [user, error] of [
      [{ ...admin, role: UserRole.USER }, ForbiddenException],
      [{ ...admin, isActive: false }, UnauthorizedException],
      [{ ...admin, sessionVersion: "2" }, UnauthorizedException],
    ] as const) {
      manager.findOne.mockResolvedValue(user);
      await expect(
        service.submit(actor, "probe", probe),
      ).rejects.toBeInstanceOf(error);
    }
    manager.findOne.mockResolvedValue(admin);
    manager.existsBy.mockResolvedValue(false);
    await expect(service.status(actor)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      service.submit({ ...actor, authFamilyId: undefined }, "probe", probe),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(bridge.status).not.toHaveBeenCalled();
    expect(bridge.submit).not.toHaveBeenCalled();
    manager.existsBy.mockResolvedValue(true);
    await expect(service.status(actor)).resolves.toEqual(idle);
    await service.submit(actor, "activate", receipt);
    expect(manager.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ lock: { mode: "pessimistic_read" } }),
    );
    expect(bridge.submit).toHaveBeenCalledWith("activate", receipt);
  });
});
