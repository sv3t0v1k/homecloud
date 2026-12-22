'use strict';

// Real loopback request/response transport for the test helper. The stub implements
// only the stock product API contract; it is not evidence of HomeCloud startup or an update.
const assert = require('node:assert/strict');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const test = require('node:test');
const { createTestFileCanary } = require('./signed-update-file-canary.cjs');

const plan = Object.freeze({ mode: 'install', channel: 'test', fixtureId: '0123456789ab',
  origin: 'https://hc-ui-update-0123456789ab.example.test:8443' });
const access = { A: 'synthetic.A.fixture', B: 'synthetic.B.fixture' };
const sessions = { A: '11111111-1111-4111-8111-111111111111', B: '22222222-2222-4222-8222-222222222222' };
const oldName = 'hc-ui-update-0123456789ab-before.bin';
const newName = 'hc-ui-update-0123456789ab-after.bin';
const email = 'hc-ui-update-0123456789ab@example.test';
const sourceSize = Buffer.byteLength('HomeCloud signed rehearsal before 0123456789ab\n') + 8;
const limit = 65536;

async function fixture(t, fault, fixturePlan = plan) {
  const events = [];
  const unexpected = [];
  const files = new Map();
  const uploads = new Map();
  let otherHits = 0;
  let quota = fault === 'nonfresh-owner' ? 100000 : 0;
  const used = () => [...files.values()].reduce((sum, file) => sum + file.bytes.length, 0);
  const me = who => ({ id: who === 'B' && fault === 'wrong-target-owner' ? 38 : 37,
    email: fault === 'foreign-owner' ? 'someone-else@example.test' : email, role: 'ADMIN', isActive: true,
    storageQuota: String(who === 'B' && fault === 'lost-quota' ? 0 : quota), storageUsed: String(used()),
    capabilities: { manageUsers: true } });
  const server = http.createServer(async (req, res) => {
    const who = req.headers.authorization === 'Bearer ' + access.A ? 'A'
      : req.headers.authorization === 'Bearer ' + access.B ? 'B' : null;
    function json(status, data) {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: status < 300, data }));
    }
    function bytes(payload) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(payload);
    }
    try {
      if (req.url === '/should-not-follow') { otherHits++; return json(200, {}); }
      assert.ok(who, 'API must use the authenticated fixture owner for each generation');
      const parts = [];
      for await (const part of req) parts.push(part);
      const input = Buffer.concat(parts);
      const address = req.url;
      events.push(`${who} ${req.method} ${address}`);
      if (req.method === 'GET' && address === '/api/v1/users/me') return json(200, me(who));
      if (req.method === 'PATCH' && address === '/api/v1/admin/users/37') {
        assert.equal(who, 'A');
        assert.equal(quota, 0);
        assert.equal(used(), 0);
        assert.deepEqual(JSON.parse(input), { storageQuota: '65536' });
        quota = limit;
        return json(200, { ...me(who), fileCount: 0, folderCount: 0 });
      }
      if (req.method === 'GET' && address === '/api/v1/uploads/limits') {
        return json(200, { storageMode: fault === 'legacy' ? 'legacy' : 'ssd', wholeSha256Required: true,
          effectiveMaxFileBytes: quota - used(), maxChunkBytes: 1024, maxChunks: 100 });
      }
      if (req.method === 'POST' && address === '/api/v1/uploads/session') {
        assert.ok(!uploads.has(who), 'never create twice for one operation');
        const body = JSON.parse(input);
        assert.equal(body.filename, who === 'A' ? oldName : newName);
        assert.ok(body.totalSize > 0 && body.totalSize <= 512);
        assert.equal(body.chunkSize, body.totalSize);
        assert.equal(body.parentId, undefined);
        assert.match(body.expectedSha256, /^[a-f0-9]{64}$/);
        if (quota - used() < body.totalSize) return json(400, {});
        uploads.set(who, body);
        const uploadId = fault === 'unsafe-session' ? 'not-an-uuid' : sessions[who];
        return json(201, { uploadId, filename: body.filename, chunkSize: body.chunkSize,
          totalSize: body.totalSize, totalChunks: 1, uploadedSize: 0, parentId: null });
      }
      if (req.method === 'POST' && address === `/api/v1/uploads/session/${sessions[who]}/chunk`) {
        const expected = uploads.get(who);
        const mime = req.headers['content-type'];
        assert.match(mime, /^multipart\/form-data; boundary=/);
        const boundary = mime.split('boundary=')[1];
        assert.ok(input.includes(Buffer.from('name="chunkIndex"\r\n\r\n0')));
        const fileAt = input.indexOf(Buffer.from('filename="part.bin"'));
        assert.ok(fileAt > 0);
        const payloadAt = input.indexOf(Buffer.from('\r\n\r\n'), fileAt) + 4;
        const payload = input.subarray(payloadAt, input.indexOf(Buffer.from('\r\n--' + boundary), payloadAt));
        assert.equal(payload.length, expected.totalSize);
        assert.equal(createHash('sha256').update(payload).digest('hex'), expected.expectedSha256);
        expected.bytes = payload;
        return json(200, { uploadId: sessions[who], uploadedSize: payload.length, totalChunks: 1 });
      }
      if (req.method === 'POST' && address === `/api/v1/uploads/session/${sessions[who]}/complete`) {
        if (fault === 'new-complete' && who === 'B') return json(503, {});
        const upload = uploads.get(who);
        assert.ok(upload.bytes, 'complete only follows an accepted chunk');
        const meta = { id: who === 'A' ? 71 : 93, name: upload.filename, size: String(upload.bytes.length), parentId: null, isDeleted: false };
        files.set(meta.id, { meta, bytes: upload.bytes });
        return json(200, meta);
      }
      const download = /^\/api\/v1\/files\/(\d+)\/download$/.exec(address);
      if (req.method === 'GET' && download) {
        const id = Number(download[1]);
        if (id === 2147483647) return fault === 'missing-accepted' ? bytes(Buffer.from('unrelated')) : json(404, {});
        const file = files.get(id);
        if (!file) return json(404, {});
        if (who === 'B' && id === 71 && fault === 'old-redirect') {
          return res.writeHead(307, { location: '/should-not-follow' }).end();
        }
        if (who === 'B' && id === 71 && fault === 'old-bytes') {
          const corrupt = Buffer.from(file.bytes);
          corrupt[0] ^= 1;
          return bytes(corrupt);
        }
        return bytes(file.bytes);
      }
      const meta = /^\/api\/v1\/files\/(\d+)$/.exec(address);
      if (req.method === 'GET' && meta) {
        const file = files.get(Number(meta[1]));
        return file ? json(200, file.meta) : json(404, {});
      }
      throw new Error('test harness called an unexpected product endpoint');
    } catch (error) {
      unexpected.push(error);
      return json(500, {});
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const request = (url, options) => {
    const exact = new URL(url);
    assert.equal(exact.origin, fixturePlan.origin);
    assert.equal(options.redirect, 'error');
    return fetch(`http://127.0.0.1:${server.address().port}${exact.pathname}${exact.search}`, options);
  };
  return { a: createTestFileCanary(fixturePlan, access.A, request), b: createTestFileCanary(fixturePlan, access.B, request),
    events, unexpected, files, sinkHits: () => otherHits };
}

