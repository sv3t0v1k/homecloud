import { parseNfsAppendProfile } from "./nfs-append-profile";
import { visibleNfsAppendEntry } from "./nfs-append-read-policy";
const p = parseNfsAppendProfile({
  version: 3,
  kind: "nfs4-appendonly",
  key: "nas",
  server: "10.77.0.1",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: "1".repeat(64),
  markerHandleSha256: "2".repeat(64),
  markerSha256: "3".repeat(64),
  stagingHandleSha256: "4".repeat(64),
  uploadDirectory: "inbox",
  uploadHandleSha256: "5".repeat(64),
});
const entry = {
  parts: ["inbox", "report.txt"],
  ancestorHandles: [p.rootHandleSha256, p.uploadHandleSha256],
  handleSha256: "6".repeat(64),
  type: "file",
  nlink: 1,
};
const pending = { sourceIdentity: p.identity, complete: true, handles: [] };
describe("v3 projection ONLY (unregistered)", () => {
  it("allows unrelated regular committed entries and directories", () => {
    expect(visibleNfsAppendEntry(p, entry, pending)).toBe(true);
    expect(
      visibleNfsAppendEntry(
        p,
        {
          parts: ["inbox"],
          ancestorHandles: [p.rootHandleSha256],
          handleSha256: p.uploadHandleSha256,
          type: "directory",
          nlink: 2,
        },
        pending,
      ),
    ).toBe(true);
  });
  it.each([
    { parts: [".homecloud-nfs-staging", "partial"] },
    { parts: ["inbox", ".homecloud-nfs-staging"] },
    { parts: [".homecloud-nfs-source"], ancestorHandles: [p.rootHandleSha256] },
    { ancestorHandles: [p.rootHandleSha256, p.stagingHandleSha256] },
    { handleSha256: p.stagingHandleSha256, type: "directory", nlink: 2 },
    { handleSha256: p.markerHandleSha256 },
    { nlink: 2 },
    { nlink: 0 },
    { type: "symlink" },
    { ancestorHandles: [p.rootHandleSha256] },
    { parts: ["../", "report.txt"] },
    { ancestorHandles: ["8".repeat(64), p.uploadHandleSha256] },
  ])("rejects protected/invalid node %j", (change) => {
    expect(visibleNfsAppendEntry(p, { ...entry, ...change }, pending)).toBe(
      false,
    );
  });
  it("hides exact pending FH even through aliases and nlink1 after cleanup, but never hides unrelated existing conflict", () => {
    const active = { ...pending, handles: [entry.handleSha256] };
    expect(visibleNfsAppendEntry(p, entry, active)).toBe(false);
    expect(
      visibleNfsAppendEntry(
        p,
        { ...entry, parts: ["inbox", "alias.txt"] },
        active,
      ),
    ).toBe(false);
    expect(
      visibleNfsAppendEntry(
        p,
        { ...entry, handleSha256: "7".repeat(64) },
        active,
      ),
    ).toBe(true);
    expect(visibleNfsAppendEntry(p, entry, pending)).toBe(true);
  });
  it.each([
    { complete: false },
    { sourceIdentity: "different" },
    { handles: ["invalid"] },
    { handles: ["6".repeat(64), "6".repeat(64)] },
  ])("rejects incomplete or wrong-source publication evidence %j", (change) => {
    expect(visibleNfsAppendEntry(p, entry, { ...pending, ...change })).toBe(
      false,
    );
  });
});
