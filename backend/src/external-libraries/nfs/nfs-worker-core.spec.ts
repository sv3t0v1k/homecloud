import { createHash } from "node:crypto";
import { deriveNfsNodeIdentity, parseNfsReadOnlyProfile } from "./nfs-profile";
import {
  executeNfsWorkerRequest,
  type NfsWorkerIo,
  type NfsDescriptorSnapshot,
} from "./nfs-worker-core";

const digest = (bytes: string) =>
  createHash("sha256").update(bytes).digest("hex");
const profile = {
  version: 2,
  kind: "nfs4-readonly",
  key: "one",
  server: "10.77.0.1",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: digest("root-fh"),
  markerSha256: digest("source-marker"),
};
const mount =
  "42 19 0:54 / /external-libraries/one/export ro,nosuid,nodev,noexec - nfs4 10.77.0.1:/ ro,vers=4.2,hard,proto=tcp,sec=sys,lookupcache=none,addr=10.77.0.1";
function fixture() {
  const dir = (fh: string): NfsDescriptorSnapshot => ({
    type: "directory",
    handleSha256: digest(fh),
    size: "4096",
    mtime: "1:0",
    ctime: "2:0",
    mode: 16877,
    nlink: 2,
    mountId: "42",
    devMajor: "0",
    devMinor: "54",
  });
  const file = (fh: string, size: number): NfsDescriptorSnapshot => ({
    ...dir(fh),
    type: "file",
    size: String(size),
    mode: 33188,
    nlink: 1,
  });
  const records: Record<number, NfsDescriptorSnapshot> = {
    100: dir("root-fh"),
    101: file("marker-fh", 13),
    102: dir("folder-fh"),
    103: file("file-fh", 8),
  };
  const bodies: Record<number, Buffer> = {
    101: Buffer.from("source-marker"),
    103: Buffer.from("abcdefgh"),
  };
  const opened: string[] = [];
  const reads: number[] = [];
  const closes: number[] = [];
  let mountInfo = mount;
  const io: NfsWorkerIo = {
    readMountInfo: () => mountInfo,
    openRoot: () => 100,
    openEntry: (parent, key, directory) => {
      opened.push(`${parent}:${key}:${directory}`);
      if (parent === 100 && key === ".homecloud-nfs-source" && !directory)
        return 101;
      if (parent === 100 && key === "folder" && directory) return 102;
      if (parent === 102 && key === "file" && !directory) return 103;
      throw new Error("unexpected path");
    },
    snapshot: (fd) => ({ ...records[fd] }),
    read: (fd, offset, length) => {
      reads.push(fd);
      return bodies[fd].subarray(offset, offset + length);
    },
    close: (fd) => {
      closes.push(fd);
    },
  };
  return {
    io,
    records,
    bodies,
    opened,
    reads,
    closes,
    setMountInfo: (value: string) => {
      mountInfo = value;
    },
  };
}
const base = { profile, runtimeMountId: "42" };
const inspect = {
  ...base,
  op: "inspect",
  parts: ["folder", "file"],
  kind: "file",
};

