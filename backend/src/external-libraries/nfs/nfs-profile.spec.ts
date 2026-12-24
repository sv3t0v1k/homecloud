import { createHash } from "node:crypto";
import {
  parseNfsReadOnlyProfile,
  verifyNfsMount,
  canonicalNfsParts,
  deriveNfsNodeIdentity,
} from "./nfs-profile";

const raw = {
  version: 2,
  kind: "nfs4-readonly",
  key: "library-one",
  server: "10.77.0.1",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: "a".repeat(64),
  markerSha256: "b".repeat(64),
};
const root = "/external-libraries/library-one/export";
const normal = `42 19 0:54 / ${root} ro,nosuid,nodev,noexec,relatime - nfs4 10.77.0.1:/ ro,vers=4.2,hard,proto=tcp,sec=sys,lookupcache=none,addr=10.77.0.1`;

describe("NFS RO profile v2 (not enrollment)", () => {
  it("derives authoritative path and stable source identity solely from approved fields", () => {
    const p = parseNfsReadOnlyProfile(raw);
    expect(p.root).toBe(root);
    expect(p.identity).toMatch(/^nfs-v1:[0-9a-f]{64}$/);
    expect(p).toEqual(parseNfsReadOnlyProfile({ ...raw }));
    expect(Object.isFrozen(p)).toBe(true);
    for (const change of [
      { server: "10.77.0.2" },
      { exportPath: "/files" },
      { filesystemRoot: "/files" },
      { rootHandleSha256: "c".repeat(64) },
      { markerSha256: "d".repeat(64) },
    ]) {
      expect(parseNfsReadOnlyProfile({ ...raw, ...change }).identity).not.toBe(
        p.identity,
      );
    }
  });
  it.each([
    { version: 1 },
    { minor: 1 },
    { kind: "nfs-rw" },
    { key: "../unsafe" },
    { server: "nfs.example.com" },
    { server: "010.77.0.1" },
    { server: "0.0.0.0" },
    { server: "224.1.1.1" },
    { exportPath: "/x/../y" },
    { exportPath: "/a//b" },
    { filesystemRoot: "/x/" },
    { rootHandleSha256: "A".repeat(64) },
    { markerSha256: "" },
    { security: "krb5" },
    { root: "/etc" },
    { mountId: "42" },
    { password: "no" },
  ])("rejects unsupported, ambiguous, or additional field %j", (change) => {
    expect(() => parseNfsReadOnlyProfile({ ...raw, ...change })).toThrow(
      /invalid NFS profile/i,
    );
  });
  it("pins the exact read-only mount envelope, device and runtime ID without deriving stable identity from them", () => {
    const p = parseNfsReadOnlyProfile(raw);
    expect(verifyNfsMount(p, normal, "42")).toEqual({
      mountId: "42",
      devMajor: "0",
      devMinor: "54",
    });
    expect(() =>
      verifyNfsMount(p, normal.replace("42 19", "43 19"), "42"),
    ).toThrow(/NFS mount unavailable/i);
    expect(
      verifyNfsMount(p, normal.replace("42 19", "43 19"), "43").mountId,
    ).toBe("43");
  });
  it.each([
    normal.replace(" nfs4 ", " ext4 "),
    normal.replace("10.77.0.1:/ ", "10.77.0.2:/ "),
    normal.replace(" / /external-", " /other /external-"),
    normal.replace("ro,nosuid", "rw,nosuid"),
    normal.replace(",nodev", ""),
    normal.replace(",noexec", ""),
    normal.replace(/,hard/, ",soft"),
    normal + ",softreval",
    normal + ",nocto",
    normal + ",addr=10.77.0.2",
    normal.replace("vers=4.2", "vers=4.1"),
    normal.replace("lookupcache=none", "lookupcache=all"),
    normal.replace("sec=sys", "sec=krb5"),
    `${normal}\n43 19 0:54 / ${root} ro,nosuid,nodev,noexec - nfs4 10.77.0.1:/ ro,vers=4.2,hard,proto=tcp,sec=sys,lookupcache=none,addr=10.77.0.1`,
    `${normal}\n44 42 0:11 / ${root}/child rw,relatime - tmpfs tmpfs rw`,
  ])(
    "rejects missing/mismatched/stacked/nested mount or unsafe options",
    (mountInfo) => {
      expect(() =>
        verifyNfsMount(parseNfsReadOnlyProfile(raw), mountInfo, "42"),
      ).toThrow(/NFS mount unavailable/i);
    },
  );
  it("accepts canonical entry parts without permitting reserved marker aliases", () => {
    expect(canonicalNfsParts(["Документы", "отчёт.pdf"])).toEqual([
      "Документы",
      "отчёт.pdf",
    ]);
    for (const bad of [
      [],
      [""],
      ["."],
      [".."],
      ["a/b"],
      ["a\\b"],
      ["\u0000"],
      [".homecloud-nfs-source"],
      ["folder", "..", ".homecloud-nfs-source"],
      ["\ud800"],
    ]) {
      expect(() => canonicalNfsParts(bad)).toThrow(/invalid NFS key/i);
    }
  });
  it("builds a persistent marker/fh scoped identity, directories survive metadata changes but files do not", () => {
    const source = parseNfsReadOnlyProfile(raw).identity;
    const base = {
      type: "directory" as const,
      handleSha256: createHash("sha256").update("opaque-fh").digest("hex"),
      size: "4096",
      mtime: "10:10",
      ctime: "11:20",
      mode: 16877,
      nlink: 2,
    };
    const dir = deriveNfsNodeIdentity(source, base);
    expect(dir).toMatch(/^nfs-node-v1:[0-9a-f]{64}$/);
    expect(
      deriveNfsNodeIdentity(source, {
        ...base,
        mtime: "13:10",
        nlink: 3,
        size: "8192",
      }),
    ).toBe(dir);
    const file = { ...base, type: "file" as const, mode: 33188, nlink: 1 };
    expect(deriveNfsNodeIdentity(source, { ...file, ctime: "13:10" })).not.toBe(
      deriveNfsNodeIdentity(source, file),
    );
    expect(
      deriveNfsNodeIdentity(source, { ...file, handleSha256: "e".repeat(64) }),
    ).not.toBe(deriveNfsNodeIdentity(source, file));
    expect(() => deriveNfsNodeIdentity(source, { ...file, nlink: 2 })).toThrow(
      /invalid NFS identity/i,
    );
  });
});
