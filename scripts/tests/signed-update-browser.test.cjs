'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  BASE_COMMIT, BASE_RELEASE, validatePlan, assertSource, assertReady,
  matchesTerminal, createSubmissionGate, relayLocalResponse, verifySourceProof, parseCommitObject, gitCommitObject, fixtureBrowserArgs,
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
  fails(() => validatePlan({ ...plan, channel: 'test' }), 'INVALID_ORIGIN');
  fails(() => validatePlan({ ...plan, target: { ...target, version: 'v1.0.5' } }), 'INVALID_TARGET');
  fails(() => validatePlan({ ...plan, target: { ...target, manifestSha256: BASE_RELEASE } }), 'INVALID_TARGET');
  fails(() => validatePlan({ ...plan, target: null }), 'INVALID_TARGET');
  fails(() => validatePlan({ ...plan, channel: 'test', origin: fixtureOrigin, baseline: { ...baseline, version: 'test-' + BASE_COMMIT, manifestSha256: 'd'.repeat(64) },
    target: { ...target, version: 'test-' + target.commit } }), 'INVALID_SOURCE_PROOF');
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

const TEST_PREVIOUS = 'b62f0832842c321249acf19d96471aee3cab6dbe';
const A_HEAD = '4c82517d0e2e7cb566e57339d7ea39aaf82fe7f9';
const B_HEAD = 'b226b2a18114a90fccd3a205ff71ecdb68456f98';
const MERGE_A = 'f153b5680e8be2b7f2ac13a3df7ed41c16e21f48';
const TEST_A_MANIFEST = '44aabd45654d76fa5ed127d0f62bd132a9890f2736866facf32165ed183b0ab1';
const MERGE_B = 'b4'.repeat(20);
const BASE_TREE = 'ae8dd797f713ea592d581f9ff169583cb7c88bc9';
const REVIEW_COMMIT = 'd77aa8a85aec3b4d6adebf69f42dbdb475776351';
const REVIEW_TREE = 'a98170e9c2c55a455d43001058239685effcd3f9';
const sourceProof = { format: 'homecloud-ui-update-merge-proof-v1', repository: '/var/lib/hc-rehearsal/reference',
  reviewedTargetCommit: REVIEW_COMMIT, reviewedTargetTree: REVIEW_TREE };
const domain = 'hc-ui-update-'+plan.fixtureId+'.example.test';
const fixtureOrigin = 'https://'+domain+':8443';
const rehearsal = { ...plan, origin: fixtureOrigin, channel: 'test', sourceProof,
  baseline: { commit: MERGE_A, version: 'test-' + MERGE_A, manifestSha256: TEST_A_MANIFEST },
  target: { commit: MERGE_B, version: 'test-' + MERGE_B, manifestSha256: 'f'.repeat(64) },
};
const actualObjects = {
  [BASE_COMMIT]: { tree: BASE_TREE, parents: [] },
  [MERGE_A]: { tree: BASE_TREE, parents: [TEST_PREVIOUS, A_HEAD] },
  [REVIEW_COMMIT]: { tree: REVIEW_TREE, parents: [] },
  [MERGE_B]: { tree: REVIEW_TREE, parents: [MERGE_A, B_HEAD] },
};

