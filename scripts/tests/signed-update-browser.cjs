'use strict';

// Browser acceptance only. Never provisions a host, fabricates a receipt,
// changes catalogue/key configuration or invokes an update API directly.
const { createTestFileCanary } = require('./signed-update-file-canary.cjs');
const fs = require('node:fs');
const dns = require('node:dns/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const BASE_COMMIT = '9f76b4b71fed2af1cb4ba562511b145e604424cf';
const BASE_RELEASE = '080cf8599c37f365d92114727494b8d39e75663afc95b1c579d6fc87812f3cbe';
const RELEASE_FIXTURE_COMMIT = '41281ad0b0289e4eaf5cfb5788381184cbbb402c';
const RELEASE_FIXTURE_MANIFEST = '4f50cc1d53d891418ad3698d1049d3c1c32800ee792a652d7de39c2b9b1a47ed';
const RELEASE_FIXTURE_TAG = 'v1.0.8';
const BASE_TREE = 'ae8dd797f713ea592d581f9ff169583cb7c88bc9';
const TEST_BASELINE_COMMIT = 'f153b5680e8be2b7f2ac13a3df7ed41c16e21f48';
const TEST_BASELINE_MANIFEST = '44aabd45654d76fa5ed127d0f62bd132a9890f2736866facf32165ed183b0ab1';
const REVIEWED_TARGET_COMMIT = 'd77aa8a85aec3b4d6adebf69f42dbdb475776351';
const REVIEWED_TARGET_TREE = 'a98170e9c2c55a455d43001058239685effcd3f9';
const TEST_PREVIOUS = 'b62f0832842c321249acf19d96471aee3cab6dbe';
const A_HEAD = '4c82517d0e2e7cb566e57339d7ea39aaf82fe7f9';
const B_HEAD = 'b226b2a18114a90fccd3a205ff71ecdb68456f98';
const PUBLISHED_B = '0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd';
const PUBLISHED_B_MANIFEST = '103108204a660d3613dfbf5e7aa90501483fabab78aeec7613e6171335bd94ea';
const MERGE_PROOF = 'homecloud-ui-update-merge-proof-v1';
const REFERENCE_A = '/var/lib/hc-rehearsal/reference-a';
const REFERENCE_PAIR = '/var/lib/hc-rehearsal/reference';
const API = '/api/v1';
const REQUEST = `${API}/updates/installations`;
const JOB = `${REQUEST}/current`;
const CHECK = `${API}/updates`;
const PROBE = '/usr/local/libexec/homecloud-ui-update-status';
const MARKER = '/run/homecloud-ui-update-acceptance.json';
const HISTORICAL_PERMIT = '/run/homecloud-ui-update-historical-install.json';
const NEXT_TEST_PERMIT = '/run/homecloud-ui-update-next-test-install.json';
const PRIOR_NEXT_TEST_COMMIT = '5988e1caa64cd10fd3fab05d884608e07dfdfef1';
const NEXT_TEST_COMMIT = 'f05424e927726cdde366f95d5255c167cfa7ddc3';
const PRIOR_NEXT_TEST_TREE = '0841dd669ca4191ccd63995df31ca37cbf609ae1';
const NEXT_TEST_TREE = 'da25e5ac5857c237ce3ebb358a52cf44889fbbb1';
const PRIOR_NEXT_TEST_PR_HEAD = 'eda9b4b822b54509c859db916bfea8c564223891';
const NEXT_TEST_PR_HEAD = '4e1278c796c05a4b1bae7c91ce8e738164da84b6';
const NEXT_TEST_MANIFEST = 'db7b39fc7b5ec927b6b3e1b96012d527d3b7a3925f262dbb585159b8e7396468';
const NEXT_TEST_PROOF = 'homecloud-ui-update-next-test-proof-v1';
const RELEASE_PERMIT = '/run/homecloud-ui-update-release-install.json';
const SHA = /^[a-f0-9]{40}$/;
const HASH = /^[a-f0-9]{64}$/;
// VALIDATION_REQUIRED is the worker's first receipt after accepting the request, not a refusal.
const WORKER_PROGRESS = new Set(['VALIDATION_REQUIRED','RUNNING']);
const TERMINAL_PHASES = {
  STOP: new Set(['PREPARATION','ROLLBACK']),
  MANUAL_RECOVERY_REQUIRED: new Set(['RECOVER','ROLLBACK','STALE_RUN']),
};
const TERMINAL_FAILURE = new Set(Object.keys(TERMINAL_PHASES));
const WORKER_REASONS = new Set([
  'DISCOVERY_UNAVAILABLE', 'CATALOG_INVALID', 'CANDIDATE_CHANGED',
  'DEPLOYMENT_INTEGRITY', 'INCOMPATIBLE_DEPLOYMENT', 'INCOMPATIBLE_MIGRATIONS',
  'BACKUP_FAILED', 'HEALTH_CHECK_FAILED', 'RECOVERY_REQUIRED', 'UPDATE_FAILED',
  'INSUFFICIENT_DISK_SPACE', 'RESOURCE_CHECK_FAILED', 'RESOURCE_TIME_BUDGET_EXCEEDED',
  'SSD_UPLOADS_BUSY', 'SSD_DRAIN_UNAVAILABLE',
]);

class AcceptanceError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function requireCheck(ok, code) { if (!ok) throw new AcceptanceError(code); }
function object(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function keys(v, allowed) { return object(v) && Object.keys(v).every(key => allowed.includes(key)); }

function fixtureDns(fixt) {
  requireCheck(typeof fixt === 'string' && /^[a-f0-9]{12}$/.test(fixt), 'INVALID_PLAN');
  return `hc-ui-update-${fixt}.example.test`;
}

function parseOrigin(url, mode, channel, fixtureId, releaseFixture = false) {
  const name = fixtureDns(fixtureId);
  requireCheck(['observe','install'].includes(mode) && ['release','test'].includes(channel), 'INVALID_PLAN');
  let origin;
  try { origin = new URL(url); } catch { throw new AcceptanceError('INVALID_ORIGIN'); }
  const oldLoopback = typeof url === 'string' && /^https?:\/\/127\.0\.0\.1(?::[1-9]\d{0,4})?$/.test(url);
  requireCheck(typeof url === 'string' &&
    ((channel === 'test' || releaseFixture) ? url === `https://${name}:8443` : oldLoopback &&
      (mode !== 'install' || origin.protocol === 'https:')), 'INVALID_ORIGIN');
  return origin;
}

async function fixtureBrowserArgs(plan, lookup = dns.lookup) {
  const origin = parseOrigin(plan.origin, plan.mode, plan.channel, plan.fixtureId, plan.releaseFixture);
  if (origin.hostname === '127.0.0.1') return [];
  let rows;
  try { rows = await lookup(origin.hostname,{ all:true, order:'verbatim' }); }
  catch { throw new AcceptanceError('UNSAFE_ORIGIN_ADDRESS'); }
  requireCheck(Array.isArray(rows) && rows.length > 0 &&
    rows.every(row => row?.family === 4 && row.address === '127.0.0.1'), 'UNSAFE_ORIGIN_ADDRESS');
  // Playwright's Node route.fetch checks the verified system resolution
  // separately. Chromium cannot use a different DNS path for this host.
  return [`--host-resolver-rules=MAP ${origin.hostname} 127.0.0.1`];
}

function validatePlan(raw) {
  requireCheck(keys(raw, ['mode', 'origin', 'fixtureId', 'channel', 'baseline', 'target', 'timeoutSeconds', 'sourceProof', 'historicalInstall', 'releaseFixture', 'nextTestFixture']), 'INVALID_PLAN');
  const { mode, fixtureId, channel, baseline, target = null, timeoutSeconds = 600, sourceProof = null, historicalInstall = false, releaseFixture = false, nextTestFixture = false } = raw;
  requireCheck(['observe', 'install'].includes(mode) && typeof fixtureId === 'string' && /^[a-f0-9]{12}$/.test(fixtureId) &&
    ['release', 'test'].includes(channel) && Number.isInteger(timeoutSeconds) && timeoutSeconds >= 30 && timeoutSeconds <= 900,
  'INVALID_PLAN');
  requireCheck(typeof historicalInstall === 'boolean' && (!historicalInstall || (mode === 'install' && channel === 'test')), 'INVALID_PLAN');
  requireCheck(typeof releaseFixture === 'boolean' && (!releaseFixture ||
    (mode === 'install' && channel === 'release' && raw.origin === 'https://' + fixtureDns(fixtureId) + ':8443')), 'INVALID_PLAN');
  requireCheck(typeof nextTestFixture === 'boolean' && (!nextTestFixture ||
    (mode === 'install' && channel === 'test' && !historicalInstall && !releaseFixture)), 'INVALID_PLAN');
  const origin = parseOrigin(raw.origin,mode,channel,fixtureId,releaseFixture).origin;
  const identity = value => keys(value, ['version', 'commit', 'manifestSha256']) &&
    typeof value.commit === 'string' && SHA.test(value.commit) &&
    typeof value.manifestSha256 === 'string' && HASH.test(value.manifestSha256) &&
    typeof value.version === 'string';
  if (channel === 'test') assertProofShape(sourceProof, proofRepository(mode, target), nextTestFixture);
  else requireCheck(sourceProof === null, 'INVALID_SOURCE_PROOF');
  requireCheck(identity(baseline) &&
    (channel === 'release'
      ? (releaseFixture ? baseline.commit === RELEASE_FIXTURE_COMMIT && baseline.version === RELEASE_FIXTURE_TAG && baseline.manifestSha256 === RELEASE_FIXTURE_MANIFEST : baseline.commit === BASE_COMMIT && baseline.version === 'v1.0.6' && baseline.manifestSha256 === BASE_RELEASE)
      : baseline.commit === TEST_BASELINE_COMMIT && baseline.version === `test-${TEST_BASELINE_COMMIT}` &&
        baseline.manifestSha256 === TEST_BASELINE_MANIFEST), 'INVALID_BASELINE');
  if (target !== null || mode === 'install') {
    requireCheck(identity(target) && target.commit !== baseline.commit && target.manifestSha256 !== baseline.manifestSha256 &&
      target.manifestSha256 !== BASE_RELEASE && (channel === 'test' ? target.version === `test-${target.commit}` :
        newerStable(target.version, releaseFixture ? 8 : 6)), 'INVALID_TARGET');
  }
  if (historicalInstall) requireCheck(exactPublishedB(target), 'INVALID_TARGET');
  if (nextTestFixture) requireCheck(target.commit === NEXT_TEST_COMMIT && target.manifestSha256 === NEXT_TEST_MANIFEST, 'INVALID_TARGET');
  return { mode, origin, fixtureId, channel, baseline, target, timeoutSeconds, sourceProof, historicalInstall, releaseFixture, nextTestFixture };
}

function proofRepository(mode, target) {
  return mode === 'observe' && target === null ? REFERENCE_A : REFERENCE_PAIR;
}

function assertProofShape(proof, expectedRepository, nextTest = false) {
  requireCheck(keys(proof, ['format', 'repository', 'reviewedTargetCommit', 'reviewedTargetTree']) &&
    proof.format === (nextTest ? NEXT_TEST_PROOF : MERGE_PROOF) && proof.repository === expectedRepository &&
    proof.reviewedTargetCommit === (nextTest ? NEXT_TEST_COMMIT : REVIEWED_TARGET_COMMIT) &&
    proof.reviewedTargetTree === (nextTest ? NEXT_TEST_TREE : REVIEWED_TARGET_TREE),
  'INVALID_SOURCE_PROOF');
}

function parseCommitObject(raw) {
  requireCheck(typeof raw === 'string', 'INVALID_COMMIT_OBJECT');
  const end = raw.indexOf('\n\n');
  requireCheck(end > 0, 'INVALID_COMMIT_OBJECT');
  const headers = raw.slice(0, end).split('\n');
  const tree = /^tree ([a-f0-9]{40})$/.exec(headers[0])?.[1];
  requireCheck(tree, 'INVALID_COMMIT_OBJECT');
  const parents = [];
  let i = 1;
  for (; i < headers.length && headers[i].startsWith('parent '); i++) {
    const parent = /^parent ([a-f0-9]{40})$/.exec(headers[i])?.[1];
    requireCheck(parent, 'INVALID_COMMIT_OBJECT');
    parents.push(parent);
  }
  const other = headers.slice(i);
  requireCheck(!other.some(h => /^(?:tree|parent)(?:\s|$)/.test(h)) &&
    other.filter(h => h.startsWith('author ')).length === 1 &&
    other.filter(h => h.startsWith('committer ')).length === 1, 'INVALID_COMMIT_OBJECT');
  return { tree, parents };
}

function gitCommitObject(repository, commit) {
  requireCheck(typeof commit === 'string' && SHA.test(commit) && path.isAbsolute(repository), 'INVALID_SOURCE_PROOF');
  try { requireCheck(fs.realpathSync(repository) === repository, 'INVALID_SOURCE_PROOF'); }
  catch { throw new AcceptanceError('INVALID_SOURCE_PROOF'); }
  const read = (...command) => {
    const result = spawnSync('/usr/bin/git', ['--no-pager', '-c', `safe.directory=${repository}`,
      `--git-dir=${repository}`, ...command], {
      env: { PATH: '/usr/bin:/bin', GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
      encoding: 'utf8', timeout: 5000, maxBuffer: 128 * 1024,
    });
    requireCheck(result.status === 0 && !result.error, 'SOURCE_PROOF_UNAVAILABLE');
    return result.stdout;
  };
  requireCheck(read('rev-parse', '--is-bare-repository') === 'true\n', 'INVALID_SOURCE_PROOF');
  requireCheck(read('cat-file', '-t', commit) === 'commit\n', 'INVALID_COMMIT_OBJECT');
  // Read the underlying object: rev-list --parents hides parents at a shallow boundary.
  return parseCommitObject(read('cat-file', '-p', commit));
}

function verifySourceProof(plan, resolve = gitCommitObject) {
  if (!plan.sourceProof) {
    requireCheck(plan.channel === 'release', 'INVALID_SOURCE_PROOF');
    return null;
  }
  const proof = plan.sourceProof;
  assertProofShape(proof, proofRepository(plan.mode, plan.target), plan.nextTestFixture);
  requireCheck(plan.channel === 'test' && plan.baseline?.commit === TEST_BASELINE_COMMIT &&
    plan.baseline.manifestSha256 === TEST_BASELINE_MANIFEST &&
    (plan.target ? SHA.test(plan.target.commit ?? '') : plan.mode === 'observe'), 'INVALID_SOURCE_PROOF');
  const read = commit => resolve(proof.repository, commit);
  const a = read(plan.baseline.commit);
  requireCheck(read(BASE_COMMIT).tree === BASE_TREE && a.tree === BASE_TREE, 'SOURCE_TREE_MISMATCH');
  const exactParents = (actual, expected) => Array.isArray(actual) && actual.length === expected.length &&
    actual.every((parent, i) => parent === expected[i]);
  requireCheck(exactParents(a.parents, [TEST_PREVIOUS, A_HEAD]), 'SOURCE_PARENTS_MISMATCH');
  const baselineProof = { format: 'homecloud-ui-update-verified-merge-proof-v1', releaseReferenceCommit: BASE_COMMIT,
    baselineCommit: plan.baseline.commit, baselineTree: a.tree, baselineParents: a.parents };
  if (!plan.target) return baselineProof;
  const b = read(plan.target.commit);
  if (plan.nextTestFixture) {
    const bridge = read(PUBLISHED_B);
    const prior = read(PRIOR_NEXT_TEST_COMMIT);
    requireCheck(plan.target.commit === NEXT_TEST_COMMIT && b.tree === NEXT_TEST_TREE &&
      bridge.tree === REVIEWED_TARGET_TREE && prior.tree === PRIOR_NEXT_TEST_TREE, 'SOURCE_TREE_MISMATCH');
    requireCheck(exactParents(bridge.parents, [TEST_BASELINE_COMMIT, B_HEAD]) &&
      exactParents(prior.parents, [PUBLISHED_B, PRIOR_NEXT_TEST_PR_HEAD]) &&
      exactParents(b.parents, [PRIOR_NEXT_TEST_COMMIT, NEXT_TEST_PR_HEAD]), 'SOURCE_PARENTS_MISMATCH');
    return { ...baselineProof, retiredBridge: PUBLISHED_B, targetCommit: plan.target.commit,
      targetTree: b.tree, targetParents: b.parents };
  }
  requireCheck(read(REVIEWED_TARGET_COMMIT).tree === REVIEWED_TARGET_TREE && b.tree === REVIEWED_TARGET_TREE,
    'SOURCE_TREE_MISMATCH');
  requireCheck(exactParents(b.parents, [plan.baseline.commit, B_HEAD]), 'SOURCE_PARENTS_MISMATCH');
  return { ...baselineProof, reviewedTargetCommit: REVIEWED_TARGET_COMMIT, targetCommit: plan.target.commit,
    targetTree: b.tree, targetParents: b.parents };
}

function newerStable(version, minimumPatch = 6) {
  const parts = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(version);
  if (!parts) return false;
  const [major, minor, patch] = parts.slice(1).map(Number);
  return major > 1 || (major === 1 && (minor > 0 || patch > minimumPatch));
}

function assertSource(plan, check, source = plan.baseline) {
  requireCheck(check?.channel === plan.channel && check.installed?.gitSha === source.commit &&
    check.installed?.version === source.version, 'WRONG_SOURCE');
}
function matchesOffer(item, id) {
  return item?.version === id.version && item.gitSha === id.commit && item.manifestSha256 === id.manifestSha256;
}
function matchesLock(lock, id, channel) {
  return lock?.repository === 'sv3t0v1k/homecloud' && lock.tag === id.version && lock.commit === id.commit &&
    lock.manifest_sha256 === id.manifestSha256 && (channel === 'test'
      ? lock.format === 'homecloud-test-bundle-v1' && lock.channel === 'test'
      : lock.format === 'homecloud-ci-candidate-v1' &&
        (lock.channel === undefined || lock.channel === 'release'));
}
function exactPublishedB(target) {
  return target?.commit === PUBLISHED_B && target.version === 'test-' + PUBLISHED_B &&
    target.manifestSha256 === PUBLISHED_B_MANIFEST;
}
function assertHistoricalReadiness(host, now) {
  requireCheck(host.receipt === null, 'QUEUE_NOT_IDLE');
  requireCheck(host.candidate.expiresAt * 1000 <= now + 305_000, 'WRONG_HOST_CANDIDATE');
}
function assertReady(plan, check, job, host, now = Date.now()) {
  assertSource(plan, check);
  requireCheck(check.status === 'available' && object(check.available), 'NO_VERIFIED_CANDIDATE');
  requireCheck(matchesOffer(check.available, plan.target), 'WRONG_CANDIDATE');
  requireCheck(job?.status === 'NO_JOB', 'QUEUE_NOT_IDLE');
  requireCheck(matchesLock(host.installed, plan.baseline, plan.channel), 'WRONG_HOST_SOURCE');
  const candidate = host.candidate;
  requireCheck(candidate?.format === 'homecloud-release-candidate-v1' && candidate.channel === plan.channel &&
    candidate.installedManifestSha256 === plan.baseline.manifestSha256 && candidate.status === 'available' &&
    Number.isSafeInteger(candidate.expiresAt) && candidate.expiresAt * 1000 > now &&
    matchesOffer(candidate.available, plan.target), 'WRONG_HOST_CANDIDATE');
  if (plan.historicalInstall) {
    requireCheck(plan.mode === 'install' && plan.channel === 'test' && exactPublishedB(plan.target), 'INVALID_TARGET');
    assertHistoricalReadiness(host, now);
  }
  if (plan.releaseFixture || plan.nextTestFixture) assertHistoricalReadiness(host, now);
}
function historicalOfferObserved(plan, check, job, host, now = Date.now()) {
  requireCheck(plan.mode === 'observe' && plan.channel === 'test' && exactPublishedB(plan.target), 'INVALID_TARGET');
  assertReady(plan, check, job, host, now);
  assertHistoricalReadiness(host, now);
  return 'PUBLISHED_B_OBSERVED';
}
function receiptInAttempt(plan, receipt, startedAt, now) {
  const date = receipt?.updatedAt;
  const time = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(date)
    ? Date.parse(date) : NaN;
  return receipt?.format === 'homecloud-update-status-v1' && receipt.manifestSha256 === plan.target.manifestSha256 &&
    time >= startedAt && time <= now + 5000;
}

function terminalWorkerFailure(plan, receipt, startedAt, now = Date.now()) {
  if (!receiptInAttempt(plan, receipt, startedAt, now) || !TERMINAL_FAILURE.has(receipt.status)) return null;
  return { status: receipt.status, phase: TERMINAL_PHASES[receipt.status].has(receipt.phase) ? receipt.phase : 'UNKNOWN',
    reasonCode: !Object.hasOwn(receipt,'reasonCode') ? 'NONE' : WORKER_REASONS.has(receipt.reasonCode) ? receipt.reasonCode : 'UNKNOWN' };
}

function matchesTerminal(plan, receipt, installed, startedAt, now = Date.now()) {
  return receiptInAttempt(plan, receipt, startedAt, now) && receipt.status === 'INSTALLED' && receipt.phase === 'COMPLETE' &&
    matchesLock(installed, plan.target, plan.channel);
}

function createSubmissionGate(expected) {
  let armed = false;
  let submissions = 0;
  let violations = 0;
  return {
    arm() {
      if (armed || submissions || violations || !HASH.test(expected ?? '')) return false;
      armed = true;
      return true;
    },
    allow(raw) {
      if (!armed || submissions || violations || raw !== JSON.stringify({ manifestSha256: expected })) { violations++; return false; }
      armed = false;
      submissions++;
      return true;
    },
    get submissions() { return submissions; },
    get violations() { return violations; },
  };
}

function submissionGateForPlan(plan) {
  // Observation cannot arm even if passed a valid signed target.
  return createSubmissionGate(plan.mode === 'install' ? plan.target?.manifestSha256 : null);
}

function readFixtureMarker(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    requireCheck(st.isFile() && st.uid === 0 && st.gid === 0 && (st.mode & 0o7777) === 0o444 &&
      st.nlink === 1 && st.size > 0 && st.size <= 1024, 'NOT_LAB_HOST');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
}

function verifyHistoricalPermit(plan, permit, bootId) {
  requireCheck(plan.historicalInstall === true && plan.mode === 'install' && plan.channel === 'test' &&
    keys(permit, ['format','fixtureId','bootId','source','sourceId','target','targetId']) &&
    permit.format === 'homecloud-ci-historical-install-v1' && permit.fixtureId === plan.fixtureId &&
    permit.bootId === bootId && permit.source === TEST_BASELINE_COMMIT && permit.sourceId === TEST_BASELINE_MANIFEST &&
    permit.target === PUBLISHED_B && permit.targetId === PUBLISHED_B_MANIFEST &&
    plan.baseline?.commit === permit.source && plan.baseline?.manifestSha256 === permit.sourceId &&
    exactPublishedB(plan.target), 'NOT_HISTORICAL_INSTALL_FIXTURE');
}

function verifyReleasePermit(plan, permit, bootId) {
  requireCheck(plan.releaseFixture === true && plan.mode === 'install' && plan.channel === 'release' &&
    plan.origin === 'https://' + fixtureDns(plan.fixtureId) + ':8443' && plan.sourceProof === null &&
    keys(permit, ['format','fixtureId','bootId','source','sourceId','target','targetId','targetTag']) &&
    permit.format === 'homecloud-ci-release-install-v1' && permit.fixtureId === plan.fixtureId &&
    permit.bootId === bootId && permit.source === RELEASE_FIXTURE_COMMIT && permit.sourceId === RELEASE_FIXTURE_MANIFEST &&
    plan.baseline?.commit === permit.source && plan.baseline?.manifestSha256 === permit.sourceId &&
    plan.target?.commit === permit.target && plan.target?.manifestSha256 === permit.targetId &&
    plan.target?.version === permit.targetTag && newerStable(permit.targetTag, 7), 'NOT_RELEASE_INSTALL_FIXTURE');
}

function verifyNextTestPermit(plan, permit, bootId) {
  requireCheck(plan.nextTestFixture === true && plan.mode === 'install' && plan.channel === 'test' &&
    keys(permit, ['format','fixtureId','bootId','source','sourceId','target','targetId']) &&
    permit.format === 'homecloud-ci-next-test-install-v1' && permit.fixtureId === plan.fixtureId &&
    permit.bootId === bootId && permit.source === TEST_BASELINE_COMMIT && permit.sourceId === TEST_BASELINE_MANIFEST &&
    permit.target === NEXT_TEST_COMMIT && permit.targetId === NEXT_TEST_MANIFEST &&
    plan.baseline?.commit === permit.source && plan.baseline?.manifestSha256 === permit.sourceId &&
    plan.target?.commit === permit.target && plan.target?.manifestSha256 === permit.targetId &&
    plan.target.version === 'test-' + NEXT_TEST_COMMIT, 'NOT_NEXT_TEST_FIXTURE');
}

function requireLabHost(plan) {
  requireCheck(process.platform === 'linux' && process.getuid() !== 0 &&
    os.hostname() === 'hc-ui-update-' + plan.fixtureId, 'NOT_LAB_HOST');
  const marker = readFixtureMarker(MARKER);
  const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  requireCheck(keys(marker, ['format', 'fixtureId', 'bootId', 'origin']) &&
    marker.format === (plan.releaseFixture ? 'homecloud-ci-release-disposable-v1' : 'homecloud-ui-update-disposable-v1') &&
    marker.fixtureId === plan.fixtureId &&
    marker.bootId === bootId && marker.origin === plan.origin, 'NOT_LAB_HOST');
  if (plan.historicalInstall || (plan.mode === 'install' && fs.existsSync(HISTORICAL_PERMIT))) {
    let permit;
    try { permit = readFixtureMarker(HISTORICAL_PERMIT); }
    catch { throw new AcceptanceError('NOT_HISTORICAL_INSTALL_FIXTURE'); }
    verifyHistoricalPermit(plan, permit, bootId);
  }
  if (plan.releaseFixture || (plan.mode === 'install' && fs.existsSync(RELEASE_PERMIT))) {
    let permit;
    try { permit = readFixtureMarker(RELEASE_PERMIT); }
    catch { throw new AcceptanceError('NOT_RELEASE_INSTALL_FIXTURE'); }
    verifyReleasePermit(plan, permit, bootId);
  }
  if (plan.nextTestFixture || (plan.mode === 'install' && fs.existsSync(NEXT_TEST_PERMIT))) {
    let permit;
    try { permit = readFixtureMarker(NEXT_TEST_PERMIT); }
    catch { throw new AcceptanceError('NOT_NEXT_TEST_FIXTURE'); }
    verifyNextTestPermit(plan, permit, bootId);
  }
  const probe = fs.lstatSync(PROBE);
  requireCheck(probe.isFile() && !probe.isSymbolicLink() && probe.uid === 0 && probe.gid === 0 &&
    (probe.mode & 0o7777) === 0o755 && fs.realpathSync(PROBE) === PROBE, 'UNSAFE_HOST_PROBE');
}
function hostState() {
  // The actual installer makes /var/lib/homecloud-update root:root 0750.
  // Do not open it up to the browser account or run a browser as root.
  const read = spawnSync('/usr/bin/sudo', ['-n', PROBE], {
    encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, timeout: 5000, maxBuffer: 8192,
  });
  requireCheck(read.status === 0, 'HOST_PROBE_UNAVAILABLE');
  const proof = JSON.parse(read.stdout);
  requireCheck(proof?.format === 'homecloud-ui-update-proof-v1' && object(proof.installed), 'UNSAFE_HOST_EVIDENCE');
  return proof;
}

function assertLabSource(plan) {
  requireLabHost(plan);
  requireCheck(matchesLock(hostState().installed, plan.baseline, plan.channel), 'WRONG_HOST_SOURCE');
}

async function waitForValue(fn, timeout, failure) {
  const end = Date.now() + timeout;
  do {
    const value = await fn();
    if (value) return value;
    await delay(250);
  } while (Date.now() < end);
  throw new AcceptanceError(failure);
}

async function envelope(response, status) {
  requireCheck(response.status() === status, 'UNEXPECTED_HTTP_STATUS');
  const value = await response.json();
  requireCheck(value?.success === true && object(value.data), 'INVALID_API_RESPONSE');
  return value.data;
}

async function relayLocalResponse(route) {
  // Playwright routing sees only the first URL in a redirect chain. Never
  // follow a redirect with credentials or let Chromium follow a second hop.
  let response;
  try {
    response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
    const status = response.status();
    if (status >= 300 && status < 400 && status !== 304) {
      await route.abort();
    } else {
      await route.fulfill({ response });
    }
  } catch {
    await route.abort().catch(() => undefined);
  } finally {
    await response?.dispose().catch(() => undefined);
  }
}

function needsFileCanary(plan) {
  return plan.mode === 'install' && (plan.channel === 'test' || plan.releaseFixture === true);
}

async function openUpdates(browser, plan, password, gate, report) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  // Network guard only: all permitted responses come from the actual
  // server. The relay never synthesizes or rewrites their status or body.
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== plan.origin) return route.abort();
    const method = request.method();
    if (method === 'GET' || method === 'HEAD') return relayLocalResponse(route);
    if (method === 'POST' && [`${API}/auth/login`, `${API}/auth/refresh`, `${API}/auth/browser/login`, `${API}/auth/browser/refresh`].includes(url.pathname) &&
        !url.search) return relayLocalResponse(route);
    if (url.pathname === REQUEST && method === 'POST' && gate.allow(url.search ? null : request.postData())) return relayLocalResponse(route);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const observed = {};
  page.on('response', async response => {
    const url = new URL(response.url());
    if (url.origin === plan.origin && url.pathname === JOB && response.request().method() === 'GET' && response.status() === 200) {
      try { observed.job = await envelope(response, 200); } catch { /* Readiness is still unproven. */ }
    }
  });
  report.phase = 'login';
  await page.goto(`${plan.origin}/login`, { waitUntil: 'domcontentloaded' });
  requireCheck(new URL(page.url()).origin === plan.origin, 'WRONG_ORIGIN');
  await page.getByLabel('Электронная почта', { exact: true }).fill(`hc-ui-update-${plan.fixtureId}@example.test`);
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  const fileProof = needsFileCanary(plan);
  const [login] = await Promise.all([
    fileProof ? page.waitForResponse(response => [`${plan.origin}${API}/auth/login`, `${plan.origin}${API}/auth/browser/login`].includes(response.url()) &&
      response.request().method() === 'POST' && response.status() === 200) : null,
    page.waitForURL(url=>url.origin===plan.origin&&['/files','/files/home'].includes(url.pathname), { waitUntil: 'domcontentloaded' }),
    page.getByRole('button', { name: 'Войти', exact: true }).click(),
  ]);
  const token = login ? (await envelope(login, 200)).accessToken : null;
  report.phase = 'open_updates';
  await page.getByRole('button', { name: /^Открыть аккаунт:/ }).click();
  const settings = page.getByRole('dialog', { name: 'Настройки HomeCloud' });
  await settings.getByRole('button', { name: 'Обновления', exact: true }).click();
  const section = settings.getByRole('region', { name: 'Обновления', exact: true });
  const [check] = await Promise.all([
    page.waitForResponse(response => response.url() === `${plan.origin}${CHECK}` && response.request().method() === 'GET'),
    section.getByRole('button', { name: 'Проверить снова', exact: true }).click(),
  ]);
  const result = await envelope(check, 200);
  await waitForValue(() => observed.job, 15000, 'JOB_UNAVAILABLE');
  return { context, page, section, result, observed, token };
}

async function verifyLabel(ui, plan, identity) {
  assertSource(plan, ui.result, identity);
  await ui.section.getByText(`Установленная версия: ${identity.version} (${identity.commit.slice(0, 7)}).`, { exact: true }).waitFor();
  await ui.section.getByText(`Канал: ${plan.channel}.`, { exact: true }).waitFor();
}

async function main() {
  let browser;
  let gate;
  const report = { result: 'FAILED', phase: 'validate_plan', submissions: 0, queueAcknowledged: false };
  try {
    requireCheck(process.argv.length === 3, 'INVALID_PLAN');
    const plan = validatePlan(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')));
    report.channel = plan.channel;
    report.mode = plan.mode;
    if (plan.historicalInstall) report.historicalInstall = true;
    if (plan.releaseFixture) report.releaseFixture = true;
    if (plan.nextTestFixture) report.nextTestFixture = true;
    const proof = verifySourceProof(plan);
    if (proof) report.verifiedSourceTrees = proof;
    if (plan.mode === 'install' || plan.channel === 'test') assertLabSource(plan);
    const args = await fixtureBrowserArgs(plan);
    const password = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
    requireCheck(Buffer.byteLength(password) >= 12 && Buffer.byteLength(password) <= 72 && !/[\r\n]/.test(password), 'INVALID_FIXTURE_PASSWORD');
    report.phase = 'launch_browser';
    const { chromium } = require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE || 'playwright');
    const executablePath = process.env.HOMECLOUD_CHROMIUM_BIN;
    browser = await chromium.launch({ args, headless: true, chromiumSandbox: plan.mode === 'install' || plan.channel === 'test',
      ...(executablePath ? { executablePath } : {}) });
    gate = submissionGateForPlan(plan);
    const ui = await openUpdates(browser, plan, password, gate, report);
    report.phase = 'source_verified';
    await verifyLabel(ui, plan, plan.baseline);
    report.baseline = plan.baseline.commit;
    requireCheck(['available', 'current', 'check_unavailable'].includes(ui.result.status), 'INVALID_API_RESPONSE');
    report.discovery = ui.result.status;
    const jobStatus = ui.observed.job.status;
    requireCheck(['NO_JOB', 'DISABLED', 'UNKNOWN_REQUIRES_REVIEW', 'QUEUED', 'INSTALLED', ...WORKER_PROGRESS, ...TERMINAL_FAILURE].includes(jobStatus), 'INVALID_API_RESPONSE');
    report.initialJob = jobStatus;
    if (ui.result.status === 'check_unavailable') {
      await ui.section.getByText('Проверка сейчас недоступна. Наличие обновления неизвестно.', { exact: true }).waitFor();
    } else if (ui.result.status === 'current') {
      await ui.section.getByText('Новой проверенной сборки нет.', { exact: true }).waitFor();
    }
    if (plan.mode === 'observe') {
      if (plan.channel === 'test' && plan.target) {
        report.phase = 'observe_published_b';
        historicalOfferObserved(plan, ui.result, ui.observed.job, hostState());
        await ui.section.getByRole('button', { name: `Установить ${plan.target.version}`, exact: true }).waitFor();
        requireCheck(gate.submissions === 0 && gate.violations === 0, 'UNEXPECTED_SUBMISSION');
        report.result = historicalOfferObserved(plan, ui.result, ui.observed.job, hostState());
        report.target = plan.target.commit;
        report.manifestSha256 = plan.target.manifestSha256;
        return;
      }
      if (ui.result.status !== 'available' || ui.observed.job.status !== 'NO_JOB') {
        requireCheck(await ui.section.getByRole('button', { name: /^Установить / }).count() === 0, 'UNEXPECTED_INSTALL_CONTROL');
      }
      requireCheck(gate.submissions === 0 && gate.violations === 0, 'UNEXPECTED_SUBMISSION');
      report.result = 'PRECHECK_ONLY';
      process.exitCode = 77; // No completed signed update, not a passing acceptance result.
      return;
    }

    report.phase = 'candidate_and_queue';
    assertReady(plan, ui.result, ui.observed.job, hostState());
    let original;
    if (needsFileCanary(plan)) {
      report.phase = 'file_canary_source';
      original = await createTestFileCanary(plan, ui.token).seedOriginal();
    }
    report.phase = 'candidate_and_queue';
    assertReady(plan, ui.result, ui.observed.job, hostState());
    await ui.section.getByRole('button', { name: `Установить ${plan.target.version}`, exact: true }).click();
    const confirmation = ui.section.getByRole('group', { name: 'Подтверждение установки', exact: true });
    await confirmation.waitFor();
    requireCheck(gate.submissions === 0 && gate.violations === 0, 'UNEXPECTED_SUBMISSION');
    assertReady(plan, ui.result, ui.observed.job, hostState());
    requireCheck(gate.arm(), 'UNEXPECTED_SUBMISSION');
    report.phase = 'confirm_once';
    const startedAt = Date.now();
    const [post] = await Promise.all([
      ui.page.waitForResponse(response => response.url() === `${plan.origin}${REQUEST}` && response.request().method() === 'POST'),
      confirmation.getByRole('button', { name: 'Подтвердить установку', exact: true }).click(),
    ]);
    report.submissions = gate.submissions;
    const queued = await envelope(post, 202);
    requireCheck(queued.status === 'QUEUED' && queued.manifestSha256 === plan.target.manifestSha256, 'REQUEST_NOT_QUEUED');
    report.queueAcknowledged = true;
    requireCheck(gate.submissions === 1 && gate.violations === 0, 'UNEXPECTED_SUBMISSION');
    report.phase = 'await_host_terminal';
    let lastProbe = 0;
    let lastWorkerProgress = null;
    try {
      await waitForValue(() => {
        if (Date.now() - lastProbe < 3000) return false;
        lastProbe = Date.now();
        const { receipt, installed } = hostState();
        const failure = terminalWorkerFailure(plan, receipt, startedAt, lastProbe);
        if (failure) {
          report.workerFailure = failure;
          throw new AcceptanceError('HOST_REFUSED_UPDATE');
        }
        if (receiptInAttempt(plan, receipt, startedAt, lastProbe) && WORKER_PROGRESS.has(receipt.status)) {
          lastWorkerProgress = receipt.status;
        }
        return matchesTerminal(plan, receipt, installed, startedAt, lastProbe);
      }, plan.timeoutSeconds * 1000, 'TERMINAL_NOT_PROVEN');
    } catch (error) {
      if (error instanceof AcceptanceError && error.code === 'TERMINAL_NOT_PROVEN' && lastWorkerProgress) {
        throw new AcceptanceError(lastWorkerProgress === 'VALIDATION_REQUIRED' ? 'LAST_WORKER_VALIDATION' : 'LAST_WORKER_RUNNING');
      }
      throw error;
    }
    requireCheck(gate.submissions === 1 && gate.violations === 0, 'UNEXPECTED_SUBMISSION');
    await ui.context.close();

    report.phase = 'fresh_browser_after_update';
    const readOnly = createSubmissionGate(null);
    const updated = await openUpdates(browser, plan, password, readOnly, report);
    await verifyLabel(updated, plan, plan.target);
    requireCheck(readOnly.violations === 0 && matchesLock(hostState().installed, plan.target, plan.channel), 'WRONG_HOST_TARGET');
    if (needsFileCanary(plan)) {
      report.phase = 'file_canary_target';
      report.files = await createTestFileCanary(plan, updated.token).verifyAfterUpdate(original);
      requireCheck(readOnly.violations === 0 && matchesLock(hostState().installed, plan.target, plan.channel), 'WRONG_HOST_TARGET');
    }
    report.phase = 'complete';
    report.result = 'INSTALLED_UI';
    report.target = plan.target.commit;
    report.manifestSha256 = plan.target.manifestSha256;
  } catch (error) {
    // Browser errors may include form contents. Never output them or a trace.
    report.error = report.phase === 'file_canary_source' ? 'FILE_CANARY_SOURCE_FAILED'
      : report.phase === 'file_canary_target' ? 'FILE_CANARY_TARGET_FAILED'
      : error instanceof AcceptanceError ? error.code : 'RUNNER_ERROR';
    if (report.error === 'NO_VERIFIED_CANDIDATE') {
      report.result = 'NOT_RUN';
      process.exitCode = 77;
    } else {
      process.exitCode = 1;
    }
  } finally {
    report.submissions = gate?.submissions ?? 0;
    if (report.submissions && report.result !== 'INSTALLED_UI') report.nextStep = 'CHECK_HOST_BEFORE_RETRY';
    await browser?.close().catch(() => undefined);
    process.stdout.write(JSON.stringify(report) + '\n');
  }
}

module.exports = { BASE_COMMIT, BASE_RELEASE, validatePlan, assertSource, assertReady, matchesTerminal,
  createSubmissionGate, relayLocalResponse, verifySourceProof, parseCommitObject, gitCommitObject, assertLabSource, fixtureBrowserArgs,
  historicalOfferObserved, submissionGateForPlan, verifyHistoricalPermit, verifyReleasePermit, verifyNextTestPermit, terminalWorkerFailure };
if (require.main === module) void main();
