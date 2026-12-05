import { BadRequestException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { spawnSync } from "node:child_process";
import type { EntityManager } from "typeorm";
import { streamArchiveMembers } from "../common/archive-stream";
import type { StorageService } from "../storage/storage.service";
import { openPublicZipMember, planPublicZip, PublicZipMember } from "./public-zip-plan";

function row(id: number, parentId: number, name: string, kind = 1, key = `objects/${id}`) {
  return {
    id, parentId, name, kind, boundedKey: true, size: "1", mimeType: "text/plain",
    storagePath: "/storage/" + key, storageLocationId: null, relativeObjectKey: key,
  };
}

function managerFor(rows: ReturnType<typeof row>[]): EntityManager {
  return {
    async query(sql: string, [_owner, parents, kind, id, limit]: [number, number[], number, number, number]) {
      if (sql.includes("set_config")) return [];
      const parentIds = new Set(parents);
      return rows
        .filter((child) => parentIds.has(child.parentId) &&
          (child.kind > kind || (child.kind === kind && child.id > id)))
        .sort((a, b) => a.kind - b.kind || a.id - b.id)
        .slice(0, limit);
    },
  } as unknown as EntityManager;
}

it("preserves nested Unicode file and empty folder paths", async () => {
  const members = await planPublicZip(managerFor([
    row(3, 2, "данные.txt"), row(2, 1, "папка", 0), row(4, 1, "пустая", 0),
  ]), 7, 1);

  expect(members.map(({ logicalPath, folderId, fileId, parentId }) => ({
    logicalPath, folderId, fileId, parentId,
  }))).toEqual([
    { logicalPath: "", folderId: 1, fileId: null, parentId: null },
    { logicalPath: "папка", folderId: 2, fileId: null, parentId: 1 },
    { logicalPath: "пустая", folderId: 4, fileId: null, parentId: 1 },
    { logicalPath: "папка/данные.txt", folderId: null, fileId: 3, parentId: 2 },
  ]);
});

it.each(["child/name", "child\\name", "../escape", ".", "..", "C:disk"])(
  "rejects an unsafe archive entry component %s",
  async (name) => {
    await expect(planPublicZip(managerFor([row(2, 1, name)]), 7, 1))
      .rejects.toBeInstanceOf(BadRequestException);
  },
);

it("enforces the UTF-8 byte limit rather than the number of characters", async () => {
  const ancestors = [
    row(2, 1, "я".repeat(150), 0), row(3, 2, "э".repeat(150), 0),
    row(4, 3, "б".repeat(150), 0),
  ];
  const accepted = await planPublicZip(
    managerFor([...ancestors, row(5, 4, "а".repeat(60) + "b")]), 7, 1,
  );
  expect(Buffer.byteLength(accepted.at(-1)!.logicalPath)).toBe(1024);
  await expect(planPublicZip(managerFor([...ancestors, row(5, 4, "а".repeat(61))]), 7, 1))
    .rejects.toThrow("Archive entry path is too long");
});

it("rejects a legacy file and folder with the same archive entry path", async () => {
  await expect(planPublicZip(managerFor([
    row(2, 1, "duplicate", 0), row(3, 1, "duplicate"),
  ]), 7, 1)).rejects.toThrow("Duplicate archive entry path");
});

it("limits depth and detects an invalid directory cycle", async () => {
  const dirs = Array.from({ length: 64 }, (_, offset) => row(offset + 2, offset + 1, "d", 0));
  await expect(planPublicZip(managerFor(dirs), 7, 1)).resolves.toHaveLength(65);
  await expect(planPublicZip(managerFor([...dirs, row(66, 65, "file")]), 7, 1))
    .rejects.toThrow("Archive tree is too deep");
  await expect(planPublicZip(managerFor([row(2, 1, "d", 0), row(1, 2, "loop", 0)]), 7, 1))
    .rejects.toThrow("Invalid archive tree");
});

it("counts the root entry and bounds each returned page for a wide tree", async () => {
  const rows = Array.from({ length: 9_999 }, (_, offset) => row(offset + 2, 1, `entry-${offset}`));
  await expect(planPublicZip(managerFor(rows), 7, 1)).resolves.toHaveLength(10_000);
  await expect(planPublicZip(managerFor([...rows, row(10001, 1, "extra")]), 7, 1))
    .rejects.toThrow("Too many archive entries");
});

it("limits cumulative metadata independently of the entry count", async () => {
  const rows = Array.from({ length: 2200 }, (_, offset) => row(offset + 2, 1, `entry-${offset}`, 1, "x".repeat(4096)));
  await expect(planPublicZip(managerFor(rows), 7, 1))
    .rejects.toThrow("Archive metadata limit exceeded");
});

it("does not query the database when cancelled or past the deadline", async () => {
  const query = jest.fn();
  const manager = { query } as unknown as EntityManager;
  await expect(planPublicZip(manager, 7, 1, AbortSignal.abort()))
    .rejects.toBeInstanceOf(ServiceUnavailableException);
  await expect(planPublicZip(manager, 7, 1, undefined, performance.now() - 1))
    .rejects.toThrow("Archive planning timed out");
  expect(query).not.toHaveBeenCalled();
});

function fixtureMember(filepath: string, size: number, name: string): PublicZipMember {
  return {
    mimeType: "text/plain",
    folderId: null, fileId: 7, parentId: 1, logicalPath: name, isFolder: false,
    storagePath: filepath, storageLocationId: null, relativeObjectKey: null, size,
  };
}

const fixtureStorage = {
  resolveFilePath: (member: PublicZipMember) => member.storagePath,
  openReadOnlyFileSecure: (filepath: string) => fs.openSync(filepath, "r"),
} as unknown as StorageService;

it("rejects replacement by a same-sized file", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "homecloud-zip-identity-"));
  try {
    const filepath = path.join(directory, "item");
    fs.writeFileSync(filepath, "old");
    const member = fixtureMember(filepath, 3, "item.txt");
    const old = openPublicZipMember(fixtureStorage, member);
    fs.closeSync(old.fd);
    fs.writeFileSync(path.join(directory, "new"), "new");
    fs.renameSync(path.join(directory, "new"), filepath);

    expect(() => openPublicZipMember(fixtureStorage, member, old.identity))
      .toThrow(NotFoundException);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

it("closes a descriptor returned after the destination aborted", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "homecloud-zip-abort-"));
  try {
    const filepath = path.join(directory, "item");
    fs.writeFileSync(filepath, "old");
    const member = fixtureMember(filepath, 3, "item.txt");
    const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
    let finishOpen!: (opened: ReturnType<typeof openPublicZipMember>) => void;
    const pending = new Promise<ReturnType<typeof openPublicZipMember>>((resolve) => {
      finishOpen = resolve;
    });
    let opening!: () => void;
    const started = new Promise<void>((resolve) => { opening = resolve; });
    const archive = streamArchiveMembers([member], fixtureStorage, output, {
      pathFor: (entry) => entry.logicalPath,
      openFile: async () => { opening(); return pending; },
      forceZip64: true,
    });
    await started;
    output.destroy();
    const settled = jest.fn();
    void archive.then(settled);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const opened = openPublicZipMember(fixtureStorage, member);
    finishOpen(opened);
    expect(settled).not.toHaveBeenCalled();
    await archive;
    expect(() => fs.fstatSync(opened.fd)).toThrow(/EBADF/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

async function verifyZip64(size: number) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "homecloud-zip64-"));
  try {
    const source = path.join(directory, "member");
    fs.closeSync(fs.openSync(source, "w"));
    fs.truncateSync(source, size);
    const fd = fs.openSync(source, "r+");
    try {
      fs.writeSync(fd, Buffer.from("HomeCloud"), 0, 9, 0);
      fs.writeSync(fd, Buffer.from("last"), 0, 4, size - 4);
    } finally { fs.closeSync(fd); }
    const sourceEntry = fixtureMember(source, size, "member.bin");
    const note = path.join(directory, "note");
    fs.writeFileSync(note, "last entry");
    const zip = path.join(directory, "archive.zip");
    const out = fs.createWriteStream(zip);
    const outputFinished = finished(out);
    const archive = streamArchiveMembers([sourceEntry, fixtureMember(note, 10, "note.txt")], fixtureStorage, out, {
      pathFor: (entry) => entry.logicalPath,
      openFile: async (entry) => openPublicZipMember(fixtureStorage, entry as PublicZipMember),
      forceZip64: true,
    });
    await Promise.all([archive, outputFinished]);
    expect(fs.statSync(zip).size).toBeGreaterThan(size);
    if (size < 1024) {
      const bytes = fs.readFileSync(zip);
      expect(bytes.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06]))).toBe(true);
      expect(bytes.includes(Buffer.from([0x50, 0x4b, 0x06, 0x07]))).toBe(true);
      return;
    }
    const python = spawnSync("python3", ["-c", `
import hashlib, sys, zipfile
def digest(file):
    sha = hashlib.sha256()
    for block in iter(lambda: file.read(1024 * 1024), b""):
        sha.update(block)
    return sha.hexdigest()
with open(sys.argv[1], "rb") as src, zipfile.ZipFile(sys.argv[2]) as archive:
    assert archive.namelist() == ["member.bin", "note.txt"]
    assert archive.getinfo("member.bin").file_size == int(sys.argv[3])
    with archive.open("member.bin") as extracted:
        assert digest(src) == digest(extracted)
    assert archive.read("note.txt") == b"last entry"
`, source, zip, String(size)], { encoding: "utf8", timeout: 200_000 });
    expect(python.stderr).toBe("");
    expect(python.status).toBe(0);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

it("emits ZIP64 end records even for a small archive", async () => {
  await verifyZip64(13);
});

if (process.env.HOMECLOUD_TEST_ZIP64 === "1") {
  it("extracts a member above 4 GiB with matching SHA-256", async () => {
    await verifyZip64(4 * 1024 ** 3 + 17);
  }, 240_000);
}
