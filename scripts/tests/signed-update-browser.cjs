'use strict';

// Browser acceptance only. Never provisions a host, fabricates a receipt,
// changes catalogue/key configuration or invokes an update API directly.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const BASE_COMMIT = '9f76b4b71fed2af1cb4ba562511b145e604424cf';
const BASE_RELEASE = '080cf8599c37f365d92114727494b8d39e75663afc95b1c579d6fc87812f3cbe';
const BASE_TREE = 'ae8dd797f713ea592d581f9ff169583cb7c88bc9';
const API = '/api/v1';
const REQUEST = `${API}/updates/installations`;
const JOB = `${REQUEST}/current`;
const CHECK = `${API}/updates`;
const PROBE = '/usr/local/libexec/homecloud-ui-update-status';
const MARKER = '/run/homecloud-ui-update-acceptance.json';
const SHA = /^[a-f0-9]{40}$/;
const HASH = /^[a-f0-9]{64}$/;
const TERMINAL_FAILURE = new Set(['STOP', 'MANUAL_RECOVERY_REQUIRED', 'VALIDATION_REQUIRED']);

class AcceptanceError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function requireCheck(ok, code) { if (!ok) throw new AcceptanceError(code); }
function object(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function keys(v, allowed) { return object(v) && Object.keys(v).every(key => allowed.includes(key)); }

function validatePlan(raw) {
  requireCheck(keys(raw, ['mode', 'origin', 'fixtureId', 'channel', 'baseline', 'target', 'timeoutSeconds', 'sourceProof']), 'INVALID_PLAN');
  const { mode, fixtureId, channel, baseline, target = null, timeoutSeconds = 600, sourceProof = null } = raw;
  requireCheck(['observe', 'install'].includes(mode) && /^[a-f0-9]{12}$/.test(fixtureId) &&
    ['release', 'test'].includes(channel) && Number.isInteger(timeoutSeconds) && timeoutSeconds >= 30 && timeoutSeconds <= 900,
  'INVALID_PLAN');
  const url = raw.origin;
  requireCheck(typeof url === 'string' && /^https?:\/\/127\.0\.0\.1(?::[1-9]\d{0,4})?$/.test(url) &&
    (mode !== 'install' || url.startsWith('https://')), 'INVALID_ORIGIN');
  let origin;
  try { origin = new URL(url).origin; } catch { throw new AcceptanceError('INVALID_ORIGIN'); }
  const identity = value => keys(value, ['version', 'commit', 'manifestSha256']) &&
    typeof value.commit === 'string' && SHA.test(value.commit) &&
    typeof value.manifestSha256 === 'string' && HASH.test(value.manifestSha256) &&
    typeof value.version === 'string';
  if (sourceProof !== null) {
    requireCheck(channel === 'test' && target !== null, 'INVALID_SOURCE_PROOF');
    assertProofShape(sourceProof);
  }
  requireCheck(identity(baseline) &&
    (channel === 'release'
      ? baseline.commit === BASE_COMMIT && baseline.version === 'v1.0.6' && baseline.manifestSha256 === BASE_RELEASE
      : (baseline.commit === BASE_COMMIT || sourceProof !== null) &&
        baseline.version === `test-${baseline.commit}` && baseline.manifestSha256 !== BASE_RELEASE), 'INVALID_BASELINE');
  if (target !== null || mode === 'install') {
    requireCheck(identity(target) && target.commit !== baseline.commit && target.manifestSha256 !== baseline.manifestSha256 &&
      target.manifestSha256 !== BASE_RELEASE && (channel === 'test' ? target.version === `test-${target.commit}` :
        newerStable(target.version)), 'INVALID_TARGET');
  }
  return { mode, origin, fixtureId, channel, baseline, target, timeoutSeconds, sourceProof };
}

function assertProofShape(proof) {
  requireCheck(keys(proof, ['format', 'repository', 'reviewedTargetCommit', 'reviewedTargetTree']) &&
    proof.format === 'homecloud-ui-update-source-proof-v1' && typeof proof.repository === 'string' &&
    path.isAbsolute(proof.repository) && path.resolve(proof.repository) === proof.repository && !proof.repository.includes('\0') &&
    typeof proof.reviewedTargetCommit === 'string' && SHA.test(proof.reviewedTargetCommit) &&
    typeof proof.reviewedTargetTree === 'string' && SHA.test(proof.reviewedTargetTree), 'INVALID_SOURCE_PROOF');
}

function gitCommitTree(repository, commit) {
  requireCheck(typeof commit === 'string' && SHA.test(commit), 'INVALID_SOURCE_PROOF');
  const result = spawnSync('/usr/bin/git', ['--no-pager', '-c', 'log.showSignature=false', '-C', repository, 'show', '-s', '--format=%H:%T', `${commit}^{commit}`], {
    env: { PATH: '/usr/bin:/bin', GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    encoding: 'utf8', timeout: 5000, maxBuffer: 4096,
  });
  const [observed, tree, extra] = result.stdout?.trim().split(':') ?? [];
  requireCheck(result.status === 0 && observed === commit && extra === undefined && SHA.test(tree ?? ''), 'SOURCE_PROOF_UNAVAILABLE');
  return tree;
}

function verifySourceProof(plan, resolve = gitCommitTree) {
  if (!plan.sourceProof) return null;
  const proof = plan.sourceProof;
  assertProofShape(proof);
  requireCheck(plan.channel === 'test' && plan.target && SHA.test(plan.baseline?.commit ?? '') &&
    SHA.test(plan.target?.commit ?? ''), 'INVALID_SOURCE_PROOF');
  const read = commit => resolve(proof.repository, commit);
  const referenceTree = read(BASE_COMMIT);
  const baselineTree = read(plan.baseline.commit);
  const reviewedTree = read(proof.reviewedTargetCommit);
  const targetTree = read(plan.target.commit);
  requireCheck(referenceTree === BASE_TREE && baselineTree === referenceTree &&
    reviewedTree === proof.reviewedTargetTree && targetTree === reviewedTree, 'SOURCE_TREE_MISMATCH');
  return { format: 'homecloud-ui-update-verified-source-trees-v1', releaseReferenceCommit: BASE_COMMIT,
    baselineCommit: plan.baseline.commit, baselineTree, reviewedTargetCommit: proof.reviewedTargetCommit,
    targetCommit: plan.target.commit, targetTree };
}

function newerStable(version) {
  const parts = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(version);
  if (!parts) return false;
  const [major, minor, patch] = parts.slice(1).map(Number);
  return major > 1 || (major === 1 && (minor > 0 || patch > 6));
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
}
function matchesTerminal(plan, receipt, installed, startedAt, now = Date.now()) {
  const time = typeof receipt?.updatedAt === 'string' ? Date.parse(receipt.updatedAt) : NaN;
  return receipt?.format === 'homecloud-update-status-v1' && receipt?.status === 'INSTALLED' && receipt.phase === 'COMPLETE' &&
    receipt.manifestSha256 === plan.target.manifestSha256 && time >= startedAt - 1000 && time <= now + 5000 &&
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

function requireLabHost(plan) {
  requireCheck(process.platform === 'linux' && process.getuid() !== 0 &&
    os.hostname() === `hc-ui-update-${plan.fixtureId}`, 'NOT_LAB_HOST');
  const fd = fs.openSync(MARKER, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let marker;
  try {
    const st = fs.fstatSync(fd);
    requireCheck(st.isFile() && st.uid === 0 && st.gid === 0 && (st.mode & 0o7777) === 0o444 &&
      st.nlink === 1 && st.size > 0 && st.size <= 1024, 'NOT_LAB_HOST');
    marker = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
  const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  requireCheck(keys(marker, ['format', 'fixtureId', 'bootId', 'origin']) &&
    marker.format === 'homecloud-ui-update-disposable-v1' && marker.fixtureId === plan.fixtureId &&
    marker.bootId === bootId && marker.origin === plan.origin, 'NOT_LAB_HOST');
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
    if (method === 'POST' && [`${API}/auth/login`, `${API}/auth/refresh`].includes(url.pathname) &&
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
  await Promise.all([
    page.waitForURL(`${plan.origin}/files`, { waitUntil: 'domcontentloaded' }),
    page.getByRole('button', { name: 'Войти', exact: true }).click(),
  ]);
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
  return { context, page, section, result, observed };
}

async function verifyLabel(ui, plan, identity) {
  assertSource(plan, ui.result, identity);
  await ui.section.getByText(`Установленная версия: ${identity.version} (${identity.commit.slice(0, 7)}).`, { exact: true }).waitFor();
  await ui.section.getByText(`Канал: ${plan.channel}.`, { exact: true }).waitFor();
}

async function main() {
  let browser;
  let gate;
  const report = { result: 'FAILED', phase: 'validate_plan', submissions: 0 };
  try {
    requireCheck(process.argv.length === 3, 'INVALID_PLAN');
    const plan = validatePlan(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')));
    report.channel = plan.channel;
    report.mode = plan.mode;
    const proof = verifySourceProof(plan);
    if (proof) report.verifiedSourceTrees = proof;
    if (plan.mode === 'install') {
      requireLabHost(plan);
      requireCheck(matchesLock(hostState().installed, plan.baseline, plan.channel), 'WRONG_HOST_SOURCE');
    }
    const password = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
    requireCheck(Buffer.byteLength(password) >= 12 && Buffer.byteLength(password) <= 72 && !/[\r\n]/.test(password), 'INVALID_FIXTURE_PASSWORD');
    report.phase = 'launch_browser';
    const { chromium } = require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE || 'playwright');
    const executablePath = process.env.HOMECLOUD_CHROMIUM_BIN;
    browser = await chromium.launch({ headless: true, chromiumSandbox: plan.mode === 'install',
      ...(executablePath ? { executablePath } : {}) });
    gate = createSubmissionGate(plan.target?.manifestSha256);
    const ui = await openUpdates(browser, plan, password, gate, report);
    report.phase = 'source_verified';
    await verifyLabel(ui, plan, plan.baseline);
    report.baseline = plan.baseline.commit;
    requireCheck(['available', 'current', 'check_unavailable'].includes(ui.result.status), 'INVALID_API_RESPONSE');
    report.discovery = ui.result.status;
    const jobStatus = ui.observed.job.status;
    requireCheck(['NO_JOB', 'DISABLED', 'UNKNOWN_REQUIRES_REVIEW', 'QUEUED', 'RUNNING', 'INSTALLED', ...TERMINAL_FAILURE].includes(jobStatus), 'INVALID_API_RESPONSE');
    report.initialJob = jobStatus;
    if (ui.result.status === 'check_unavailable') {
      await ui.section.getByText('Проверка сейчас недоступна. Наличие обновления неизвестно.', { exact: true }).waitFor();
    } else if (ui.result.status === 'current') {
      await ui.section.getByText('Новой проверенной сборки нет.', { exact: true }).waitFor();
    }
    if (plan.mode === 'observe') {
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
    requireCheck(queued.status === 'QUEUED' && queued.manifestSha256 === plan.target.manifestSha256 &&
      gate.submissions === 1 && gate.violations === 0, 'REQUEST_NOT_QUEUED');

    report.phase = 'await_host_terminal';
    let lastProbe = 0;
    await waitForValue(() => {
      if (Date.now() - lastProbe < 3000) return false;
      lastProbe = Date.now();
      const { receipt, installed } = hostState();
      if (receipt?.manifestSha256 === plan.target.manifestSha256 && TERMINAL_FAILURE.has(receipt.status)) {
        throw new AcceptanceError('HOST_REFUSED_UPDATE');
      }
      return matchesTerminal(plan, receipt, installed, startedAt);
    }, plan.timeoutSeconds * 1000, 'TERMINAL_NOT_PROVEN');
    requireCheck(gate.submissions === 1 && gate.violations === 0, 'UNEXPECTED_SUBMISSION');
    await ui.context.close();

    report.phase = 'fresh_browser_after_update';
    const readOnly = createSubmissionGate(null);
    const updated = await openUpdates(browser, plan, password, readOnly, report);
    await verifyLabel(updated, plan, plan.target);
    requireCheck(readOnly.violations === 0 && matchesLock(hostState().installed, plan.target, plan.channel), 'WRONG_HOST_TARGET');
    report.phase = 'complete';
    report.result = 'INSTALLED_UI';
    report.target = plan.target.commit;
    report.manifestSha256 = plan.target.manifestSha256;
  } catch (error) {
    // Browser errors may include form contents. Never output them or a trace.
    report.error = error instanceof AcceptanceError ? error.code : 'RUNNER_ERROR';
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

module.exports = { BASE_COMMIT, BASE_RELEASE, validatePlan, assertSource, assertReady, matchesTerminal, createSubmissionGate, relayLocalResponse, verifySourceProof };
if (require.main === module) void main();
