import {
  LibrarySource,
  type ExternalLibraryMount,
  type ExternalReadPort,
} from "./library-source";

const root = "/external/photos";
const identity = { dev: 23n, ino: 42n, birthtimeNs: 123n };
const binding: ExternalLibraryMount = {
  root,
  expectedMount: {
    source: "/dev/sdb1",
    filesystemRoot: "/",
    filesystemType: "ext4",
  },
  rootIdentity: identity,
};

function fixture() {
  let mounts = "41 22 8:17 / /external/photos ro,nodev - ext4 /dev/sdb1 rw\n";
  let pinnedMount = "41";
  let actualIdentity = identity;
  const closed: number[] = [];
  let checkedReads = 0;
  let changedAfterRead: string | undefined;
  const port: ExternalReadPort = {
    readMountInfo: () => mounts,
    openRoot: () => 10,
    mountId: () => pinnedMount,
    identity: () => actualIdentity,
    openEntry: () => {
      checkedReads += 1;
      if (changedAfterRead) mounts = changedAfterRead;
      return 11;
    },
    close: (fd) => {
      closed.push(fd);
    },
  };
  return {
    source: new LibrarySource(binding, port),
    closed,
    reads: () => checkedReads,
    setMounts: (value: string) => {
      mounts = value;
    },
    setPinned: (value: string) => {
      pinnedMount = value;
    },
    setIdentity: (value: typeof identity) => {
      actualIdentity = value;
    },
    changeAfterRead: (value: string) => {
      changedAfterRead = value;
    },
  };
}

describe("approved external library mount", () => {
  it("only returns a file descriptor after verifying the approved read-only mount", () => {
    const f = fixture();
    const lease = f.source.open(["Cases", "contract.pdf"], "file");
    expect(lease.fd).toBe(11);
    expect(f.closed).toEqual([10]);
    lease.close();
    lease.close();
    expect(f.closed).toEqual([10, 11]);
  });

  it.each([
    "",
    "41 22 8:18 / /external/photos ro,nodev - ext4 /dev/sdc1 rw\n",
    "41 22 8:17 / /external/photos rw,nodev - ext4 /dev/sdb1 rw\n",
    "41 22 8:17 / /external/photos ro,nodev - ext4 /dev/sdb1 rw\n55 41 8:18 / /external/photos/foreign ro - ext4 /dev/sdc1 rw\n",
  ])("rejects a missing, different, writable or nested mount", (mounts) => {
    const f = fixture();
    f.setMounts(mounts);
    expect(() => f.source.open(["contract.pdf"], "file")).toThrow();
    expect(f.reads()).toBe(0);
  });

  it("rejects a mismatched pinned mount or a different enrolled directory", () => {
    const first = fixture();
    first.setPinned("72");
    expect(() => first.source.open(["x"], "file")).toThrow();
    expect(first.closed).toEqual([10]);

    const second = fixture();
    second.setIdentity({ ...identity, birthtimeNs: 321n });
    expect(() => second.source.open(["x"], "file")).toThrow();
    expect(second.closed).toEqual([10]);
  });

  it("closes both descriptors when the source becomes unavailable during open", () => {
    const f = fixture();
    f.changeAfterRead("70 22 8:18 / /external/photos ro - ext4 /dev/sdc1 rw\n");
    expect(() => f.source.open(["x"], "file")).toThrow();
    expect(f.closed).toEqual([11, 10]);
  });
});
