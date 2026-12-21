"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");

function inspectMountLayout(mountinfo, targets) {
  const rows = mountinfo.trim().split("\n").map(line => line.split(" "));
  const devices = targets.map(target => {
    const matches = rows.filter(row => row[4] === target);
    assert.equal(matches.length, 1, "Exactly one explicit mount per fixture role");
    const row = matches[0], type = row[row.indexOf("-") + 1];
    assert.match(type, /^(?:ext4|xfs)$/, "Fixture mount must be ext4 or xfs");
    assert.match(row[2], /^\d+:\d+$/, "Fixture must have a kernel device");
    return row[2];
  });
  assert.equal(new Set(devices).size, targets.length, "Fixture mounts must use distinct devices");
  return devices;
}

const safeSegment = /^[a-z0-9][a-z0-9._-]{0,255}$/;

function indexFolderPaths(rows) {
  const byId = new Map(), cached = new Map(), stack = new Set(), seenPaths = new Set();
  for (const row of rows) {
    assert.ok(Number.isSafeInteger(row.id) && row.id > 0 && !byId.has(row.id), "Invalid/duplicate folder ID");
    assert.match(row.name, safeSegment, "Only generated folder components are allowed");
    byId.set(row.id, row);
  }
  function build(id) {
    if (cached.has(id)) return cached.get(id);
    assert.ok(!stack.has(id) && stack.size < 32, "Folder ancestry cycle or depth exceeded");
    const row = byId.get(id);
    assert.ok(row, "Folder parent missing from owner inventory");
    stack.add(id);
    const parent = row.parentId == null ? "" : `${build(row.parentId)}/`;
    const value = parent + row.name;
    stack.delete(id);
    assert.ok(!seenPaths.has(value), "Duplicate folder path");
    seenPaths.add(value);
    cached.set(id, value);
    return value;
  }
  for (const id of byId.keys()) build(id);
  return cached;
}

async function provenDigest(root, rootDevice, fullPath, bytes) {
  assert.equal(await fsp.realpath(path.dirname(fullPath)), path.dirname(fullPath), "HDD parent must be canonical, not a symlink");
  const file = await fsp.open(fullPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = await file.stat({bigint: true});
    assert.ok(before.isFile() && before.dev === rootDevice && before.nlink === 1n, "HDD object must be a single-link regular file on the target device");
    assert.equal(before.size, BigInt(bytes), "HDD block length mismatch");
    const digest = createHash("sha256");
    for await (const chunk of file.createReadStream({autoClose:false})) digest.update(chunk);
    const after = await file.stat({bigint: true});
    for (const field of ["dev", "ino", "size", "mtimeNs", "ctimeNs", "nlink"]) assert.equal(after[field], before[field], "HDD object changed during verification");
    assert.equal(await fsp.realpath(fullPath), fullPath, "HDD object is no longer at verified path");
    const visible = await fsp.stat(fullPath, {bigint: true});
    assert.equal(visible.ino, before.ino, "HDD object name switched during verification");
    assert.equal(visible.dev, rootDevice, "HDD object left target mount");
    assert.ok(fullPath.startsWith(root + path.sep));
    return digest.digest("hex");
  } finally { await file.close(); }
}

