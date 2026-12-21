'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BASE_COMMIT, BASE_RELEASE, validatePlan, assertSource, assertReady,
  matchesTerminal, createSubmissionGate, relayLocalResponse, verifySourceProof,
} = require('./signed-update-browser.cjs');

const target = { version: 'v1.0.7', commit: 'a'.repeat(40), manifestSha256: 'b'.repeat(64) };
const baseline = { version: 'v1.0.6', commit: BASE_COMMIT, manifestSha256: BASE_RELEASE };
const plan = {
  mode: 'install', origin: 'https://127.0.0.1:18443', channel: 'release',
  fixtureId: '0123456789ab', baseline, target,
};
const check = {
  channel: 'release', status: 'available',
  installed: { version: baseline.version, gitSha: baseline.commit },
  available: { version: target.version, gitSha: target.commit, manifestSha256: target.manifestSha256 },
};
const now = Date.parse('2026-12-20T12:00:00Z');
const lock = (value) => ({
  format: 'homecloud-ci-candidate-v1', tag: value.version,
  commit: value.commit, manifest_sha256: value.manifestSha256, repository: 'sv3t0v1k/homecloud',
});
const host = {
  installed: lock(baseline),
  candidate: { format: 'homecloud-release-candidate-v1', channel: 'release', status: 'available',
    installedManifestSha256: baseline.manifestSha256, expiresAt: now / 1000 + 60,
    available: { ...check.available } },
};
const fails = (fn, code) => assert.throws(fn, { code });

test('requires a literal loopback origin and strict HTTPS for an update', () => {
  assert.equal(validatePlan(plan).origin, plan.origin);
  assert.equal(validatePlan({ ...plan, mode: 'observe', origin: 'http://127.0.0.1:8080', target: null }).mode, 'observe');
  for (const origin of ['http://127.0.0.1:18443', 'https://localhost:18443',
    'https://127.1:18443', 'https://127.0.0.1:18443/api', 'https://127.0.0.1@192.0.2.5',
    'https://127.0.0.1:18443?origin=example.test', 'https://127.0.0.2:18443']) {
    fails(() => validatePlan({ ...plan, origin }), 'INVALID_ORIGIN');
  }
});

test('starts at exact public v1.0.6; TEST never reuses a release identity', () => {
  fails(() => validatePlan({ ...plan, baseline: { ...baseline, commit: 'c'.repeat(40) } }), 'INVALID_BASELINE');
  fails(() => validatePlan({ ...plan, baseline: { ...baseline, manifestSha256: 'c'.repeat(64) } }), 'INVALID_BASELINE');
  fails(() => validatePlan({ ...plan, channel: 'test' }), 'INVALID_BASELINE');
  fails(() => validatePlan({ ...plan, target: { ...target, version: 'v1.0.5' } }), 'INVALID_TARGET');
  fails(() => validatePlan({ ...plan, target: { ...target, manifestSha256: BASE_RELEASE } }), 'INVALID_TARGET');
  fails(() => validatePlan({ ...plan, target: null }), 'INVALID_TARGET');
  assert.equal(validatePlan({ ...plan, channel: 'test', baseline: { ...baseline, version: 'test-' + BASE_COMMIT, manifestSha256: 'd'.repeat(64) },
    target: { ...target, version: 'test-' + target.commit } }).channel, 'test');
});

test('requires the real check to report the original exact source', () => {
  assert.doesNotThrow(() => assertSource(plan, check));
  fails(() => assertSource(plan, { ...check, channel: 'test' }), 'WRONG_SOURCE');
  fails(() => assertSource(plan, { ...check, installed: { ...check.installed, gitSha: 'b'.repeat(40) } }), 'WRONG_SOURCE');
});

test('requires exact authorized candidate, idle job and fresh same-channel host evidence', () => {
  assert.doesNotThrow(() => assertReady(plan, check, { status: 'NO_JOB' }, host, now));
  fails(() => assertReady(plan, { ...check, status: 'check_unavailable', available: null }, { status: 'NO_JOB' }, host, now), 'NO_VERIFIED_CANDIDATE');
  fails(() => assertReady(plan, { ...check, available: { ...check.available, gitSha: 'c'.repeat(40) } }, { status: 'NO_JOB' }, host, now), 'WRONG_CANDIDATE');
  fails(() => assertReady(plan, check, { status: 'QUEUED' }, host, now), 'QUEUE_NOT_IDLE');
  fails(() => assertReady(plan, check, { status: 'NO_JOB' }, { ...host, installed: lock(target) }, now), 'WRONG_HOST_SOURCE');
  for (const candidate of [{ ...host.candidate, channel: 'test' }, { ...host.candidate, expiresAt: now / 1000 },
    { ...host.candidate, installedManifestSha256: 'f'.repeat(64) }, { ...host.candidate, available: { ...check.available, manifestSha256: 'd'.repeat(64) } }]) {
    fails(() => assertReady(plan, check, { status: 'NO_JOB' }, { ...host, candidate }, now), 'WRONG_HOST_CANDIDATE');
  }
});

