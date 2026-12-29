/* Synthetic NFSv4.2 fixture only. Run capless as UID 1001/GID 65533. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const root = '/external-libraries-rw/resumeqa/export';
const native = require(process.argv[2]);
assert.equal(process.getuid(), 1001);
assert.equal(process.getgid(), 65533);
assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^CapEff:\s+0+$/m);
const r = native.openRoot(root);
const stage = native.openEntry(r, '.homecloud-nfs-staging', true);
const target = native.openEntry(r, 'inbox', true);
const name = 'hc-0123456789abcdef0123456789abcdef';
const foreignName = 'hc-abcdef0123456789abcdef0123456789';
const size = 8 * 1024 ** 2 + 17;
const close = fd => fs.closeSync(fd);
let source = native.createStage(stage, name);
let foreign = native.createStage(stage, foreignName);
try {
  const initial = native.snapshot(source);
  const foreignSnapshot = native.snapshot(foreign);
  // One cannot mutate a normal directory or different stage by presenting a
  // valid service-owned FD. Never allow the preallocator to truncate/grow it.
  assert.throws(() => native.allocateCapture(target, name, source, size));
  assert.throws(() => native.allocateCapture(stage, foreignName, source, size));
  assert.throws(() => native.allocateCapture(stage, name, source, Number.MAX_SAFE_INTEGER));
  assert.equal(native.snapshot(source).size, '0');
  assert.equal(native.snapshot(foreign).size, '0');
  assert.equal(native.allocateCapture(stage, name, source, size), undefined);
  assert.equal(native.snapshot(source).size, String(size));
  assert.equal(native.allocateCapture(stage, name, source, size), undefined); // lost allocation ACK
  assert.throws(() => native.allocateCapture(stage, name, source, size + 1));
  const good = Buffer.alloc(8 * 1024 ** 2, 0x37);
  assert.throws(() => native.writeCapturePart(stage, name, source, size, 1, good));
  assert.throws(() => native.writeCapturePart(stage, name, source, size, 0, good.subarray(0, 17)));
  assert.throws(() => native.writeCapturePart(stage, name, foreign, size, 0, good));
  native.writeCapturePart(stage, name, source, size, 0, good);
  native.writeCapturePart(stage, name, source, size, 0, good); // durable retry
  close(source); source = -1;
  const reopened = native.openCaptureStage(stage, name, initial.handleType, initial.handle);
  try {
    assert.throws(() => native.openCaptureStage(stage, name, foreignSnapshot.handleType, foreignSnapshot.handle));
    const tail = Buffer.alloc(17, 0x21);
    native.writeCapturePart(stage, name, reopened, size, good.length, tail);
    assert.deepEqual(fs.readFileSync(root + '/.homecloud-nfs-staging/' + name), Buffer.concat([good, tail]));
    assert.throws(() => native.writeCapturePart(stage, name, reopened, size, size, tail));
    assert.throws(() => native.cancelCaptureStage(stage, foreignName, reopened));
    assert.equal(native.linkFile(reopened, target, 'created.bin'), 'linked');
    assert.throws(() => native.cancelCaptureStage(stage, name, reopened)); // nlink2 is a publication, not cancellable
    const published = native.openEntry(target, 'created.bin', false);
    try { native.unlinkOwnStage(stage, name, reopened, published); }
    finally { close(published); }
    // Linux NFS may silly-rename the open stage after unlink. Just like
    // reconcileAppendDetailed, close all old file descriptors first.
    const names = fs.readdirSync(root + '/.homecloud-nfs-staging');
    console.log('OPEN_STAGE_AFTER_UNLINK', names.filter(n => n.startsWith('.nfs')).length);
  } finally { close(reopened); }
  fs.fsyncSync(stage);
  const final = native.openEntry(target, 'created.bin', false);
  try { assert.equal(native.snapshot(final).nlink, 1); } finally { close(final); }
  assert.deepEqual(fs.readFileSync(root + '/inbox/created.bin'), Buffer.concat([good, Buffer.alloc(17, 0x21)]));
  assert.throws(() => native.openCaptureStage(stage, name, initial.handleType, initial.handle));
  native.cancelCaptureStage(stage, foreignName, foreign);
  close(foreign); foreign = -1; fs.fsyncSync(stage);
  assert.deepEqual(fs.readdirSync(root + '/.homecloud-nfs-staging'), []);
} finally {
  for (const fd of [source, foreign, stage, target, r]) { if (fd >= 0) { try { close(fd); } catch {} } }
}
console.log('NFS_RESUMABLE_NATIVE_PASS');
