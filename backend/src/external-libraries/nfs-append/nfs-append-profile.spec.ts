import { parseNfsReadOnlyProfile } from "../nfs/nfs-profile";
import {
  parseNfsAppendProfile,
  verifyNfsAppendWriterMount,
  verifyNfsAppendReaderMount,
} from "./nfs-append-profile";

const testProfile = {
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
  uploadDirectory: "Входящие",
  uploadHandleSha256: "5".repeat(64),
};
const root = "/external-libraries-rw/nas/export";
const mount = `42 19 0:54 / ${root} rw,nosuid,nodev,noexec - nfs4 10.77.0.1:/ rw,hard,vers=4.2,proto=tcp,sec=sys,addr=10.77.0.1,lookupcache=none\n`;

describe("isolated NFS append profile", () => {
  it("binds immutable root/marker/staging/upload authority without registering v3 as RO", () => {
    const p = parseNfsAppendProfile(testProfile);
    expect(p.root).toBe(root);
    expect(p.identity).toMatch(/^nfs-append-v1:[0-9a-f]{64}$/);
    expect(Object.isFrozen(p)).toBe(true);
    expect(
      parseNfsAppendProfile({
        ...testProfile,
        uploadHandleSha256: "6".repeat(64),
      }).identity,
    ).not.toBe(p.identity);
    expect(
      parseNfsAppendProfile({
        ...testProfile,
        markerHandleSha256: "6".repeat(64),
      }).identity,
    ).not.toBe(p.identity);
    expect(() => parseNfsReadOnlyProfile(testProfile)).toThrow();
    expect(() =>
      parseNfsAppendProfile({
        ...testProfile,
        version: 2,
        kind: "nfs4-readonly",
      }),
    ).toThrow();
  });
  it.each([
    { uploadDirectory: ".homecloud-nfs-staging" },
    { uploadDirectory: ".homecloud-nfs-source" },
    { uploadDirectory: "../other" },
    { uploadDirectory: "a/b" },
    { uploadDirectory: "\ud800" },
    { rootHandleSha256: "4".repeat(64) },
    { markerHandleSha256: "5".repeat(64) },
    { uploadHandleSha256: "4".repeat(64) },
    { extra: true },
    { server: "127.0.0.1" },
    { exportPath: "/x/.." },
    { filesystemRoot: "/../x" },
    { minor: 1 },
  ])("rejects ambiguous/unsafe profile %j", (change) => {
    expect(() =>
      parseNfsAppendProfile({ ...testProfile, ...change }),
    ).toThrow();
  });
  it("requires the exact qualified hard RW mount and runtime mount ID", () => {
    const p = parseNfsAppendProfile(testProfile);
    expect(verifyNfsAppendWriterMount(p, mount, "42")).toEqual({
      mountId: "42",
      devMajor: "0",
      devMinor: "54",
    });
    expect(() => verifyNfsAppendWriterMount(p, mount, "41")).toThrow();
  });
  it.each([
    mount.replace("rw,nosuid", "ro,nosuid"),
    mount.replace("rw,hard", "ro,hard"),
    mount.replace("hard,vers", "soft,vers"),
    mount.replace("hard,vers", "hard,nocto,vers"),
    mount.replace("lookupcache=none", "lookupcache=positive"),
    mount.replace("nfs4 10.77.0.1:/", "ext4 /dev/fixture"),
    mount.replace("addr=10.77.0.1", "addr=10.77.0.2"),
    mount + mount.replace("42 19", "43 19").replace(root, root + "/nested"),
    mount + mount,
    "",
  ])("fails closed on incorrect/absent/nested mount %j", (table) => {
    expect(() =>
      verifyNfsAppendWriterMount(
        parseNfsAppendProfile(testProfile),
        table,
        "42",
      ),
    ).toThrow();
  });
  it("verifies separate physical read-only mount while RW NFS superblock remains unchanged", () => {
    const p = parseNfsAppendProfile(testProfile);
    expect(p.readRoot).toBe("/external-libraries-append/nas/export");
    const reader = mount
      .replace(root, p.readRoot)
      .replace("rw,nosuid", "ro,nosuid")
      .replace("42 19", "43 19");
    expect(verifyNfsAppendReaderMount(p, reader, "43")).toEqual({
      mountId: "43",
      devMajor: "0",
      devMinor: "54",
    });
    expect(() =>
      verifyNfsAppendReaderMount(
        p,
        reader.replace("ro,nosuid", "rw,nosuid"),
        "43",
      ),
    ).toThrow();
    expect(() =>
      verifyNfsAppendReaderMount(p, reader.replace("rw,hard", "ro,hard"), "43"),
    ).toThrow();
    expect(() => verifyNfsAppendReaderMount(p, mount, "42")).toThrow();
    expect(() => verifyNfsAppendWriterMount(p, reader, "43")).toThrow();
  });
});