test('browser submission gate allows only one exact manifest after explicit confirmation', () => {
  const gate = createSubmissionGate(target.manifestSha256);
  const body = JSON.stringify({ manifestSha256: target.manifestSha256 });
  assert.equal(gate.allow(body), false);
  assert.equal(gate.arm(), false, 'a premature request prevents subsequent admission');
  const armed = createSubmissionGate(target.manifestSha256);
  assert.equal(armed.arm(), true);
  assert.equal(armed.allow(JSON.stringify({ manifestSha256: target.manifestSha256, url: 'untrusted' })), false);
  assert.equal(armed.allow(body), false);
  const good = createSubmissionGate(target.manifestSha256);
  assert.equal(good.arm(), true);
  assert.equal(good.allow(body), true);
  assert.equal(good.allow(body), false);
  assert.equal(good.submissions, 1);
  assert.equal(good.violations, 1);
});

test('does not call stale, incomplete, foreign or mismatched installation a success', () => {
  const terminal = { format: 'homecloud-update-status-v1', status: 'INSTALLED', phase: 'COMPLETE',
    manifestSha256: target.manifestSha256, updatedAt: new Date(now + 6000).toISOString() };
  assert.equal(matchesTerminal(plan, terminal, lock(target), now), true);
  for (const receipt of [{ ...terminal, updatedAt: new Date(now - 6000).toISOString() },
    { ...terminal, status: 'QUEUED' }, { ...terminal, phase: 'SMOKE' },
    { ...terminal, manifestSha256: BASE_RELEASE }]) {
    assert.equal(matchesTerminal(plan, receipt, lock(target), now), false);
  }
  assert.equal(matchesTerminal(plan, terminal, lock(baseline), now), false);
});

test('relays only original nonredirect responses from permitted local requests', async () => {
  for (const status of [200, 307, 308]) {
    const response = { status: () => status, dispose: async () => { events.push('dispose'); } };
    const events = [];
    const route = {
      fetch: async (options) => { assert.deepEqual(options, { maxRedirects: 0, maxRetries: 0 }); events.push('fetch'); return response; },
      fulfill: async (options) => { assert.deepEqual(options, { response }); events.push('actual-response'); },
      abort: async () => { events.push('abort'); },
    };
    await relayLocalResponse(route);
    assert.deepEqual(events, ['fetch', status === 200 ? 'actual-response' : 'abort', 'dispose']);
  }
});

test('admits a TEST rehearsal alias only with independent matching full Git trees', () => {
  const baseTree = 'ae8dd797f713ea592d581f9ff169583cb7c88bc9';
  const review = '27868b50ac4c9694a22744b16d03ce5d6f15e016';
  const targetTree = 'c4a6e44001694316c2ebb0dfbdb72426f040c5bb';
  const a = '4c82517d0e2e7cb566e57339d7ea39aaf82fe7f9';
  const b = '79af2f59f99102e0f010549311fd93d67426b4cc';
  const rehearsal = { ...plan, channel: 'test',
    baseline: { commit: a, version: 'test-' + a, manifestSha256: 'e'.repeat(64) },
    target: { commit: b, version: 'test-' + b, manifestSha256: 'f'.repeat(64) },
  };
  fails(() => validatePlan(rehearsal), 'INVALID_BASELINE');
  const sourceProof = { format: 'homecloud-ui-update-source-proof-v1', repository: '/tmp/test-readonly-repository',
    reviewedTargetCommit: review, reviewedTargetTree: targetTree };
  fails(() => validatePlan({ ...plan, sourceProof }), 'INVALID_SOURCE_PROOF');
  fails(() => validatePlan({ ...rehearsal, sourceProof: { ...sourceProof, repository: '../project' } }), 'INVALID_SOURCE_PROOF');
  fails(() => validatePlan({ ...rehearsal, target: null, sourceProof }), 'INVALID_SOURCE_PROOF');
  const proofPlan = validatePlan({ ...rehearsal, sourceProof });
  const actualTrees = { [BASE_COMMIT]: baseTree, [a]: baseTree, [review]: targetTree, [b]: targetTree };
  const proof = verifySourceProof(proofPlan, (repo, commit) => {
    assert.equal(repo, sourceProof.repository);
    return actualTrees[commit];
  });
  assert.deepEqual(proof, { format: 'homecloud-ui-update-verified-source-trees-v1',
    releaseReferenceCommit: BASE_COMMIT, baselineCommit: a, baselineTree: baseTree,
    reviewedTargetCommit: review, targetCommit: b, targetTree });
  for (const id of [BASE_COMMIT, a, review, b]) {
    fails(() => verifySourceProof(proofPlan, (_repo, commit) => commit === id ? 'd'.repeat(40) : actualTrees[commit]), 'SOURCE_TREE_MISMATCH');
  }
  assert.equal(verifySourceProof(validatePlan(plan)), null);
});
