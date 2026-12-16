const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const writer = require("../native/external-publish.node");

const fsync = fd => new Promise((resolve, reject) =>
  fs.fsync(fd, error => error ? reject(error) : resolve()));
async function flush(fd) {
  const duplicate = writer.duplicateForSync(fd);
  try { await fsync(duplicate); }
  finally { fs.closeSync(duplicate); }
}
test("external publication exposes only complete files and never replaces an existing name", async () => {
  const temp = fs.mkdtempSync(path.join(process.env.HC_EXTERNAL_WRITE_TEST_ROOT, "hc-publish-"));
  const root = writer.root(temp);
  const target = writer.directory(root, ".");
  try {
    assert.match(writer.mountId(root), /^[1-9][0-9]*$/);
    const aborted = writer.stage(target);
    fs.writeSync(aborted, "incomplete");
    fs.closeSync(aborted);
    assert.deepEqual(fs.readdirSync(temp), []);

    const complete = writer.stage(target);
    try {
      fs.writeSync(complete, "first");
      assert.deepEqual(fs.readdirSync(temp), []);
      await flush(complete);
      writer.link(target, complete, "report.txt");
      await flush(target);
      assert.equal(fs.readFileSync(path.join(temp, "report.txt"), "utf8"), "first");
    } finally { fs.closeSync(complete); }

    const duplicate = writer.stage(target);
    try {
      fs.writeSync(duplicate, "second");
      assert.throws(() => writer.link(target, duplicate, "report.txt"), { code: "EEXIST" });
      assert.equal(fs.readFileSync(path.join(temp, "report.txt"), "utf8"), "first");
      assert.equal(fs.fstatSync(duplicate).nlink, 0);
    } finally { fs.closeSync(duplicate); }
  } finally {
    fs.closeSync(target);
    fs.closeSync(root);
    fs.rmSync(temp,{recursive:true});
  }
});

test("a read-only mount cannot enroll a writer", () => {
  assert.throws(() => writer.root(process.env.HC_EXTERNAL_RO_ROOT), { code: "EROFS" });
});
