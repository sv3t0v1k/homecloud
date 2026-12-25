import { NfsLibraryRegistry } from "./nfs-library-adapter";
import { NFS_APPEND_STAGING } from "../nfs-append/nfs-append-profile";
import { executeNfsWorkerRequest } from "./nfs-worker-core";

import {
  appendFixture,
  rawAppend,
  appendFixtureSource as source,
  appendFixtureMount as mount,
  appendFixtureSha as sha,
} from "./nfs-append-reader.fixture";
const base = { profile: rawAppend, runtimeMountId: "43" };
describe("NFS append v3 worker reader", () => {
  it("uses only RO projection, binds exact typed identity and excludes staging/marker aliases", async () => {
    const f = appendFixture(),
      client = f.client();
    const root = await client.list([], client.rootIdentity, [], 0, null);
    expect(root.entries.map((e) => e.name)).toEqual(["inbox"]);
    const inbox = root.entries[0].identity;
    expect(inbox).toBe(
      "nfs-append-node-v1:" +
        sha("inbox") +
        ":" +
        sha(
          JSON.stringify([
            "nfs-append-node-v1",
            source.identity,
            "directory",
            sha("inbox"),
          ]),
        ),
    );
    const page = await client.list(
      ["inbox"],
      inbox,
      [client.rootIdentity],
      0,
      null,
    );
    expect(page.entries.map((e) => e.name)).toEqual([
      "report.txt",
      "pending.txt",
    ]);
    const file = page.entries[0];
    await expect(
      client.read(
        ["inbox", file.name],
        file.identity,
        [client.rootIdentity, inbox],
        0,
        5,
      ),
    ).resolves.toEqual(Buffer.from("hello"));
    expect(f.opened).not.toContain("secret");
  });
  it("refuses direct staging, ancestor alias, marker alias, linked file and swapped protected authority before reading bytes", () => {
    for (const parts of [
      [NFS_APPEND_STAGING, "secret"],
      ["alias", "secret"],
      ["markerAlias"],
      ["inbox", "linked.txt"],
    ]) {
      const f = appendFixture();
      expect(() =>
        executeNfsWorkerRequest(
          { ...base, op: "inspect", parts, kind: "file" },
          f.io,
        ),
      ).toThrow();
      expect(f.readCalls.every((fd) => fd === 2)).toBe(true);
    }
    const f = appendFixture();
    f.nodes[3] = { ...f.nodes[3], handleSha256: sha("changed") };
    expect(() =>
      executeNfsWorkerRequest({ ...base, op: "probe" }, f.io),
    ).toThrow();
  });
  it("refuses private-stage/target ownership or mode drift on the same FH", () => {
    for (const [fd, change] of [
      [3, { mode: 0o40755 }],
      [3, { uid: 1002 }],
      [3, { gid: 65532 }],
      [4, { mode: 0o40775 }],
      [4, { mode: 0o40757 }],
      [4, { uid: 1002 }],
      [4, { gid: 65532 }],
    ] as const) {
      const f = appendFixture();
      f.nodes[fd] = { ...f.nodes[fd], ...change };
      expect(() =>
        executeNfsWorkerRequest({ ...base, op: "probe" }, f.io),
      ).toThrow();
    }
  });
  it("requires v3 ownership evidence even if the native metadata mask cannot provide it", () => {
    const f = appendFixture(),
      snapshot = f.io.snapshot;
    f.io.snapshot = (fd) =>
      fd === 3
        ? { ...snapshot(fd), uid: undefined, gid: undefined }
        : snapshot(fd);
    expect(() =>
      executeNfsWorkerRequest({ ...base, op: "probe" }, f.io),
    ).toThrow();
  });
  it("rechecks protected names and permissions after marker content read, before any user read", () => {
    const f = appendFixture(),
      read = f.io.read;
    f.io.read = (fd, offset, length) => {
      const result = read(fd, offset, length);
      if (fd === 2) f.nodes[3] = { ...f.nodes[3], mode: 0o40755 };
      return result;
    };
    expect(() =>
      executeNfsWorkerRequest(
        {
          ...base,
          op: "inspect",
          parts: ["inbox", "report.txt"],
          kind: "file",
        },
        f.io,
      ),
    ).toThrow();
    expect(f.readCalls.every((fd) => fd === 2)).toBe(true);
    expect(f.opened).not.toContain("report.txt");
  });
  it("refuses wrong v2 or RW projection and v2 identity on v3", async () => {
    const f = appendFixture();
    f.setMount(mount.replace("ro,nosuid", "rw,nosuid"));
    expect(() =>
      executeNfsWorkerRequest({ ...base, op: "probe" }, f.io),
    ).toThrow();
    const client = appendFixture().client();
    await expect(
      client.list([], "nfs-node-v1:" + sha("fake"), [], 0, null),
    ).rejects.toThrow();
  });
});

describe("append reader registry separation", () => {
  it("only accepts v3 in its own env and pins its signed RO mount", () => {
    const reg = new NfsLibraryRegistry(
      undefined,
      new Set(),
      () => mount,
      JSON.stringify([rawAppend]),
    );
    expect(reg.client(source.identity).sourceIdentity).toBe(source.identity);
    const offline = new NfsLibraryRegistry(
      undefined,
      new Set(),
      () => " ",
      JSON.stringify([rawAppend]),
    );
    expect(() => offline.client(source.identity)).toThrow();
    expect(
      () =>
        new NfsLibraryRegistry(
          JSON.stringify([rawAppend]),
          new Set(),
          () => mount,
        ),
    ).toThrow();
    expect(
      () =>
        new NfsLibraryRegistry(
          undefined,
          new Set([rawAppend.key]),
          () => mount,
          JSON.stringify([rawAppend]),
        ),
    ).toThrow();
    const ro = {
      version: 2,
      kind: "nfs4-readonly",
      key: "alias",
      server: rawAppend.server,
      exportPath: "/other",
      filesystemRoot: "/",
      minor: 2,
      security: "sys",
      rootHandleSha256: sha("other"),
      markerSha256: sha("other"),
    };
    expect(
      () =>
        new NfsLibraryRegistry(
          JSON.stringify([ro]),
          new Set(),
          () => mount,
          JSON.stringify([rawAppend]),
        ),
    ).toThrow(/overlaps/);
  });
});
