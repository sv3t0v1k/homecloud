const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const native = require("../native/external-read.node");

const readOnlyRoot = process.env.HC_EXTERNAL_RO_ROOT;
const readOnlyFile = process.env.HC_EXTERNAL_RO_FILE;
test("accepts a pinned read-only Linux mount and reads a regular file", () => {
  assert.ok(readOnlyRoot && readOnlyFile && !readOnlyFile.includes("/"));
  const root = native.openRoot(readOnlyRoot);
  try {
    const observedMount = fs.readFileSync(`/proc/self/fdinfo/${root}`, "utf8")
      .match(/^mnt_id:\s+([1-9][0-9]*)$/m)?.[1];
    assert.ok(observedMount);
    assert.equal(native.mountId(root), observedMount);
    const file = native.openEntry(root, readOnlyFile, false);
    try {
      assert.deepEqual(fs.readFileSync(file), fs.readFileSync(path.join(readOnlyRoot, readOnlyFile)));
      assert.throws(() => fs.writeSync(file, Buffer.from("x")), { code: "EBADF" });
    } finally {
      fs.closeSync(file);
    }
    const directory = native.openEntry(root, ".", true);
    try {
      assert.equal(fs.fstatSync(directory).isDirectory(), true);
    } finally {
      fs.closeSync(directory);
    }
  } finally {
    fs.closeSync(root);
  }
});

test("refuses a writable root and refuses directory objects as file content", () => {
  assert.throws(() => native.openRoot(process.env.HC_EXTERNAL_RW_ROOT), { code: "EROFS" });
  const root = native.openRoot(readOnlyRoot);
  try {
    assert.throws(() => native.openEntry(root, ".", false));
  } finally {
    fs.closeSync(root);
  }
});
