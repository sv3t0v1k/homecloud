import { parseNfsReadOnlyProfile } from "./nfs-profile";
import { NfsReadOnlyWorkerClient } from "./nfs-worker-client";

const raw = {
  version: 2,
  kind: "nfs4-readonly",
  key: "one",
  server: "10.77.0.1",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: "a".repeat(64),
  markerSha256: "b".repeat(64),
};
const source = parseNfsReadOnlyProfile(raw);
const base = { sourceIdentity: source.identity, mountId: "42" };
const id = "nfs-node-v1:" + "c".repeat(64);
const rootId = "nfs-node-v1:" + "d".repeat(64);
function fixture(reply: unknown) {
  const calls: { key: string; request: unknown }[] = [];
  const transport = {
    run: async (key: string, request: unknown) => {
      calls.push({ key, request });
      return Buffer.from(JSON.stringify(reply));
    },
  };
  return { client: new NfsReadOnlyWorkerClient(raw, "42", transport), calls };
}
describe("NFS parent boundary, no API or enrollment", () => {
  it("binds per-source admission key and exact request to the operator profile", async () => {
    const f = fixture({ ...base, op: "probe" });
    await f.client.probe();
    expect(f.calls).toEqual([
      {
        key: "one",
        request: { profile: raw, runtimeMountId: "42", op: "probe" },
      },
    ]);
  });
  it("rejects mismatched source, live mount, response type, extra fields or ancestor count", async () => {
    const good = {
      ...base,
      op: "inspect",
      kind: "file",
      identity: id,
      ancestors: [rootId],
      size: "8",
      mtime: "1:0",
      ctime: "2:0",
    };
    await expect(
      fixture(good).client.inspect(["file"], "file"),
    ).resolves.toMatchObject(good);
    for (const bad of [
      { ...good, sourceIdentity: "nfs-v1:" + "e".repeat(64) },
      { ...good, mountId: "43" },
      { ...good, kind: "directory" },
      { ...good, extra: "forbidden" },
      { ...good, ancestors: [] },
    ]) {
      await expect(
        fixture(bad).client.inspect(["file"], "file"),
      ).rejects.toThrow(/worker failed/i);
    }
  });
  it("decodes only exact bounded bytes and expected identity from the child", async () => {
    const good = {
      ...base,
      op: "read",
      identity: id,
      bytes: Buffer.from("abc").toString("base64"),
    };
    await expect(
      fixture(good).client.read(["file"], id, [rootId], 0, 3),
    ).resolves.toEqual(Buffer.from("abc"));
    for (const bad of [
      { ...good, identity: rootId },
      { ...good, bytes: "YWJj=" },
      { ...good, bytes: "YQ==" },
      { ...good, bytes: "AA!!" },
    ]) {
      await expect(
        fixture(bad).client.read(["file"], id, [rootId], 0, 3),
      ).rejects.toThrow(/worker failed/i);
    }
  });
  it("accepts exact scoped 512KiB and 2MiB replies without enlarging metadata or small reads", async () => {
    for (const length of [512 * 1024, 2 * 1024 * 1024]) {
      const bytes = Buffer.alloc(length, 0x71);
      const good = {
        ...base,
        op: "read",
        identity: id,
        bytes: bytes.toString("base64"),
      };
      await expect(
        fixture(good).client.read(["file"], id, [rootId], 0, length),
      ).resolves.toEqual(bytes);
      await expect(
        fixture(good).client.read(["file"], id, [rootId], 0, 3),
      ).rejects.toThrow(/worker failed/i);
      await expect(
        fixture({ ...good, surplus: "x".repeat(2048) }).client.read(
          ["file"],
          id,
          [rootId],
          0,
          length,
        ),
      ).rejects.toThrow(/worker failed/i);
    }
    await expect(
      fixture({
        ...base,
        op: "probe",
        surplus: "x".repeat(600 * 1024),
      }).client.probe(),
    ).rejects.toThrow(/worker failed/i);
  });
  it("accepts only exact bounded directory pages with matching ancestry and version", async () => {
    const version = "e".repeat(64),
      good = {
        ...base,
        op: "list",
        identity: id,
        ancestors: [rootId],
        directoryVersion: version,
        entries: [{ name: "Отчёт.txt", kind: "file", identity: id, size: "8" }],
        nextOffset: 512,
      };
    await expect(
      fixture(good).client.list(["folder"], id, [rootId], 256, version),
    ).resolves.toMatchObject(good);
    for (const bad of [
      { ...good, ancestors: [id] },
      { ...good, directoryVersion: "f".repeat(64) },
      { ...good, nextOffset: 513 },
      { ...good, entries: [...good.entries, ...good.entries] },
      {
        ...good,
        entries: [{ ...good.entries[0], name: ".homecloud-nfs-source" }],
      },
      { ...good, entries: [{ ...good.entries[0], size: "-1" }] },
    ]) {
      await expect(
        fixture(bad).client.list(["folder"], id, [rootId], 256, version),
      ).rejects.toThrow();
    }
  });
  it("rejects invalid keys/ranges before launching a worker", async () => {
    const f = fixture({ ...base, op: "probe" });
    await expect(
      f.client.inspect([".homecloud-nfs-source"], "file"),
    ).rejects.toThrow();
    await expect(
      f.client.read(["file"], id, [rootId], 0, 2 * 1024 * 1024 + 1),
    ).rejects.toThrow();
    expect(f.calls).toEqual([]);
  });
});
