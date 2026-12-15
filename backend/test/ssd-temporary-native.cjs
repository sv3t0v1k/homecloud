// Run against the built Linux addon as the backend's ordinary user with no
// effective capabilities and TMPDIR pointing to an ext4/XFS filesystem.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const native = require("../native/secure-fs.node");

assert.notEqual(process.geteuid(), 0, "test the unprivileged descriptor-link path");
assert.match(fs.readFileSync("/proc/self/status", "utf8"), /^CapEff:\s+0+$/m);
const temporaryRoot = fs.realpathSync(os.tmpdir());
assert(
  [0xef53, 0x58465342].includes(fs.statfsSync(temporaryRoot).type),
  "TMPDIR must be ext4 or XFS",
);
const root = fs.mkdtempSync(path.join(temporaryRoot, "hc-anonymous-ssd-"));
const name = "user/.abcdef12-3456-4234-8234-123456789abc.assembling";
const other = "user/.22345678-1234-4234-8234-123456789abc.assembling";
const filename = path.join(root, name);
const seal = "a".repeat(64);
let boundary;
const fds = new Set();
const open = (fd) => {
  fds.add(fd);
  return fd;
};
const close = (fd) => {
  fds.delete(fd);
  fs.closeSync(fd);
};
try {
  fs.mkdirSync(path.join(root, "user"), { mode: 0o700 });
  boundary = native.root(root);
  const parent = open(native.directory(boundary, "user"));

  const anonymous = open(native.openAnonymousSsdTemporary(boundary, name, parent));
  const before = fs.fstatSync(anonymous, { bigint: true });
  assert.equal(before.nlink, 0n);
  const birth = native.ssdTemporaryBirth(boundary, anonymous);
  assert.match(birth, /^[1-9][0-9]*:[0-9]+$/);
  native.sealSsdTemporary(boundary, name, parent, anonymous, seal);
  assert.deepEqual(fs.readdirSync(path.join(root, "user")), []);

  assert.throws(() => native.linkSsdTemporary(boundary, name, parent, anonymous, "b".repeat(64)));
  assert.equal(fs.existsSync(filename), false);
  native.linkSsdTemporary(boundary, name, parent, anonymous, seal);
  const visible = fs.statSync(filename, { bigint: true });
  assert.equal(visible.nlink, 1n);
  assert.equal(visible.ino, before.ino);
  close(anonymous);

  const read = open(native.open(boundary, name, "r"));
  assert.equal(native.ssdTemporaryBirth(boundary, read), birth);
  assert.equal(native.readSsdTemporarySeal(boundary, read), seal);
  close(read);

  const contender = open(native.openAnonymousSsdTemporary(boundary, name, parent));
  native.sealSsdTemporary(boundary, name, parent, contender, seal);
  assert.throws(() => native.linkSsdTemporary(boundary, name, parent, contender, seal), { code: "EEXIST" });
  assert.equal(fs.fstatSync(contender, { bigint: true }).nlink, 0n);
  close(contender);
  assert.equal(fs.statSync(filename, { bigint: true }).ino, before.ino);

  const interrupted = open(native.openAnonymousSsdTemporary(boundary, other, parent));
  native.sealSsdTemporary(boundary, other, parent, interrupted, seal);
  close(interrupted);
  assert.equal(fs.existsSync(path.join(root, other)), false);

  assert.throws(
    () => native.openAnonymousSsdTemporary(boundary, other, native.rootDescriptor(boundary)),
    { code: "EPERM" },
  );
  console.log("PASS: empty name, durable seal and birth time, exact link, no overwrite, anonymous cleanup, parent pin");
} finally {
  for (const fd of fds) fs.closeSync(fd);
  if (boundary) native.close(boundary);
  fs.rmSync(root, { recursive: true, force: true });
}
