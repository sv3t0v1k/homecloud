import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GuestLinkRegistry } from "./library-guest-registry";

describe("durable external guest link registry", () => {
  let directory: string;
  const tokenHash = "ab".repeat(32);
  const requestId = "11111111-1111-4111-8111-111111111111";

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "hc-guest-ledger-"));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("keeps issued addresses across restarts but never reopens a revoked address", async () => {
    const ledger = new GuestLinkRegistry(directory);
    expect(await ledger.isActive(tokenHash)).toBe(false);
    await ledger.issue(tokenHash);
    expect(await new GuestLinkRegistry(directory).isActive(tokenHash)).toBe(
      true,
    );
    await ledger.revoke(tokenHash);
    expect(await new GuestLinkRegistry(directory).isActive(tokenHash)).toBe(
      false,
    );
    await expect(ledger.issue(tokenHash)).rejects.toThrow();
  });

  it("only lets one process reserve an operation even after restart", async () => {
    const ledger = new GuestLinkRegistry(directory);
    await ledger.issue(tokenHash);
    const outcomes = await Promise.allSettled([
      ledger.reserve(tokenHash, requestId),
      new GuestLinkRegistry(directory).reserve(tokenHash, requestId),
    ]);
    expect(
      outcomes.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    await expect(ledger.reserve(tokenHash, requestId)).rejects.toThrow();
  });

  it("does not grant access when the configured location is absent or not private", async () => {
    const missing = new GuestLinkRegistry(join(directory, "absent"));
    await expect(missing.issue(tokenHash)).rejects.toThrow();
    expect(await missing.isActive(tokenHash)).toBe(false);
    await mkdir(join(directory, "unsafe"), { mode: 0o755 });
    const unsafe = new GuestLinkRegistry(join(directory, "unsafe"));
    expect(await unsafe.isActive(tokenHash)).toBe(false);
    await symlink(directory, join(directory, "alias"));
    await expect(
      new GuestLinkRegistry(join(directory, "alias")).issue(tokenHash),
    ).rejects.toThrow();
  });
});