describe("NFS worker source and bounded read authority (no DB/API)", () => {
  it("probes root FH, marker and mount envelope without opening an ordinary file", () => {
    const f = fixture();
    const result = executeNfsWorkerRequest({ ...base, op: "probe" }, f.io);
    expect(result).toMatchObject({
      op: "probe",
      sourceIdentity: expect.stringMatching(/^nfs-v1:/),
      mountId: "42",
    });
    expect(
      f.opened.every((path) => path.includes(".homecloud-nfs-source")),
    ).toBe(true);
    expect(f.closes).toContain(100);
  });
  it("rejects unknown root FH or missing mount before marker/file read; denies mismatching marker", () => {
    const f = fixture();
    f.records[100] = {
      ...f.records[100],
      handleSha256: digest("other-source"),
    };
    expect(() => executeNfsWorkerRequest(inspect, f.io)).toThrow(
      /NFS source unavailable/i,
    );
    expect(f.reads).toEqual([]);
    const g = fixture();
    g.setMountInfo(mount.replace("42 19", "43 19"));
    expect(() => executeNfsWorkerRequest(inspect, g.io)).toThrow(
      /NFS source unavailable/i,
    );
    expect(g.opened).toEqual([]);
    const h = fixture();
    h.bodies[101] = Buffer.from("wrong-marker!");
    expect(() => executeNfsWorkerRequest(inspect, h.io)).toThrow(
      /NFS source unavailable/i,
    );
    expect(h.reads.every((fd) => fd === 101)).toBe(true);
  });
  it("returns an opaque inspected file identity and ordered ancestor identity without reading file bytes", () => {
    const f = fixture();
    const info = executeNfsWorkerRequest(inspect, f.io);
    expect(info).toMatchObject({
      op: "inspect",
      kind: "file",
      size: "8",
      identity: expect.stringMatching(/^nfs-node-v1:/),
      ancestors: [
        expect.stringMatching(/^nfs-node-v1:/),
        expect.stringMatching(/^nfs-node-v1:/),
      ],
    });
    expect(f.reads).not.toContain(103);
  });
  it("reads one bounded exact range only after matching file and all ancestor identities", () => {
    const f = fixture();
    const indexed = executeNfsWorkerRequest(inspect, f.io);
    if (indexed.op !== "inspect") throw new Error("bad fixture");
    const request = {
      ...base,
      op: "read",
      parts: ["folder", "file"],
      expectedIdentity: indexed.identity,
      expectedAncestors: indexed.ancestors,
      offset: 2,
      length: 4,
    };
    const good = executeNfsWorkerRequest(request, f.io);
    expect(good).toMatchObject({
      op: "read",
      identity: indexed.identity,
      bytes: Buffer.from("cdef").toString("base64"),
    });
    f.records[103] = {
      ...f.records[103],
      handleSha256: digest("replacement-fh"),
    };
    f.reads.length = 0;
    expect(() => executeNfsWorkerRequest(request, f.io)).toThrow(
      /NFS source unavailable/i,
    );
    expect(f.reads).not.toContain(103);
    f.records[103] = { ...f.records[103], handleSha256: digest("file-fh") };
    f.records[102] = {
      ...f.records[102],
      handleSha256: digest("replacement-parent"),
    };
    expect(() => executeNfsWorkerRequest(request, f.io)).toThrow(
      /NFS source unavailable/i,
    );
    expect(f.reads).not.toContain(103);
  });
  it("throws away content when fresh descriptor, path mapping or mount changes during read", () => {
    const f = fixture();
    const indexed = executeNfsWorkerRequest(inspect, f.io);
    if (indexed.op !== "inspect") throw new Error("bad fixture");
    const request = {
      ...base,
      op: "read",
      parts: ["folder", "file"],
      expectedIdentity: indexed.identity,
      expectedAncestors: indexed.ancestors,
      offset: 0,
      length: 8,
    };
    const read = f.io.read;
    f.io.read = (fd, offset, length) => {
      const bytes = read(fd, offset, length);
      if (fd === 103) f.records[103] = { ...f.records[103], ctime: "10:0" };
      return bytes;
    };
    expect(() => executeNfsWorkerRequest(request, f.io)).toThrow(
      /NFS source unavailable/i,
    );
    expect(f.reads).toContain(103);
    const h = fixture();
    const read2 = h.io.read;
    h.io.read = (fd, offset, length) => {
      const bytes = read2(fd, offset, length);
      if (fd === 103) h.setMountInfo(mount.replace("42 19", "43 19"));
      return bytes;
    };
    expect(() => executeNfsWorkerRequest(request, h.io)).toThrow(
      /NFS source unavailable/i,
    );
  });
  it("discards read when an ancestor overmount hides the root despite live old descriptor and mountinfo row", () => {
    const f = fixture();
    const parent =
      "19 1 8:1 / /external-libraries/one ro,nosuid,nodev,noexec - ext4 /dev/fixture ro\n";
    f.setMountInfo(parent + mount);
    const indexed = executeNfsWorkerRequest(inspect, f.io);
    if (indexed.op !== "inspect") throw new Error("bad fixture");
    let shadow = false;
    f.records[200] = {
      ...f.records[100],
      mountId: "99",
      devMajor: "8",
      devMinor: "2",
      handleSha256: digest("shadow-root"),
    };
    f.io.openRoot = () => (shadow ? 200 : 100);
    const read = f.io.read;
    f.io.read = (fd, offset, length) => {
      const bytes = read(fd, offset, length);
      if (fd === 103) {
        shadow = true;
        f.setMountInfo(
          parent +
            mount +
            "\n99 19 8:2 / /external-libraries/one ro,nosuid,nodev,noexec - ext4 /dev/fixture2 ro",
        );
      }
      return bytes;
    };
    expect(() =>
      executeNfsWorkerRequest(
        {
          ...base,
          op: "read",
          parts: ["folder", "file"],
          expectedIdentity: indexed.identity,
          expectedAncestors: indexed.ancestors,
          offset: 0,
          length: 8,
        },
        f.io,
      ),
    ).toThrow(/NFS source unavailable/i);
  });
  it("discards read when the final marker path was replaced after its pinned fd opened", () => {
    const f = fixture();
    const indexed = executeNfsWorkerRequest(inspect, f.io);
    if (indexed.op !== "inspect") throw new Error("bad fixture");
    f.records[104] = {
      ...f.records[101],
      handleSha256: digest("replacement-marker"),
    };
    f.bodies[104] = Buffer.from("wrong-marker!");
    let afterRead = false,
      swapped = false;
    const open = f.io.openEntry,
      read = f.io.read;
    f.io.read = (fd, offset, length) => {
      const bytes = read(fd, offset, length);
      if (fd === 103) afterRead = true;
      return bytes;
    };
    f.io.openEntry = (parent, key, directory) => {
      if (afterRead && parent === 100 && key === ".homecloud-nfs-source") {
        if (!swapped) {
          swapped = true;
          return 101;
        }
        return 104;
      }
      return open(parent, key, directory);
    };
    expect(() =>
      executeNfsWorkerRequest(
        {
          ...base,
          op: "read",
          parts: ["folder", "file"],
          expectedIdentity: indexed.identity,
          expectedAncestors: indexed.ancestors,
          offset: 0,
          length: 8,
        },
        f.io,
      ),
    ).toThrow(/NFS source unavailable/i);
  });
  it("never admits an alias of the verified marker FH as a regular file even with one link", () => {
    const f = fixture();
    f.records[105] = { ...f.records[101], nlink: 1 };
    f.bodies[105] = Buffer.from("source-marker");
    const open = f.io.openEntry;
    f.io.openEntry = (parent, key, directory) =>
      parent === 100 && key === "alias" && !directory
        ? 105
        : open(parent, key, directory);
    const source = parseNfsReadOnlyProfile(profile);
    const id = deriveNfsNodeIdentity(source.identity, f.records[105]);
    const ancestor = deriveNfsNodeIdentity(source.identity, f.records[100]);
    expect(() =>
      executeNfsWorkerRequest(
        { ...base, op: "inspect", parts: ["alias"], kind: "file" },
        f.io,
      ),
    ).toThrow(/NFS source unavailable/i);
    expect(() =>
      executeNfsWorkerRequest(
        {
          ...base,
          op: "read",
          parts: ["alias"],
          expectedIdentity: id,
          expectedAncestors: [ancestor],
          offset: 0,
          length: 13,
        },
        f.io,
      ),
    ).toThrow(/NFS source unavailable/i);
    expect(f.reads).not.toContain(105);
  });
  it("rejects malformed, excessive or reserved-key requests before I/O", () => {
    const f = fixture();
    for (const request of [
      { ...base, op: "probe", token: "secret" },
      { ...inspect, parts: [".homecloud-nfs-source"] },
      {
        ...base,
        op: "read",
        parts: ["folder", "file"],
        expectedIdentity: "nfs-node-v1:" + digest("x"),
        expectedAncestors: [],
        offset: 0,
        length: 1,
      },
      {
        ...base,
        op: "read",
        parts: ["folder", "file"],
        expectedIdentity: "nfs-node-v1:" + digest("x"),
        expectedAncestors: [
          `nfs-node-v1:${digest("root")}`,
          `nfs-node-v1:${digest("folder")}`,
        ],
        offset: 0,
        length: 1024 * 1024,
      },
    ]) {
      expect(() => executeNfsWorkerRequest(request, f.io)).toThrow(
        /NFS source unavailable/i,
      );
    }
    expect(f.opened).toEqual([]);
    expect(f.reads).toEqual([]);
  });
});