test('TEST refuses unsigned aliases and admits only the pinned merge-proof shape and signed identities', () => {
  for (const bad of [null, { ...sourceProof, format: 'homecloud-ui-update-source-proof-v1' },
    { ...sourceProof, repository: '../project' }, { ...sourceProof, repository: '/tmp/../project' },
    { ...sourceProof, repository: '/tmp/project' },
    { ...sourceProof, reviewedTargetCommit: 'a'.repeat(40) }, { ...sourceProof, reviewedTargetTree: 'a'.repeat(40) }]) {
    fails(() => validatePlan({ ...rehearsal, sourceProof: bad }), 'INVALID_SOURCE_PROOF');
  }
  fails(() => validatePlan({ ...plan, sourceProof }), 'INVALID_SOURCE_PROOF');
  fails(() => validatePlan({ ...rehearsal, target: null }), 'INVALID_TARGET');
  for (const baseline of [{ ...rehearsal.baseline, manifestSha256: BASE_RELEASE },
    { ...rehearsal.baseline, manifestSha256: 'a'.repeat(64) },
    { ...rehearsal.baseline, commit: A_HEAD, version: 'test-' + A_HEAD }]) {
    fails(() => validatePlan({ ...rehearsal, baseline }), 'INVALID_BASELINE');
  }
  fails(() => validatePlan({ ...rehearsal, mode: 'observe', origin: 'http://127.0.0.1:18443', target: null }), 'INVALID_ORIGIN');
  assert.equal(verifySourceProof(validatePlan(plan)), null);
});

test('TEST authentic merges are linked by ordered raw parents and exact v1.0.6/reviewed trees', () => {
  const proofPlan = validatePlan(rehearsal);
  const proof = verifySourceProof(proofPlan, (repo, commit) => {
    assert.equal(repo, sourceProof.repository);
    return actualObjects[commit];
  });
  assert.deepEqual(proof, { format: 'homecloud-ui-update-verified-merge-proof-v1',
    releaseReferenceCommit: BASE_COMMIT, baselineCommit: MERGE_A, baselineTree: BASE_TREE,
    baselineParents: [TEST_PREVIOUS, A_HEAD], reviewedTargetCommit: REVIEW_COMMIT,
    targetCommit: MERGE_B, targetTree: REVIEW_TREE, targetParents: [MERGE_A, B_HEAD] });
  for (const id of [BASE_COMMIT, MERGE_A, REVIEW_COMMIT, MERGE_B]) {
    fails(() => verifySourceProof(proofPlan, (_repo, commit) => ({
      ...actualObjects[commit], tree: commit === id ? 'd'.repeat(40) : actualObjects[commit].tree,
    })), 'SOURCE_TREE_MISMATCH');
  }
  for (const [id, parents] of [[MERGE_A, [A_HEAD, TEST_PREVIOUS]], [MERGE_A, [TEST_PREVIOUS]],
    [MERGE_A, [TEST_PREVIOUS, A_HEAD, 'a'.repeat(40)]], [MERGE_A, ['a'.repeat(40), A_HEAD]],
    [MERGE_B, [A_HEAD, B_HEAD]], [MERGE_B, [MERGE_A, 'b'.repeat(40)]]]) {
    fails(() => verifySourceProof(proofPlan, (_repo, commit) => ({
      ...actualObjects[commit], parents: commit === id ? parents : actualObjects[commit].parents,
    })), 'SOURCE_PARENTS_MISMATCH');
  }
});

test('read-only TEST source observation verifies the actual A merge before B exists', () => {
  const proof = { ...sourceProof, repository: '/var/lib/hc-rehearsal/reference-a' };
  const observed = validatePlan({ ...rehearsal, sourceProof: proof, mode: 'observe', target: null });
  fails(() => validatePlan({ ...rehearsal, mode: 'observe', target: null }), 'INVALID_SOURCE_PROOF');
  fails(() => validatePlan({ ...rehearsal, sourceProof: proof }), 'INVALID_SOURCE_PROOF');
  const read = (repo, commit) => {
    assert.equal(repo, proof.repository);
    assert.ok([MERGE_A, BASE_COMMIT].includes(commit));
    return actualObjects[commit];
  };
  assert.deepEqual(verifySourceProof(observed, read), { format: 'homecloud-ui-update-verified-merge-proof-v1',
    releaseReferenceCommit: BASE_COMMIT, baselineCommit: MERGE_A, baselineTree: BASE_TREE,
    baselineParents: [TEST_PREVIOUS, A_HEAD] });
  fails(() => assertSource(observed, { channel: 'test', installed: { version: 'test-' + A_HEAD, gitSha: A_HEAD } }), 'WRONG_SOURCE');
  assert.doesNotThrow(() => assertSource(observed, { channel: 'test', installed: { version: 'test-' + MERGE_A, gitSha: MERGE_A } }));
});

