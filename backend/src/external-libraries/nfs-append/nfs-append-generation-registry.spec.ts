import {
  verifyAppendMaintenanceMount,
  parseAppendGenerationReceipt,
} from "./nfs-append-generation-registry";
const root = "/run/homecloud/maintenance";
const base = `42 19 8:1 /etc/homecloud/maintenance ${root} ro,nosuid,nodev - ext4 /dev/fixture rw\n`;
const receipt = {
  format: "homecloud-nfs-append-generation-v1",
  generationId: "ae81c4a0-898f-481f-8b78-65a455db9b74",
  sourceIdentity: "nfs-append-v1:" + "1".repeat(64),
  containerId: "2".repeat(64),
  bootId: "3346f9af-03b3-4f6b-bbb6-219ecbdf331c",
  authoritySha256: "3".repeat(64),
  phase: "active",
  startedAt: "2026-12-24T23:19:00.123456789Z",
  cgroup: "/system.slice/docker-" + "2".repeat(64) + ".scope",
};
it("only the exact local read-only maintenance mount is accepted, not NFS or overlays", () => {
  expect(verifyAppendMaintenanceMount(base)).toBe("42");
  for (const row of [
    base.replace(" ro,", " rw,"),
    base.replace(" - ext4", " - nfs4"),
    base + base,
    base +
      `99 42 8:1 / ${root}/nfs-append-generations rw - ext4 /dev/fixture rw\n`,
  ])
    expect(() => verifyAppendMaintenanceMount(row)).toThrow();
});
it("generation receipt has exact typed source, Docker identity, boot and cgroup; reject forged extras or path", () => {
  expect(parseAppendGenerationReceipt(receipt)).toEqual(receipt);
  expect(
    parseAppendGenerationReceipt({ ...receipt, phase: "retired" }),
  ).toMatchObject({ phase: "retired" });
  for (const changed of [
    { generationId: "../x" },
    { sourceIdentity: "nfs-v1:" + "1".repeat(64) },
    { containerId: "bad" },
    { phase: "unknown" },
    { cgroup: "/" },
    { bootId: "x" },
    { extra: true },
    { startedAt: "never" },
  ])
    expect(() =>
      parseAppendGenerationReceipt({ ...receipt, ...changed }),
    ).toThrow();
});
