import { createHash } from "node:crypto";
import {
  parseNfsAppendProfile,
  NFS_APPEND_STAGING,
} from "../nfs-append/nfs-append-profile";
import {
  executeNfsWorkerRequest,
  type NfsWorkerIo,
  type NfsDescriptorSnapshot,
} from "./nfs-worker-core";
import { NfsReadOnlyWorkerClient } from "./nfs-worker-client";
export const appendFixtureSha = (s: string) =>
  createHash("sha256").update(s).digest("hex");
const sha = appendFixtureSha;
export const rawAppend = {
  version: 3,
  kind: "nfs4-appendonly",
  key: "append",
  server: "10.77.0.2",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: sha("append-root"),
  markerHandleSha256: sha("marker"),
  markerSha256: sha("proof"),
  stagingHandleSha256: sha("stage"),
  uploadDirectory: "inbox",
  uploadHandleSha256: sha("inbox"),
};
export const appendFixtureSource = parseNfsAppendProfile(rawAppend);
export const appendFixtureMount =
  "43 19 0:54 / /external-libraries-append/append/export ro,nosuid,nodev,noexec - nfs4 10.77.0.2:/ rw,vers=4.2,hard,proto=tcp,sec=sys,lookupcache=none,addr=10.77.0.2";
export function appendFixture() {
  type OwnedSnapshot = NfsDescriptorSnapshot & { uid: number; gid: number };
  const d = (handle: string): OwnedSnapshot => ({
    type: "directory",
    handleSha256: sha(handle),
    size: "4096",
    mtime: "1:0",
    ctime: "2:0",
    mode: 16877,
    uid: 1001,
    gid: 65533,
    nlink: 2,
    mountId: "43",
    devMajor: "0",
    devMinor: "54",
  });
  const f = (h: string, n = 1): OwnedSnapshot => ({
    ...d(h),
    type: "file",
    size: "5",
    mode: 33188,
    nlink: n,
  });
  const nodes: Record<number, OwnedSnapshot> = {
    1: d("append-root"),
    2: f("marker"),
    3: { ...d("stage"), mode: 0o40700 },
    4: d("inbox"),
    5: f("normal"),
    6: f("pending"),
    7: f("link", 2),
    8: f("marker"),
    9: { ...d("stage"), mode: 0o40700 },
  };
  const names: Record<number, Record<string, number>> = {
    1: {
      ".homecloud-nfs-source": 2,
      [NFS_APPEND_STAGING]: 3,
      inbox: 4,
      alias: 9,
      markerAlias: 8,
    },
    3: { secret: 6 },
    4: { "report.txt": 5, "pending.txt": 6, "linked.txt": 7 },
    9: { secret: 6 },
  };
  const opened: string[] = [],
    readCalls: number[] = [];
  let mountinfo = appendFixtureMount;
  let hook: ((op: string) => Promise<void>) | undefined;
  const io: NfsWorkerIo = {
    readMountInfo: () => mountinfo,
    openRoot: (root) => {
      if (root !== appendFixtureSource.readRoot) throw Error("wrong root");
      return 1;
    },
    openEntry: (p, k, dir) => {
      opened.push(k);
      const id = names[p]?.[k];
      if (!id || (nodes[id].type === "directory") !== dir)
        throw Error("bad path");
      return id;
    },
    snapshot: (fd) => ({ ...nodes[fd] }),
    read: (fd, offset, length) => {
      readCalls.push(fd);
      return Buffer.from(fd === 2 || fd === 8 ? "proof" : "hello").subarray(
        offset,
        offset + length,
      );
    },
    *entries(fd) {
      for (const [name, id] of Object.entries(names[fd] ?? {}))
        yield { name: Buffer.from(name), kind: nodes[id].type };
    },
    close: () => undefined,
  };
  const client = () =>
    new NfsReadOnlyWorkerClient(rawAppend, "43", {
      async run(_key, request) {
        const result = executeNfsWorkerRequest(request, io);
        await hook?.((request as { op: string }).op);
        return Buffer.from(JSON.stringify(result));
      },
    });
  return {
    io,
    nodes,
    names,
    opened,
    readCalls,
    client,
    setHook: (h: typeof hook) => {
      hook = h;
    },
    setMount: (m: string) => {
      mountinfo = m;
    },
  };
}