async function proveFolder(snapshot, expected) {
  const root = path.resolve(expected.root);
  assert.equal(await fsp.realpath(root), root, "HDD root is not canonical");
  const rootStat = await fsp.stat(root, {bigint:true});
  assert.ok(rootStat.isDirectory());
  const folders = indexFolderPaths(snapshot.folders);
  assert.deepEqual([...folders.values()].sort(), [...expected.dirs].sort(), "Folder path inventory differs");
  const wanted = new Map(expected.files.map(file => [file.path, file]));
  assert.equal(wanted.size, expected.files.length, "Duplicate expected file");
  assert.equal(snapshot.files.length, wanted.size, "File inventory differs");
  const paths = new Set(), uploads = new Set(), objects = new Set(), ids = new Set();
  let bytes = 0;
  for (const file of snapshot.files) {
    assert.match(file.name, safeSegment);
    const parent = folders.get(file.parentId);
    assert.ok(parent, "File parent missing");
    const name = `${parent}/${file.name}`;
    const want = wanted.get(name);
    assert.ok(want && !paths.has(name) && !uploads.has(file.uploadId) && !objects.has(file.objectKey) && !ids.has(file.id),
      "Unexpected/duplicate path, upload or HDD object");
    paths.add(name); uploads.add(file.uploadId); objects.add(file.objectKey); ids.add(file.id);
    assert.equal(file.ownerId, expected.ownerId);
    assert.equal(Number(file.size), want.size);
    assert.ok(file.uploadId && file.sessionStatus === "completed" &&
      file.storageLocationId === expected.hddId && file.workspaceId === expected.ssdId &&
      file.operationState === "committed" && file.cleanupState === "cleaned",
    "Missing durable SSD/HDD finalization receipt");
    const parts = file.objectKey?.split("/") ?? [];
    assert.ok(parts.length >= 2 && parts.every(part => safeSegment.test(part)), "Invalid HDD object path");
    assert.equal(parts[0], String(expected.ownerId), "Wrong HDD owner namespace");
    const fullPath = path.join(root, ...parts);
    assert.equal(file.storagePath, fullPath, "DB path differs from pinned HDD object");
    assert.equal(await provenDigest(root, rootStat.dev, fullPath, want.size), want.digest, "HDD content digest mismatch");
    bytes += want.size;
  }
  const walked = [];
  const ownerRoot = path.join(root, String(expected.ownerId));
  const ownerStat = await fsp.lstat(ownerRoot, {bigint:true});
  assert.ok(ownerStat.isDirectory() && ownerStat.dev === rootStat.dev, "Owner HDD namespace left the target device");
  // Native managed SSD writes <owner>/<journal UUID>.ssd-finalized. No
  // bookkeeping path is allowed inside this isolated owner namespace.
  for (const entry of await fsp.readdir(ownerRoot, {withFileTypes:true})) {
    const objectKey = String(expected.ownerId) + "/" + entry.name;
    assert.ok(entry.isFile() && objects.has(objectKey), "Orphan or unexpected item in owner HDD namespace");
    walked.push(objectKey);
  }
  assert.equal(walked.length, objects.size, "Incomplete owner HDD inventory");
  assert.match(String(expected.initialStorageUsed), /^\d+$/, "Invalid origin quota sample");
  assert.match(String(snapshot.storageUsed), /^\d+$/, "Invalid final quota sample");
  assert.equal(BigInt(snapshot.storageUsed) - BigInt(expected.initialStorageUsed), BigInt(bytes), "Owner quota delta differs from committed bytes");
  assert.equal(snapshot.pending, 0, "Owner has pending transfer artifacts");
  return {folders: folders.size, files: paths.size, bytes};
}
const UUID = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const key = new RegExp("^\\d{13}\\." + UUID + "$");
const session = new RegExp("^/api/v1/uploads/session/" + UUID + "(/chunk|/complete)?$");
const listRead = new Set(["/api/v1/users/me","/api/v1/files","/api/v1/files/folders","/api/v1/files/storage-info","/api/v1/uploads/sessions","/api/v1/uploads/limits","/api/v1/external-libraries"]);
const staticRead = new Set(["/favicon.svg","/icon-192.png","/icon-512.png","/apple-touch-icon.png","/manifest.webmanifest"]);
function allowBrowserRequest({origin,url,method,resource,data,allowedNames,allowedFiles,credential}) {
  const request = new URL(url);
  if (request.origin !== origin || request.username || request.password) return false;
  const route = request.pathname;
  if (method === "GET") {
    if (resource === "document") return !request.search && ["/","/login","/files"].includes(route);
    return listRead.has(route) || /^\/api\/v1\/files\/folders\/\d+$/.test(route) ||
      Boolean(session.test(route) && !session.exec(route)[1]) ||
      !request.search && (staticRead.has(route) || /^\/assets\/[A-Za-z0-9_.-]+$/.test(route));
  }
  if (method !== "POST" || request.search) return false;
  if (route === "/api/v1/auth/login") return data?.email === credential.email && data?.password === credential.password;
  if (route === "/api/v1/auth/refresh") return typeof data?.refreshToken === "string" && data.refreshToken.length > 0;
  if (route === "/api/v1/files/folders") return allowedNames.has(data?.name) && key.test(data?.requestKey);
  if (route === "/api/v1/uploads/session") return allowedFiles.has(data?.filename) && key.test(data?.requestKey);
  return Boolean(session.exec(route)?.[1]);
}
async function proveCleanSsd(transfers, root, expectedDevice) {
  const resolved=path.resolve(root);
  assert.equal(await fsp.realpath(resolved),resolved,"SSD root is not canonical");
  const rootStat=await fsp.stat(resolved,{bigint:true});
  assert.ok(rootStat.isDirectory());
  const device=expectedDevice??rootStat.dev;
  assert.equal(rootStat.dev,device,"SSD device changed");
  const visited=new Set();
  for(const item of transfers) {
    assert.equal(item.status,"completed","SSD session not completed");
    assert.equal(Number(item.chunkCount),0,"Nonzero durable chunk rows");
    const id=item.uploadId, at=item.tempPath;
    assert.ok(typeof at==="string"&&at.startsWith(resolved+path.sep)&&new RegExp("^"+UUID+"$").test(id)&&
      path.resolve(at)===at&&path.basename(at)===id&&!visited.has(at),"Invalid SSD owner path");
    visited.add(at);
    const parent=path.dirname(at);
    assert.equal(await fsp.realpath(parent),parent,"SSD session parent is not canonical");
    assert.equal((await fsp.stat(parent,{bigint:true})).dev,device,"SSD device changed");
    let handle;
    try {handle=await fsp.open(at,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);}
    catch(error) {if(error.code!=="ENOENT") throw error; continue;}
    try {
      const current=await handle.stat({bigint:true});
      assert.ok(current.isDirectory()&&current.dev===device,"SSD device changed");
      const pinned=await fsp.readdir("/proc/self/fd/"+handle.fd);
      assert.equal(pinned.length,0,"Residual SSD payload");
      const visible=await fsp.lstat(at,{bigint:true});
      assert.ok(visible.isDirectory()&&visible.ino===current.ino&&visible.dev===current.dev,"SSD directory changed");
    } finally {await handle.close();}
  }
  return visited.size;
}
module.exports = {inspectMountLayout, proveFolder, allowBrowserRequest, proveCleanSsd};
