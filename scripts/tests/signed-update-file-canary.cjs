'use strict';

// Only the common stock owner-file API, called by the signed TEST browser runner
// after it has verified the disposable host and the appropriate installed lock.
const { createHash } = require('node:crypto');
const API = '/api/v1';
const MISSING_ID = 2147483647;
const FIXTURE_QUOTA_BYTES = 65536;
const JSON_LIMIT = 16384;
const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PASS = 'STOCK_FILE_CONTINUITY_VERIFIED';

class FileCanaryError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function need(ok, code) { if (!ok) throw new FileCanaryError(code); }
function idOf(value) { return Number.isInteger(value) && value > 0 && value < MISSING_ID; }
function sameSize(value, size) { return value === size || value === String(size); }
function plain(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

async function readBounded(response, limit, code) {
  need(response.body, code);
  let length = 0;
  const chunks = [];
  try {
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      need(length <= limit, code);
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof FileCanaryError) throw error;
    throw new FileCanaryError(code);
  }
  return Buffer.concat(chunks, length);
}

function createTestFileCanary(plan, token, fetcher = globalThis.fetch) {
  const { mode, channel, fixtureId, origin } = plan;
  // The runner authenticates the root-owned boot permit before using this branch.
  need(mode === 'install' && typeof fixtureId === 'string' && /^[a-f0-9]{12}$/.test(fixtureId) &&
    (channel === 'test' || (channel === 'release' && plan.releaseFixture === true)) &&
    origin === 'https://hc-ui-update-' + fixtureId + '.example.test:8443', 'FILE_CANARY_SCOPE');
  need(typeof token === 'string' && token.length <= 4096 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token), 'FILE_CANARY_AUTH');
  const deadline = AbortSignal.timeout(45_000);
  const email = `hc-ui-update-${fixtureId}@example.test`;

  // Callers cannot supply a URL, method, file name, or payload. These are isolated
  // synthetic fixture writes. Browser routing and its update-confirmation gate
  // remain untouched. This native client never follows a redirect or retries.
  async function send(method, path, expected, code, body, json = false) {
    const headers = { Authorization: `Bearer ${token}` };
    if (json) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetcher(`${origin}${API}${path}`, {
        method,
        headers, body: json ? JSON.stringify(body) : body,
        redirect: 'error', cache: 'no-store', credentials: 'omit', signal: deadline,
      });
    } catch { throw new FileCanaryError('FILE_CANARY_TRANSPORT'); }
    if (response.status !== expected) {
      await response.body?.cancel().catch(() => undefined);
      throw new FileCanaryError(code);
    }
    return response;
  }

  async function data(method, path, expected, code, body, json) {
    const response = await send(method, path, expected, code, body, json);
    const raw = await readBounded(response, JSON_LIMIT, code);
    let parsed;
    try { parsed = JSON.parse(raw.toString('utf8')); } catch { throw new FileCanaryError(code); }
    need(parsed?.success === true && plain(parsed.data), code);
    return parsed.data;
  }

  function fixture(kind) {
    const name = `hc-ui-update-${fixtureId}-${kind}.bin`;
    const bytes = Buffer.concat([Buffer.from(`HomeCloud signed rehearsal ${kind} ${fixtureId}\n`),
      Buffer.from([0, 17, 127, 128, 254, 255, 13, 10])]);
    return { name, bytes };
  }

  function checkFile(file, expected, id, code) {
    need(idOf(file.id) && file.id === id && file.name === expected.name && file.parentId === null &&
      file.isDeleted === false && sameSize(file.size, expected.bytes.length), code);
  }

  function checkOwner(owner, code) {
    need(idOf(owner.id) && owner.email === email && owner.role === 'ADMIN' && owner.isActive === true, code);
  }

  async function readOwner(expectedQuota, expectedUsage, code, expectedOwnerId) {
    const owner = await data('GET', '/users/me', 200, code);
    checkOwner(owner, code);
    need(owner.capabilities?.manageUsers === true && sameSize(owner.storageQuota, expectedQuota) &&
      sameSize(owner.storageUsed, expectedUsage) && (expectedOwnerId === undefined || owner.id === expectedOwnerId), code);
    return owner.id;
  }

  async function provisionFreshOwner() {
    // Stock bootstrap initializes quota/usage at zero. This app-level API is
    // used once, only on the exact newly authenticated NEW fixture owner.
    const ownerId = await readOwner(0, 0, 'FILE_CANARY_SOURCE_OWNER');
    const quota = await data('PATCH', `/admin/users/${ownerId}`, 200, 'FILE_CANARY_QUOTA', {
      storageQuota: String(FIXTURE_QUOTA_BYTES),
    }, true);
    checkOwner(quota, 'FILE_CANARY_QUOTA');
    need(quota.id === ownerId && sameSize(quota.storageQuota, FIXTURE_QUOTA_BYTES) &&
      sameSize(quota.storageUsed, 0) && quota.fileCount === 0 && quota.folderCount === 0, 'FILE_CANARY_QUOTA');
    return ownerId;
  }

  async function upload(expected) {
    const { name, bytes } = expected;
    const limits = await data('GET', '/uploads/limits', 200, 'FILE_CANARY_LIMITS');
    need(limits.storageMode === 'ssd' && limits.wholeSha256Required === true &&
      ['effectiveMaxFileBytes', 'maxChunkBytes'].every(key => Number.isSafeInteger(limits[key]) && limits[key] >= bytes.length) &&
      Number.isSafeInteger(limits.maxChunks) && limits.maxChunks >= 1, 'FILE_CANARY_LIMITS');
    const session = await data('POST', '/uploads/session', 201, 'FILE_CANARY_SESSION', {
      filename: name, totalSize: bytes.length, chunkSize: bytes.length,
      expectedSha256: createHash('sha256').update(bytes).digest('hex'),
    }, true);
    need(typeof session.uploadId === 'string' && SESSION_ID.test(session.uploadId) && session.filename === name &&
      session.parentId === null && session.totalChunks === 1 && sameSize(session.totalSize, bytes.length) &&
      sameSize(session.chunkSize, bytes.length) && sameSize(session.uploadedSize, 0), 'FILE_CANARY_SESSION');
    const form = new FormData();
    form.set('chunkIndex', '0');
    form.set('chunk', new Blob([bytes], { type: 'application/octet-stream' }), 'part.bin');
    const sent = await data('POST', `/uploads/session/${session.uploadId}/chunk`, 200, 'FILE_CANARY_CHUNK', form);
    need(sent.uploadId === session.uploadId && sent.totalChunks === 1 && sameSize(sent.uploadedSize, bytes.length), 'FILE_CANARY_CHUNK');
    const complete = await data('POST', `/uploads/session/${session.uploadId}/complete`, 200, 'FILE_CANARY_COMPLETE');
    checkFile(complete, expected, complete.id, 'FILE_CANARY_COMPLETE');
    return complete.id;
  }

  async function verify(id, expected) {
    need(idOf(id), 'FILE_CANARY_FILE_ID');
    const file = await data('GET', `/files/${id}`, 200, 'FILE_CANARY_METADATA');
    checkFile(file, expected, id, 'FILE_CANARY_METADATA');
    const response = await send('GET', `/files/${id}/download`, 200, 'FILE_CANARY_DOWNLOAD');
    const actual = await readBounded(response, expected.bytes.length, 'FILE_CANARY_BYTES');
    need(actual.equals(expected.bytes), 'FILE_CANARY_BYTES');
  }

  return {
    async seedOriginal() {
      const ownerId = await provisionFreshOwner();
      const before = fixture('before');
      const id = await upload(before);
      await verify(id, before);
      await readOwner(FIXTURE_QUOTA_BYTES, before.bytes.length, 'FILE_CANARY_SOURCE_OWNER', ownerId);
      return Object.freeze({ id, ownerId });
    },
    async verifyAfterUpdate(original) {
      need(plain(original) && idOf(original.id) && idOf(original.ownerId), 'FILE_CANARY_FILE_ID');
      const before = fixture('before');
      await readOwner(FIXTURE_QUOTA_BYTES, before.bytes.length, 'FILE_CANARY_TARGET_OWNER', original.ownerId);
      await verify(original.id, before);
      const missing = await send('GET', `/files/${MISSING_ID}/download`, 404, 'FILE_CANARY_MISSING_ACCEPTED');
      await missing.body?.cancel().catch(() => undefined);
      const after = fixture('after');
      const id = await upload(after);
      need(id !== original.id, 'FILE_CANARY_FILE_ID');
      await verify(id, after);
      await readOwner(FIXTURE_QUOTA_BYTES, before.bytes.length + after.bytes.length, 'FILE_CANARY_TARGET_OWNER', original.ownerId);
      return PASS;
    },
  };
}

module.exports = { createTestFileCanary };