const sequence = [
  'A GET /api/v1/users/me', 'A PATCH /api/v1/admin/users/37',
  'A GET /api/v1/uploads/limits', 'A POST /api/v1/uploads/session',
  'A POST /api/v1/uploads/session/11111111-1111-4111-8111-111111111111/chunk',
  'A POST /api/v1/uploads/session/11111111-1111-4111-8111-111111111111/complete',
  'A GET /api/v1/files/71', 'A GET /api/v1/files/71/download', 'A GET /api/v1/users/me',
  'B GET /api/v1/users/me', 'B GET /api/v1/files/71', 'B GET /api/v1/files/71/download', 'B GET /api/v1/files/2147483647/download',
  'B GET /api/v1/uploads/limits', 'B POST /api/v1/uploads/session',
  'B POST /api/v1/uploads/session/22222222-2222-4222-8222-222222222222/chunk',
  'B POST /api/v1/uploads/session/22222222-2222-4222-8222-222222222222/complete',
  'B GET /api/v1/files/93', 'B GET /api/v1/files/93/download', 'B GET /api/v1/users/me',
];

test('one original is committed and readback on A, then reread and a distinct upload verified on B', async t => {
  const f = await fixture(t);
  const original = await f.a.seedOriginal();
  assert.deepEqual(original, { id: 71, ownerId: 37 });
  assert.equal(f.files.get(71).bytes.length, sourceSize);
  assert.equal(await f.b.verifyAfterUpdate(original), 'STOCK_FILE_CONTINUITY_VERIFIED');
  assert.deepEqual(f.events, sequence);
  assert.deepEqual(f.unexpected, []);
  assert.notDeepEqual(f.files.get(71).bytes, f.files.get(93).bytes);
});

