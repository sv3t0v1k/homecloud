import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SecureFilesystem } from "./secure-filesystem";
const linux = process.platform === "linux" ? describe : describe.skip;
linux("Native removal of an attested historical object", () => {
  let root: string, boundary: SecureFilesystem;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-version-owned-"));
    boundary = new SecureFilesystem(root, fs.statSync(root));
  });
  afterEach(() => {
    boundary.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function remove(name: string, fd: number) {
    (
      boundary as unknown as {
        removeVersionOwned(path: string, fd: number): void;
      }
    ).removeVersionOwned(name, fd);
  }
  it("allows exact service-owned 0644 only on version removal and keeps SSD gate unchanged", () => {
    const file = path.join(root, "old");
    fs.writeFileSync(file, "old");
    fs.chmodSync(file, 0o644);
    const fd = boundary.open(file);
    try {
      expect(() => boundary.removeOwned(file, fd)).toThrow();
      expect(fs.readFileSync(file, "utf8")).toBe("old");
      remove(file, fd);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.closeSync(fd);
    }
  });
  it.each([0o664, 0o646, 0o654, 0o645, 0o4644, 0o2644, 0o1644])(
    "rejects unsafe mode %i",
    (mode) => {
      const file = path.join(root, "old");
      fs.writeFileSync(file, "old");
      fs.chmodSync(file, mode);
      const fd = boundary.open(file);
      try {
        expect(() => remove(file, fd)).toThrow();
        expect(fs.readFileSync(file, "utf8")).toBe("old");
      } finally {
        fs.closeSync(fd);
      }
    },
  );
  it("rejects changed inode, hardlink, symlink and invalid fd", () => {
    const file = path.join(root, "old");
    fs.writeFileSync(file, "old");
    fs.chmodSync(file, 0o644);
    const fd = boundary.open(file);
    try {
      fs.renameSync(file, file + ".original");
      fs.writeFileSync(file, "replacement");
      expect(() => remove(file, fd)).toThrow();
      expect(fs.readFileSync(file, "utf8")).toBe("replacement");
      fs.unlinkSync(file);
      fs.linkSync(file + ".original", file);
      expect(() => remove(file, fd)).toThrow();
      fs.unlinkSync(file);
      fs.symlinkSync(file + ".original", file);
      expect(() => remove(file, fd)).toThrow();
      fs.unlinkSync(file);
      expect(() => remove(file + ".original", fd + 0.5)).toThrow();
      expect(fs.readFileSync(file + ".original", "utf8")).toBe("old");
    } finally {
      fs.closeSync(fd);
    }
  });
  const rootOnly = process.geteuid?.() === 0 ? describe : describe.skip;
  rootOnly("foreign UID fixture", () => {
    it("refuses a previously held descriptor after ownership changes", () => {
      const file = path.join(root, "foreign");
      fs.writeFileSync(file, "preserve");
      fs.chmodSync(file, 0o644);
      const fd = boundary.open(file);
      try {
        fs.chownSync(file, 1001, 1001);
        expect(() => remove(file, fd)).toThrow();
        expect(fs.readFileSync(file, "utf8")).toBe("preserve");
      } finally {
        fs.closeSync(fd);
      }
    });
  });
});