test('commit object parser ignores signed continuations and message text, rejects bad parent headers', () => {
  const user = 'Example <fixture@example.test> 1800000000 +0000';
  const rest = `author ${user}\ncommitter ${user}\ngpgsig synthetic\n parent ${B_HEAD}\n\nparent ${B_HEAD}\n`;
  const raw = `tree ${BASE_TREE}\nparent ${TEST_PREVIOUS}\nparent ${A_HEAD}\n${rest}`;
  assert.deepEqual(parseCommitObject(raw), { tree: BASE_TREE, parents: [TEST_PREVIOUS, A_HEAD] });
  for (const bad of [raw.replace(`parent ${A_HEAD}`, 'parent deadbeef'),
    raw.replace(`committer ${user}`, `parent ${A_HEAD}`), raw.replace(`author ${user}`, `tree ${BASE_TREE}`), 'blob']) {
    fails(() => parseCommitObject(bad), 'INVALID_COMMIT_OBJECT');
  }
});

test('git cat-file verifies raw ordered parents even for shallow commit; noncommit rejected', t => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hc-merge-proof-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (args, input) => execFileSync('/usr/bin/git', ['-C', repo, ...args], { input, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' } }).trim();
  git(['init', '--quiet', '--bare', '--object-format=sha1']);
  const tree = git(['mktree'], '');
  const one = git(['commit-tree', tree, '-m', 'fixture 1']);
  const two = git(['commit-tree', tree, '-m', 'fixture 2']);
  const merge = git(['commit-tree', tree, '-p', one, '-p', two, '-m', 'merge fixture']);
  fs.writeFileSync(path.join(repo, 'shallow'), `${merge}\n`, { flag: 'wx' });
  assert.equal(git(['rev-list', '--parents', '-1', merge]), merge);
  assert.deepEqual(gitCommitObject(repo, merge), { tree, parents: [one, two] });
  fails(() => gitCommitObject(repo, tree), 'INVALID_COMMIT_OBJECT');
});

test('TEST binds its exact reserved HTTPS DNS name to this fixture id and fixed port', () => {
  assert.equal(validatePlan(rehearsal).origin, fixtureOrigin);
  for (const origin of [plan.origin, 'http://'+domain+':8443', fixtureOrigin+'/', fixtureOrigin+'?x=1',
    'https://'+domain+':18443', 'https://'+domain+'.external.test:8443',
    'https://'+domain.toUpperCase()+':8443', 'https://other.example.test:8443']) {
    fails(() => validatePlan({ ...rehearsal, origin }), 'INVALID_ORIGIN');
  }
  fails(() => validatePlan({ ...rehearsal, fixtureId: ['0123456789ab'] }), 'INVALID_PLAN');
  const releaseDns = {...plan,origin:'https://'+domain+':18443'};
  fails(() => validatePlan(releaseDns),'INVALID_ORIGIN');
});

test('both browser paths require the real resolver to return only IPv4 loopback', async () => {
  const validated=validatePlan(rehearsal);
  const once=async (name,options) => {
    assert.equal(name,domain);
    assert.deepEqual(options,{all:true,order:'verbatim'});
    return [{address:'127.0.0.1',family:4}];
  };
  assert.deepEqual(await fixtureBrowserArgs(validated,once),['--host-resolver-rules=MAP '+domain+' 127.0.0.1']);
  for (const rows of [[],[{address:'::1',family:6}],[{address:'127.0.0.2',family:4}],
    [{address:'127.0.0.1',family:4},{address:'198.18.0.1',family:4}]]) {
    await assert.rejects(() => fixtureBrowserArgs(validated,async () => rows),{code:'UNSAFE_ORIGIN_ADDRESS'});
  }
  await assert.rejects(() => fixtureBrowserArgs({...validated,origin:plan.origin},once),{code:'INVALID_ORIGIN'});
  assert.deepEqual(await fixtureBrowserArgs(validatePlan(plan),once),[]);
});

test('already-published TEST observation cannot arm and binds the exact approved offered target', () => {
  const { historicalOfferObserved, submissionGateForPlan } = require('./signed-update-browser.cjs');
  const a = {version:'test-f153b5680e8be2b7f2ac13a3df7ed41c16e21f48',commit:'f153b5680e8be2b7f2ac13a3df7ed41c16e21f48',manifestSha256:'44aabd45654d76fa5ed127d0f62bd132a9890f2736866facf32165ed183b0ab1'};
  const b = {version:'test-0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd',commit:'0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd',manifestSha256:'103108204a660d3613dfbf5e7aa90501483fabab78aeec7613e6171335bd94ea'};
  const observe = {mode:'observe',channel:'test',baseline:a,target:b};
  const state = {channel:'test',status:'available',installed:{version:a.version,gitSha:a.commit},
    available:{version:b.version,gitSha:b.commit,manifestSha256:b.manifestSha256}};
  const host = {installed:{...lock(a),format:'homecloud-test-bundle-v1',channel:'test'},receipt:null,
    candidate:{format:'homecloud-release-candidate-v1',channel:'test',installedManifestSha256:a.manifestSha256,
      status:'available',available:state.available,expiresAt:Math.floor(now/1000)+60}};
  assert.equal(submissionGateForPlan(observe).arm(), false);
  assert.equal(submissionGateForPlan({ ...observe, mode:'install' }).arm(), true);
  const offer = historicalOfferObserved(observe,state,{status:'NO_JOB'},host,now);
  assert.equal(offer,'PUBLISHED_B_OBSERVED');
  assert.throws(() => historicalOfferObserved({...observe,mode:'install'},state,{status:'NO_JOB'},host,now));
  assert.throws(() => historicalOfferObserved({...observe,target:{...b,manifestSha256:'f'.repeat(64)}},state,{status:'NO_JOB'},host,now));
  assert.throws(() => historicalOfferObserved(observe,state,{status:'RUNNING'},host,now));
  assert.throws(() => historicalOfferObserved(observe,state,{status:'NO_JOB'},{...host,receipt:{}},now));
  assert.throws(() => historicalOfferObserved(observe,state,{status:'NO_JOB'},{...host,candidate:{...host.candidate,expiresAt:Math.floor(now/1000)+500}},now));
});

test('historical install plan pins exact TEST pair and cannot arm any other offer', () => {
  const { submissionGateForPlan } = require('./signed-update-browser.cjs');
  const b = {version:'test-0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd',commit:'0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd',
    manifestSha256:'103108204a660d3613dfbf5e7aa90501483fabab78aeec7613e6171335bd94ea'};
  const published = { ...rehearsal, historicalInstall:true, target:b };
  const accepted = validatePlan(published);
  assert.equal(accepted.historicalInstall, true);
  const gate = submissionGateForPlan(accepted);
  const body = JSON.stringify({ manifestSha256:b.manifestSha256 });
  assert.equal(gate.arm(),true);
  assert.equal(gate.allow(body),true);
  assert.equal(gate.allow(body),false);
  assert.equal(gate.arm(),false);
  assert.equal(gate.submissions,1);
  fails(() => validatePlan({...published, target:rehearsal.target}),'INVALID_TARGET');
  fails(() => validatePlan({...published, target:{...b,manifestSha256:'f'.repeat(64)}}),'INVALID_TARGET');
  fails(() => validatePlan({...published, baseline:{...rehearsal.baseline,manifestSha256:'a'.repeat(64)}}),'INVALID_BASELINE');
  fails(() => validatePlan({...published, mode:'observe'}),'INVALID_PLAN');
  fails(() => validatePlan({...plan,historicalInstall:true}),'INVALID_PLAN');
  assert.equal(submissionGateForPlan(validatePlan({...published,mode:'observe',historicalInstall:false})).arm(),false);
});

test('historical confirmation refuses a stale or competing native receipt even if the UI is idle', () => {
  const b = {version:'test-0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd',commit:'0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd',
    manifestSha256:'103108204a660d3613dfbf5e7aa90501483fabab78aeec7613e6171335bd94ea'};
  const published = validatePlan({...rehearsal,historicalInstall:true,target:b});
  const a=published.baseline;
  const check={channel:'test',status:'available',installed:{version:a.version,gitSha:a.commit},
    available:{version:b.version,gitSha:b.commit,manifestSha256:b.manifestSha256}};
  const native={installed:{...lock(a),format:'homecloud-test-bundle-v1',channel:'test'},receipt:null,
    candidate:{format:'homecloud-release-candidate-v1',channel:'test',installedManifestSha256:a.manifestSha256,
      status:'available',available:check.available,expiresAt:Math.floor(now/1000)+60}};
  assert.doesNotThrow(() => assertReady(published,check,{status:'NO_JOB'},native,now));
  fails(() => assertReady(published,check,{status:'NO_JOB'},{...native,receipt:{}},now),'QUEUE_NOT_IDLE');
  fails(() => assertReady(published,check,{status:'NO_JOB'},{...native,candidate:{...native.candidate,
    expiresAt:Math.floor(now/1000)+400}},now),'WRONG_HOST_CANDIDATE');
});

test('historical boot permit cannot authorize another boot, wrong hashes or a generic install', () => {
  const { verifyHistoricalPermit } = require('./signed-update-browser.cjs');
  const b = {version:'test-0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd',commit:'0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd',
    manifestSha256:'103108204a660d3613dfbf5e7aa90501483fabab78aeec7613e6171335bd94ea'};
  const published=validatePlan({...rehearsal,historicalInstall:true,target:b});
  const boot='01234567-89ab-cdef-0123-456789abcdef';
  const permit={format:'homecloud-ci-historical-install-v1',fixtureId:published.fixtureId,bootId:boot,
    source:MERGE_A,sourceId:TEST_A_MANIFEST,target:b.commit,targetId:b.manifestSha256};
  assert.doesNotThrow(() => verifyHistoricalPermit(published,permit,boot));
  for (const changed of [{...permit,fixtureId:'a'.repeat(12)},{...permit,bootId:'invalid'},
    {...permit,targetId:'a'.repeat(64)},{...permit,extra:true}]) {
    fails(() => verifyHistoricalPermit(published,changed,boot),'NOT_HISTORICAL_INSTALL_FIXTURE');
  }
  fails(() => verifyHistoricalPermit({...published,historicalInstall:false},permit,boot),'NOT_HISTORICAL_INSTALL_FIXTURE');
});

test('stock validation and running receipts are not terminal worker refusals', () => {
  const { terminalWorkerFailure } = require('./signed-update-browser.cjs');
  const end = now + 8000;
  const receipt = (status,phase,overrides={}) => ({format:'homecloud-update-status-v1',
    status,phase,manifestSha256:target.manifestSha256,updatedAt:new Date(now+1000).toISOString(),...overrides});
  const progression = [receipt('VALIDATION_REQUIRED',null),receipt('RUNNING','STAGE_DEPLOYMENT'),receipt('INSTALLED','COMPLETE')];
  assert.deepEqual(progression.map(r=>terminalWorkerFailure(plan,r,now,end)),[null,null,null]);
  assert.deepEqual(progression.map(r=>matchesTerminal(plan,r,lock(target),now,end)),[false,false,true]);
  const staleRecovery=receipt('MANUAL_RECOVERY_REQUIRED','STALE_RUN');
  assert.deepEqual(terminalWorkerFailure(plan,staleRecovery,now,end),
    {status:'MANUAL_RECOVERY_REQUIRED',phase:'STALE_RUN',reasonCode:'NONE'});
});

test('native terminal diagnostics are scoped to one fresh exact-manifest receipt and closed codes', () => {
  const { terminalWorkerFailure } = require('./signed-update-browser.cjs');
  const stop = {format:'homecloud-update-status-v1',status:'STOP',phase:'PREPARATION',
    manifestSha256:target.manifestSha256,updatedAt:new Date(now+1000).toISOString(),reasonCode:'INCOMPATIBLE_DEPLOYMENT'};
  assert.deepEqual(terminalWorkerFailure(plan,stop,now,now+2000),
    {status:'STOP',phase:'PREPARATION',reasonCode:'INCOMPATIBLE_DEPLOYMENT'});
  for (const bad of [{...stop,manifestSha256:BASE_RELEASE},{...stop,format:'wrong'},
    {...stop,updatedAt:new Date(now-1).toISOString()},{...stop,updatedAt:new Date(now+9000).toISOString()},
    {...stop,updatedAt:'2026-12-20T12:00:01'},{...stop,updatedAt:'invalid'}]) {
    assert.equal(terminalWorkerFailure(plan,bad,now,now+2000),null);
  }
  assert.deepEqual(terminalWorkerFailure(plan,{...stop,phase:'DO NOT LOG',reasonCode:'PRIVATE_TOKEN'},now,now+2000),
    {status:'STOP',phase:'UNKNOWN',reasonCode:'UNKNOWN'});
});

test('official RELEASE uses the exact guest-only DNS over IPv4 loopback with a boot-bound permit', async () => {
  const { verifyReleasePermit, submissionGateForPlan } = require('./signed-update-browser.cjs');
  const previous = {version:'v1.0.8',commit:'41281ad0b0289e4eaf5cfb5788381184cbbb402c',manifestSha256:'4f50cc1d53d891418ad3698d1049d3c1c32800ee792a652d7de39c2b9b1a47ed'};
  const target109 = {...target,version:'v1.0.9'};
  const p = validatePlan({ ...plan, baseline:previous,target:target109,origin:'https://hc-ui-update-' + plan.fixtureId + '.example.test:8443', releaseFixture:true });
  const expected = '--host-resolver-rules=MAP hc-ui-update-' + plan.fixtureId + '.example.test 127.0.0.1';
  assert.deepEqual(await fixtureBrowserArgs(p, async () => [{address:'127.0.0.1',family:4}]),[expected]);
  await assert.rejects(() => fixtureBrowserArgs(p,async () => [{address:'192.0.2.1',family:4}]),{code:'UNSAFE_ORIGIN_ADDRESS'});
  fails(() => validatePlan({...p,releaseFixture:false}),'INVALID_ORIGIN');
  fails(() => validatePlan({...p, baseline}),'INVALID_BASELINE');
  fails(() => validatePlan({...p,target:{...target109,version:'v1.0.8'}}),'INVALID_TARGET');
  fails(() => validatePlan({...p,origin:'https://127.0.0.1:8443'}),'INVALID_PLAN');
  const bootId = '12345678-9abc-def0-1234-56789abcdef0';
  const permit = {format:'homecloud-ci-release-install-v1',fixtureId:p.fixtureId,bootId,
    source:previous.commit,sourceId:previous.manifestSha256,target:target109.commit,targetId:target109.manifestSha256,targetTag:target109.version};
  assert.doesNotThrow(() => verifyReleasePermit(p,permit,bootId));
  fails(() => validatePlan({...p,origin:'https://localhost:8443'}),'INVALID_PLAN');
  fails(() => validatePlan({...p,mode:'observe'}),'INVALID_PLAN');
  fails(() => validatePlan({...p,target:{...target109,version:'v1.0.9-beta.1'}}),'INVALID_TARGET');
  for (const bad of [{...permit,bootId:'another-boot'},{...permit,targetId:previous.manifestSha256},{...permit,targetTag:'v1.0.10'}]) {
    fails(() => verifyReleasePermit(p,bad,bootId),'NOT_RELEASE_INSTALL_FIXTURE');
  }
  const gate = submissionGateForPlan(p);
  assert.equal(gate.arm(),true);
  const post=JSON.stringify({manifestSha256:target109.manifestSha256});
  assert.equal(gate.allow(post),true);
  assert.equal(gate.allow(post),false);
  assert.equal(gate.submissions,1);
});

test('next signed TEST proof requires A/B/C/D trees and exact manifest and boot permit', () => {
  const b = require('./signed-update-browser.cjs');
  const a = 'f153b5680e8be2b7f2ac13a3df7ed41c16e21f48';
  const ai = '44aabd45654d76fa5ed127d0f62bd132a9890f2736866facf32165ed183b0ab1';
  const old = '0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd';
  const previous = '5988e1caa64cd10fd3fab05d884608e07dfdfef1';
  const next = 'f05424e927726cdde366f95d5255c167cfa7ddc3';
  const tree = 'da25e5ac5857c237ce3ebb358a52cf44889fbbb1';
  const sourceTree = 'ae8dd797f713ea592d581f9ff169583cb7c88bc9';
  const targetId = 'db7b39fc7b5ec927b6b3e1b96012d527d3b7a3925f262dbb585159b8e7396468';
  const fixtureId = '1'.repeat(12);
  const bootId = '988faa7b-dbbb-4819-badc-627ae9b7cb13';
  const plan = b.validatePlan({mode:'install',channel:'test',fixtureId,origin:'https://hc-ui-update-'+fixtureId+'.example.test:8443',
    baseline:{version:'test-'+a,commit:a,manifestSha256:ai},target:{version:'test-'+next,commit:next,manifestSha256:targetId},
    nextTestFixture:true, sourceProof:{format:'homecloud-ui-update-next-test-proof-v1',
      repository:'/var/lib/hc-rehearsal/reference',reviewedTargetCommit:next,reviewedTargetTree:tree}});
  const permit = {format:'homecloud-ci-next-test-install-v1',fixtureId,bootId,source:a,sourceId:ai,target:next,targetId};
  assert.doesNotThrow(() => b.verifyNextTestPermit(plan,permit,bootId));
  for (const bad of [{...permit,target:old},{...permit,targetId:'a'.repeat(64)},{...permit,bootId:'different'}]) {
    assert.throws(() => b.verifyNextTestPermit(plan,bad,bootId),/NOT_NEXT_TEST_FIXTURE/);
  }
  assert.throws(() => b.validatePlan({...plan,historicalInstall:true}),/INVALID_PLAN/);
  const commits = {
    '9f76b4b71fed2af1cb4ba562511b145e604424cf':{tree:sourceTree,parents:[]},
    [a]:{tree:sourceTree,parents:['b62f0832842c321249acf19d96471aee3cab6dbe','4c82517d0e2e7cb566e57339d7ea39aaf82fe7f9']},
    [old]:{tree:'a98170e9c2c55a455d43001058239685effcd3f9',parents:[a,'b226b2a18114a90fccd3a205ff71ecdb68456f98']},
    [previous]:{tree:'0841dd669ca4191ccd63995df31ca37cbf609ae1',parents:[old,'eda9b4b822b54509c859db916bfea8c564223891']},
    [next]:{tree,parents:[previous,'4e1278c796c05a4b1bae7c91ce8e738164da84b6']},
  };
  assert.equal(b.verifySourceProof(plan,(_,commit)=>commits[commit]).retiredBridge,old);
  assert.throws(()=>b.validatePlan({...plan,target:{...plan.target,manifestSha256:'c'.repeat(64)}}),/INVALID_TARGET/);
  commits[next].parents[0]=old;
  assert.throws(()=>b.verifySourceProof(plan,(_,commit)=>commits[commit]),/SOURCE_PARENTS_MISMATCH/);
  commits[next].parents[0]=previous;
  commits[previous].parents[0]=a;
  assert.throws(()=>b.verifySourceProof(plan,(_,commit)=>commits[commit]),/SOURCE_PARENTS_MISMATCH/);
});