test('a same-sized damaged old file stops before any B upload', async t => {
  const f = await fixture(t, 'old-bytes');
  const original = await f.a.seedOriginal();
  await assert.rejects(() => f.b.verifyAfterUpdate(original), { code: 'FILE_CANARY_BYTES' });
  assert.deepEqual(f.events, sequence.slice(0, 12));
  assert.deepEqual(f.unexpected, []);
});

test('an accepted missing file or redirect never becomes positive data proof', async t => {
  const bad = await fixture(t, 'missing-accepted');
  const original = await bad.a.seedOriginal();
  await assert.rejects(() => bad.b.verifyAfterUpdate(original), { code: 'FILE_CANARY_MISSING_ACCEPTED' });
  assert.deepEqual(bad.events, sequence.slice(0, 13));
  const redirect = await fixture(t, 'old-redirect');
  const next = await redirect.a.seedOriginal();
  await assert.rejects(() => redirect.b.verifyAfterUpdate(next), { code: 'FILE_CANARY_TRANSPORT' });
  assert.deepEqual(redirect.events, sequence.slice(0, 12));
  assert.equal(redirect.sinkHits(), 0);
});

test('unsafe session ids and missing signed SSD mode cannot cause additional writes', async t => {
  const legacy = await fixture(t, 'legacy');
  await assert.rejects(() => legacy.a.seedOriginal(), { code: 'FILE_CANARY_LIMITS' });
  assert.deepEqual(legacy.events, sequence.slice(0, 3));
  const badSession = await fixture(t, 'unsafe-session');
  await assert.rejects(() => badSession.a.seedOriginal(), { code: 'FILE_CANARY_SESSION' });
  assert.deepEqual(badSession.events, sequence.slice(0, 4));
});

test('a rejected new complete is not a pass and is never retried', async t => {
  const f = await fixture(t, 'new-complete');
  const original = await f.a.seedOriginal();
  await assert.rejects(() => f.b.verifyAfterUpdate(original), { code: 'FILE_CANARY_COMPLETE' });
  assert.deepEqual(f.events, sequence.slice(0, 17));
  assert.equal(f.files.size, 1);
});

test('a foreign or nonfresh source cannot receive a quota patch and B never repairs lost quota', async t => {
  for (const fault of ['foreign-owner', 'nonfresh-owner']) {
    const source = await fixture(t, fault);
    await assert.rejects(() => source.a.seedOriginal(), { code: 'FILE_CANARY_SOURCE_OWNER' });
    assert.deepEqual(source.events, ['A GET /api/v1/users/me']);
  }
  for (const fault of ['lost-quota', 'wrong-target-owner']) {
    const changed = await fixture(t, fault);
    const original = await changed.a.seedOriginal();
    await assert.rejects(() => changed.b.verifyAfterUpdate(original), { code: 'FILE_CANARY_TARGET_OWNER' });
    assert.deepEqual(changed.events, sequence.slice(0, 10));
  }
});

test('explicit RELEASE fixture requires the same authenticated stock file proof', async t => {
  const f = await fixture(t, undefined, { ...plan, channel:'release', releaseFixture:true });
  const original = await f.a.seedOriginal();
  assert.equal(await f.b.verifyAfterUpdate(original), 'STOCK_FILE_CONTINUITY_VERIFIED');
  assert.deepEqual(f.events, sequence);
  assert.deepEqual(f.unexpected, []);
});

test('ungated RELEASE, read-only and foreign-origin clients cannot be created', () => {
  for (const unsafe of [{ ...plan, channel: 'release' }, { ...plan, mode: 'observe' },
    { ...plan, channel:'release', releaseFixture:true, origin:'https://127.0.0.1:8443' },
    { ...plan, origin: 'https://127.0.0.1:8443' }, { ...plan, origin: plan.origin + '/files' },
    { ...plan, fixtureId: '0123456789ab.example.test' }]) {
    assert.throws(() => createTestFileCanary(unsafe, access.A, () => assert.fail('transport was reached')),
      { code: 'FILE_CANARY_SCOPE' });
  }
});
