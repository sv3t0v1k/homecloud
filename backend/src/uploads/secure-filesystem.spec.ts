import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SecureFilesystem } from "./secure-filesystem";

describe("Linux descriptor filesystem", () => {
  let root: string;
  let outside: string;
  let boundary: SecureFilesystem;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-secure-fs-"));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "hc-outside-fs-"));
    boundary = new SecureFilesystem(root, fs.statSync(root));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    boundary.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  it("flushes a pinned directory and closes its descriptor before resolving", async () => {
    const directory = path.join(root, "session");
    boundary.mkdir(directory);
    const opened = jest.spyOn(boundary, "directory");
    await boundary.syncDirectory(directory);
    expect(opened).toHaveBeenCalledWith(directory);
    const fd = opened.mock.results[0].value;
    expect(() => fs.fstatSync(fd)).toThrow(/EBADF/);
  });
  it("retains the directory across replacement and closes it on asynchronous sync failure", async () => {
    const directory = path.join(root, "session");
    boundary.mkdir(directory);
    const original = fs.statSync(directory);
    let descriptor!: number;
    let finish!: Parameters<typeof fs.fsync>[1];
    jest.spyOn(jest.requireActual<typeof fs>("node:fs"), "fsync")
      .mockImplementationOnce((fd, callback) => {
        descriptor = fd;
        finish = callback;
      });
    const pending = boundary.syncDirectory(directory);
    fs.renameSync(directory, root + "/old");
    fs.symlinkSync(outside, directory);
    expect(fs.fstatSync(descriptor).ino).toBe(original.ino);
    const failure = new Error("sync failed");
    finish(failure);
    await expect(pending).rejects.toBe(failure);
    expect(() => fs.fstatSync(descriptor)).toThrow(/EBADF/);
    await expect(boundary.syncDirectory(directory)).rejects.toThrow();
    await expect(boundary.syncDirectory(outside)).rejects.toThrow("escapes root");
    boundary.close();
    await expect(boundary.syncDirectory(root)).rejects.toThrow("closed");
  });
  it("schedules only a completed bounded range on the exact owned writable inode", async () => {
    const name = root + "/target";
    const size = 8 * 1024 * 1024;
    const data = Buffer.alloc(size, 37);
    const writer = boundary.open(name, "wx");
    const other = boundary.open(root + "/other", "wx");
    let readOnly: number | undefined;
    try {
      fs.writeFileSync(writer, data);
      fs.ftruncateSync(other, size);
      readOnly = boundary.open(name);
      await expect(boundary.hintWriteback(name, other, 0)).rejects.toThrow();
      await expect(boundary.hintWriteback(name, readOnly, 0)).rejects.toThrow();
      await expect(boundary.hintWriteback(name, writer, 1)).rejects.toThrow();
      await expect(boundary.hintWriteback(name, writer, size)).rejects.toThrow();
      expect(typeof await boundary.hintWriteback(name, writer, 0)).toBe("boolean");
      // A hint does not replace the required durability barrier.
      fs.fsyncSync(writer);
      expect(fs.readFileSync(name)).toEqual(data);
    } finally {
      if (readOnly !== undefined) fs.closeSync(readOnly);
      fs.closeSync(other);
      fs.closeSync(writer);
    }
  });
  it("creates, syncs, reads, publishes without overwriting, enumerates and removes", () => {
    const directory = path.join(root, "session");
    boundary.mkdir(directory);
    boundary.mkdir(directory);
    boundary.write(directory + "/stage", Buffer.from([0, 255, 3]));
    const fd = boundary.open(directory + "/stage");
    try {
      boundary.rename(directory + "/stage", directory + "/0");
      expect(fs.fstatSync(fd).ino).toBe(boundary.stat(directory + "/0").ino);
      expect(fs.readFileSync(fd)).toEqual(Buffer.from([0, 255, 3]));
      boundary.write(directory + "/other", Buffer.from("other"));
      expect(() =>
        boundary.rename(directory + "/other", directory + "/0"),
      ).toThrow();
      expect(boundary.list(directory).sort()).toEqual(["0", "other"]);
      boundary.sync(directory, true);
    } finally {
      fs.closeSync(fd);
    }
    boundary.remove(directory, true);
    expect(boundary.list(root)).toEqual([]);
  });
  it.each(["../escape", "a/../../escape", "a/../escape", "nul\0tail"])(
    "refuses uncanonical key %s",
    (key) => {
      expect(() => boundary.open(root + "/" + key, "wx")).toThrow();
      expect(fs.readdirSync(outside)).toEqual([]);
    },
  );
  it("refuses symlink ancestors and leaves, even when link points inside", () => {
    boundary.mkdir(root + "/saved");
    fs.symlinkSync(root + "/saved", root + "/link");
    expect(() => boundary.open(root + "/link/new", "wx")).toThrow();
    fs.writeFileSync(outside + "/original", "preserve");
    fs.symlinkSync(outside + "/original", root + "/leaf");
    expect(() => boundary.open(root + "/leaf")).toThrow();
    expect(() =>
      boundary.rename(root + "/leaf", root + "/link/moved"),
    ).toThrow();
    boundary.remove(root + "/leaf");
    expect(fs.readFileSync(outside + "/original", "utf8")).toBe("preserve");
  });
  it("recursive cleanup unlinks symlinks without following outside directories", () => {
    boundary.mkdir(root + "/session");
    fs.writeFileSync(outside + "/original", "preserve");
    fs.symlinkSync(outside, root + "/session/link");
    boundary.remove(root + "/session", true);
    expect(fs.readFileSync(outside + "/original", "utf8")).toBe("preserve");
    expect(() => boundary.remove(root, true)).toThrow();
  });
  it("refuses hardlinked regular files and non-regular leaves", () => {
    fs.writeFileSync(root + "/file", "preserve");
    fs.linkSync(root + "/file", outside + "/alias");
    expect(() => boundary.open(root + "/file", "rw")).toThrow();
    boundary.mkdir(root + "/directory");
    expect(() => boundary.open(root + "/directory")).toThrow();
  });
  it("refuses a substituted or symbolic root during acquisition", () => {
    expect(() => new SecureFilesystem(root, fs.statSync(outside))).toThrow(
      "changed",
    );
    fs.symlinkSync(root, outside + "/link");
    expect(
      () => new SecureFilesystem(outside + "/link", fs.statSync(root)),
    ).toThrow();
  });
  it("duplicates pinned root authority without sharing descriptor lifetime", () => {
    fs.writeFileSync(root + "/original", "trusted");

    const descriptor = boundary.directory(root);
    let adopted: SecureFilesystem | undefined;

    try {
      adopted = new SecureFilesystem(
        root, fs.fstatSync(descriptor), descriptor,
      );
    } finally {
      fs.closeSync(descriptor);
    }

    try {
      boundary.close();

      const fd = adopted!.open(root + "/original");

      try {
        expect(fs.readFileSync(fd, "utf8")).toBe("trusted");
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      adopted!.close();
    }
  });

  it("does not adopt a substituted pathname as a new root", () => {
    fs.writeFileSync(root + "/original", "trusted");

    const descriptor = boundary.directory(root);
    const expected = fs.fstatSync(descriptor);
    const displaced = root + ".displaced";

    let adopted: SecureFilesystem | undefined;

    try {
      fs.renameSync(root, displaced);
      fs.mkdirSync(root);
      fs.writeFileSync(root + "/original", "replacement");

      adopted = new SecureFilesystem(root, expected, descriptor);

      const fd = adopted.open(root + "/original");

      try {
        expect(fs.readFileSync(fd, "utf8")).toBe("trusted");
      } finally {
        fs.closeSync(fd);
      }

      expect(() => new SecureFilesystem(
        root, fs.statSync(root), descriptor,
      )).toThrow("changed");
    } finally {
      adopted?.close();
      fs.closeSync(descriptor);

      if (fs.existsSync(displaced)) {
        fs.rmSync(root, { recursive: true, force: true });
        fs.renameSync(displaced, root);
      }
    }
  });

  it("refuses a regular file as a pinned root capability", () => {
    fs.writeFileSync(root + "/file", "not a directory");
    const fd = fs.openSync(root + "/file", "r");

    try {
      expect(() => new SecureFilesystem(
        root, fs.fstatSync(fd), fd,
      )).toThrow();
    } finally {
      fs.closeSync(fd);
    }
  });

  it("closes idempotently and fails closed on every later operation", () => {
    boundary.close();
    boundary.close();
    expect(() => boundary.write(root + "/new", Buffer.from("bytes"))).toThrow(
      "closed",
    );
    expect(() => boundary.list(root)).toThrow("closed");
  });
});
