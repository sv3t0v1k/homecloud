"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { mkdir, mkdtemp, rm, symlink, writeFile } = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { inspectMountLayout, proveFolder } = require("./folder-hdd-proof.cjs");
const mount = (num, root) => `29 22 254:${num} / ${root} rw,relatime - ext4 /dev/vd${num} rw`;
const sha256 = value => createHash("sha256").update(value).digest("hex");

test("accepts three actual distinct ext4 mounts and rejects wrong type or a shared kernel device", () => {
  const snapshot = [mount(1, "/storage"), mount(2, "/ssd"), mount(3, "/pg-data")].join("\n");
  assert.deepEqual(inspectMountLayout(snapshot, ["/storage", "/ssd", "/pg-data"]), ["254:1", "254:2", "254:3"]);
  assert.throws(() => inspectMountLayout(snapshot.replace("254:3", "254:2"), ["/storage", "/ssd", "/pg-data"]), /distinct/);
  assert.throws(() => inspectMountLayout(snapshot.replace("ext4 /dev/vd3", "overlay /dev/vd3"), ["/storage", "/ssd", "/pg-data"]), /ext4/);
});

test("checks folder/receipt/content, rejects duplicate or substituted paths", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hc-folder-proof-"));
  try {
    await mkdir(path.join(root, "10"));
    const bytes = Buffer.from("data");
    const storagePath = path.join(root, "10", "final");
    await writeFile(storagePath, bytes);
    const folders = [{id:1, parentId:null, name:"hc-qa-folder"}, {id:2, parentId:1, name:"group"}];
    const files = [{id:3, parentId:2, name:"file.txt", size:4, storagePath, objectKey:"10/final",
      uploadId:"first", ownerId:10, storageLocationId:"hdd", workspaceId:"ssd", sessionStatus:"completed",
      operationState:"committed", cleanupState:"cleaned"}];
    const expect = { ownerId:10, hddId:"hdd", ssdId:"ssd", root,
      dirs:["hc-qa-folder", "hc-qa-folder/group"],
      files:[{path:"hc-qa-folder/group/file.txt", size:4, digest:sha256(bytes)}] };
    const summary = await proveFolder({folders, files}, expect);
    assert.deepEqual(summary, {folders:2, files:1, bytes:4});
    await assert.rejects(() => proveFolder({folders, files:[...files, {...files[0], id:4}]}, expect), /inventory|duplicate/);
    await assert.rejects(() => proveFolder({folders, files:[{...files[0], cleanupState:"pending"}]}, expect), /durable/);
    await writeFile(storagePath, Buffer.from("evil"));
    await assert.rejects(() => proveFolder({folders, files}, expect), /digest/);
    await rm(storagePath);
    await symlink(path.join(root, "outside"), storagePath);
    await assert.rejects(() => proveFolder({folders, files}, expect));
  } finally { await rm(root,{recursive:true,force:true}); }
});
