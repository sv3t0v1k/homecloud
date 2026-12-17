// Verify the actual PR -> reusable qualification -> retained runtime graph.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const yaml = require('../../backend/node_modules/js-yaml');
const root = path.resolve(__dirname, '../..');
const read = name => yaml.load(fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8'));
const workflow = read('ci.yml');

test('RELEASE v3 retains pinned npm in actual dependency jobs', () => {
  const job = workflow.jobs.security;
  assert.deepEqual(job.strategy.matrix.component, ['backend', 'frontend']);

  const steps = job.steps;
  const runtime = steps.findIndex(step =>
    (step.uses || '').startsWith('actions/setup-node@')
  );
  const bootstrap = steps.findIndex(step =>
    step.run === 'python3 scripts/ci/install-npm.py'
  );
  const install = steps.findIndex(step =>
    (step.run || '').startsWith('npm ci ')
  );
  const audit = steps.findIndex(step =>
    (step.run || '').includes('npm audit --omit=dev')
  );

  assert.ok(runtime >= 0 && runtime < bootstrap);
  assert.ok(bootstrap >= 0 && bootstrap < install);
  assert.ok(install < audit);
  assert.equal(steps[runtime].with['node-version'], '24.21.0');
  assert.match(steps[install].run, /--ignore-scripts/);
});

test('RELEASE v3 has eight jobs and exact artifact coverage', () => {
  const jobs = workflow.jobs;

  assert.deepEqual(Object.keys(jobs).sort(), [
    'configuration',
    'gate',
    'image-build',
    'policy-coverage',
    'sec02-provenance',
    'secrets',
    'security',
    'support-images',
  ].sort());

  for (const [name, job] of Object.entries(jobs)) {
    assert.equal(job['continue-on-error'], undefined, name);
    const runs = (job.steps || [])
      .map(step => step.run || '').join('\n');

    assert.doesNotMatch(runs, /scan-environment\.sh/, name);
    assert.doesNotMatch(runs, /qualify-stages\.sh/, name);
  }

  for (const name of [
    'configuration', 'image-build', 'secrets', 'support-images',
  ]) {
    assert.equal(jobs[name].needs, 'sec02-provenance', name);
  }

  assert.deepEqual(
    jobs.gate.needs.slice().sort(),
    Object.keys(jobs).filter(name => name !== 'gate').sort()
  );

  const collector = jobs['policy-coverage'];

  for (const name of [
    'image-build', 'support-images', 'configuration',
    'security', 'secrets',
  ]) {
    assert.ok(collector.needs.includes(name), name);
  }

  const qualify = collector.steps.find(step =>
    (step.run || '').includes('scripts/ci/policy-coverage.py')
  );
  assert.ok(qualify);
  assert.match(qualify.run, /--profile release --contract v3/);
  assert.equal(qualify['continue-on-error'], undefined);

  const names = collector.steps
    .filter(step => (step.uses || '').startsWith('actions/download-artifact@'))
    .map(step => step.with.name);

  for (const name of [
    'image-scan-backend',
    'image-scan-frontend',
    'production-binding-backend',
    'production-binding-frontend',
    'support-image-postgres',
    'support-image-ingress',
    'support-image-buildkit',
    'offline-provenance-backend',
    'offline-provenance-frontend',
  ]) {
    assert.ok(names.includes(name + '-${{ github.run_attempt }}'), name);
  }

  assert.equal(names.length, 9);

  const pair = collector.steps.find(step =>
    (step.run || '').includes('scripts/ci/provenance-pair.py')
  );

  assert.ok(pair);
  assert.match(pair.run, /--backend offline-backend\/offline-backend.json/);
  assert.match(pair.run, /--frontend offline-frontend\/offline-frontend.json/);
  assert.match(pair.run, /--run-id "\$GITHUB_RUN_ID"/);
  assert.match(pair.run, /--attempt "\$GITHUB_RUN_ATTEMPT"/);
  assert.equal(pair['continue-on-error'], undefined);

  assert.match(
    jobs.gate.steps.find(step => step.name === 'Require every gate').run,
    /--profile release-v3/
  );

  const publisher = read('release.yml');

  assert.deepEqual(publisher.jobs.images.needs, ['validate', 'ci']);

  assert.ok(publisher.jobs.images.steps.some(step =>
    (step.run || '').includes('homecloud-production-qualification-v3')
  ));
});

test('reusable secrets gate validates excluded history before a full reachable history scan', () => {
  const steps = workflow.jobs.secrets.steps;
  const excluded = steps.findIndex(step => step.run === 'python3 scripts/ci/check-excluded-history.py');
  const scan = steps.findIndex(step => (step.run || '').includes('"$RUNNER_TEMP/gitleaks" git'));
  assert.ok(excluded >= 0 && excluded < scan);
  assert.match(steps[scan].run, /history_opts='--full-history --all --diff-merges=first-parent -- \. :\(exclude\)scripts\/tests\/PHASE-5\.3\.1-TEST-AUDIT\.md'/);
  assert.match(steps[scan].run, /--log-opts="\$history_opts"/);
  const regression = steps[scan].run.indexOf('test-gitleaks-merge-history.py');
  const scanner = steps[scan].run.indexOf('"$RUNNER_TEMP/gitleaks" git');
  assert.ok(regression >= 0 && regression < scanner);
});

test('retained age qualification remains fail-closed', () => {
  const helper = fs.readFileSync(
    path.join(root, 'scripts/ci/qualify-apt-tool.sh'), 'utf8'
  );
  const baseline = helper.indexOf('skopeo-closure.py baseline');
  const install = helper.indexOf('apt-get install --no-install-recommends -y "$tool"');
  const capture = helper.indexOf('skopeo-closure.py capture');
  const evaluate = helper.indexOf('skopeo-closure.py evaluate');

  assert.ok(baseline >= 0 && baseline < install && install < capture && capture < evaluate);

  const runs = workflow.jobs.configuration.steps
    .map(step => step.run || '').join('\n');

  assert.doesNotMatch(runs, /test-recovery-contracts\.sh/);
  assert.doesNotMatch(runs, /test-backup-production\.sh/);
  assert.match(runs, /scripts\/ci\/test-user-installer\.sh/);

  assert.ok(fs.statSync(
    path.join(root, 'scripts/ci/test-recovery-contracts.sh')
  ).isFile());

  assert.ok(fs.statSync(
    path.join(root, 'scripts/tests/test-backup-production.sh')
  ).isFile());
});

test('TEST publication is manual-only and retained recovery contract is read-only', () => {
  const parent = read('ci-v2-fast.yml');

  assert.deepEqual(parent.on, {
    workflow_dispatch: {
      inputs: {
        commit: {
          description: 'Полный SHA защищённой ветки TEST',
          required: true,
          type: 'string',
        },
      },
    },
  });

  for (const filename of [
    'frontend-runtime-qualification.yml',
    'ingress-runtime-qualification.yml',
    'phase3-host-drills.yml',
  ]) {
    const manual = read(filename);
    assert.deepEqual(manual.on, { workflow_dispatch: null }, filename);

    const source = fs.readFileSync(
      path.join(root, '.github/workflows', filename), 'utf8'
    );

    assert.doesNotMatch(source, /github\.event\.pull_request/, filename);
    assert.ok(source.includes('${{ github.sha }}'), filename);
  }

  assert.deepEqual(Object.keys(parent.jobs), [
    'test-image', 'test-pair', 'test-publication-gate',
  ]);

  const recovery = read('recovery-native.yml');

  assert.deepEqual(recovery.on, {
    workflow_dispatch: {
      inputs: {
        source_sha: { type: 'string', required: true },
      },
    },
  });

  assert.deepEqual(recovery.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(recovery.jobs), [
    'native-recovery',
    'native-recovery-scenarios',
    'native-recovery-gate',
  ]);
  assert.equal(
    recovery.jobs['native-recovery-scenarios'].needs,
    'native-recovery'
  );
  assert.deepEqual(
    recovery.jobs['native-recovery-gate'].needs,
    ['native-recovery', 'native-recovery-scenarios']
  );

  const job = recovery.jobs['native-recovery'];

  assert.equal(job.uses, undefined);
  assert.equal(job['continue-on-error'], undefined);
  assert.equal(job['runs-on'], 'ubuntu-24.04');

  assert.equal(
    job.steps[0].name,
    'Verify trusted manual source before checkout'
  );
});

test('native runtime tests use the retained candidate and mandatory aggregate gate', () => {
  const job = workflow.jobs['image-build'];
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.equal(job['continue-on-error'], undefined);
  const build = job.steps.find(step => step.id === 'offline');
  assert.equal(build.with.platforms, 'linux/amd64');
  assert.equal(build.with.push, false);
  assert.equal(build.with.load, false);
  assert.match(build.with.outputs, /^type=oci,/);
  const runtime = job.steps.find(step => step.id === 'runtime');
  assert.match(runtime.run, /uname -s/);
  assert.match(runtime.run, /Linux\/x86_64/);
  assert.match(runtime.run, /host\['arch'\] in \('x86_64', 'amd64'\)/);
  assert.match(runtime.run, /host\['os'\] == 'linux'/);
  assert.match(runtime.run, /skopeo copy --override-os linux --override-arch amd64/);
  assert.match(runtime.run, /oci-scan-binding\.py.*--loaded-inspect/);
  const native = job.steps.find(step => step.name === 'Real copy recovery and maintenance admission on the production image');
  assert.match(native.run, /native-boundary-preflight\.cjs/);
  assert.match(native.run, /--strict/);
  assert.equal(native['continue-on-error'], undefined);
  // Full Backup/Restore E2E is retained for focused acceptance.
  // It is no longer an unconditional RELEASE publication step.
  assert.equal(
    job.steps.find(step =>
      step.name === 'Real Backup Restore in an isolated nested Docker daemon'
    ),
    undefined
  );

  for (const filename of [
    'run-restore-e2e-local.sh',
    'run-restore-fault-e2e-local.sh',
  ]) {
    assert.ok(
      fs.statSync(path.join(root, 'scripts/ci', filename)).isFile(),
      filename
    );
  }
  for (const gate of ['gate', 'policy-coverage']) {
    assert.ok(workflow.jobs[gate].needs.includes('image-build'));
  }
  assert.ok(workflow.jobs.gate.needs.includes('policy-coverage'));
});


test('RELEASE qualification retains its workflow regression', () => {
  const steps = workflow.jobs.security.steps;
  const regression = steps.find(step =>
    (step.run || '').includes('node --test scripts/ci/test-recovery-workflow.cjs')
  );

  assert.ok(regression);
  assert.equal(regression.if, "matrix.component == 'backend'");
  assert.equal(regression['continue-on-error'], undefined);

  assert.match(
    regression.run,
    /scripts\/ci\/test-recovery-native-workflow\.cjs/
  );
  assert.match(regression.run, /test-ci-gate\.py/);
  assert.match(regression.run, /test-sec02-primary-workflow-gates\.py/);
});

test('functional qualification remains available outside mandatory RELEASE', () => {
  for (const filename of [
    'scripts/ci/test-routing.py',
    'scripts/ci/run-backend-unprivileged.sh',
    'scripts/ci/run-pr45-qualification-local.py',
    'scripts/ci/test-recovery-contracts.sh',
    'scripts/ci/run-restore-e2e-local.sh',
    'scripts/ci/run-restore-fault-e2e-local.sh',
    'backend/package.json',
    'frontend/package.json',
  ]) {
    assert.ok(fs.statSync(path.join(root, filename)).isFile(), filename);
  }

  const runs = Object.values(workflow.jobs)
    .flatMap(job => (job.steps || []).map(step => step.run || ''))
    .join('\n');

  assert.doesNotMatch(runs, /npm test -- --runInBand/);
  assert.doesNotMatch(runs, /run-restore-fault-e2e-local\.sh/);
});

test('RELEASE does not repeat qualified OCI vulnerability scans', () => {
  const publisher = read('release.yml');
  const steps = publisher.jobs.images.steps;

  const find = value => steps.findIndex(step =>
    (step.run || '').includes(value)
  );

  const verify = find('scripts/ci/release.py verify-qualified');
  const publish = find('skopeo copy');
  const create = find('scripts/ci/release.py create');
  const recheck = find('release.verify_support_manifests(');

  assert.ok(verify >= 0);
  assert.ok(verify < publish);
  assert.ok(publish < create);
  assert.ok(create < recheck);

  const commands = steps.map(step => step.run || '').join('\n');

  assert.doesNotMatch(commands, /scripts\/ci\/scan-image\.sh/);
  assert.match(steps[publish].run, /--preserve-digests/);
  assert.match(steps[recheck].run, /--contract v3/);
  assert.match(steps[recheck].run, /current != original/);
  assert.match(
    steps[recheck].run,
    /lock\["production_qualification"\] != current/
  );
  assert.equal(steps[recheck]['continue-on-error'], undefined);
  assert.equal(steps[recheck].if, undefined);

  const names = steps
    .filter(step => (step.uses || '').startsWith('actions/download-artifact@'))
    .map(step => step.with.name);

  for (const name of [
    'image-scan-backend',
    'image-scan-frontend',
    'production-binding-backend',
    'production-binding-frontend',
    'support-image-postgres',
    'support-image-ingress',
    'support-image-buildkit',
  ]) {
    assert.ok(names.includes(name + '-${{ github.run_attempt }}'), name);
  }

  assert.deepEqual(publisher.jobs.draft.needs, ['validate', 'images']);

  const artifact = steps.find(step =>
    step.with && step.with.name === 'release-lock-${{ github.run_attempt }}'
  );

  assert.ok(artifact);
  assert.ok(steps.indexOf(artifact) > recheck);
});

test('RELEASE sets up host Node and npm only for dependency audits', () => {
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const steps = job.steps || [];

    const setup = steps.filter(step =>
      (step.uses || '').startsWith('actions/setup-node@')
    );

    const npm = steps.filter(step =>
      (step.run || '').includes('scripts/ci/install-npm.py')
    );

    assert.equal(setup.length, name === 'security' ? 1 : 0, name);
    assert.equal(npm.length, name === 'security' ? 1 : 0, name);
  }
});

test('RELEASE rejects invalid dispatch instead of skipping publication', () => {
  const { spawnSync } = require('node:child_process');
  const release = read('release.yml');
  const jobs = release.jobs;
  const validate = jobs.validate;

  assert.deepEqual(Object.keys(release.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(jobs), [
    'validate', 'ci', 'images', 'draft'
  ]);

  for (const [name, job] of Object.entries(jobs)) {
    if (name === 'draft') {
      assert.equal(
        job.if,
        "${{ github.repository == 'sv3t0v1k/homecloud' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.ref_protected }}"
      );
      assert.equal(job.environment, 'homecloud-release-signing');
    } else {
      assert.equal(job.if, undefined);
    }
    assert.equal(job['continue-on-error'], undefined);
  }

  assert.equal(jobs.ci.needs, 'validate');
  assert.deepEqual(jobs.images.needs, ['validate', 'ci']);
  assert.deepEqual(jobs.draft.needs, ['validate', 'images']);

  const guard = validate.steps[0];

  assert.equal(guard.name, 'Require manual RELEASE from protected MAIN');
  assert.equal(guard.shell, 'bash');
  assert.equal(guard.if, undefined);
  assert.equal(guard['continue-on-error'], undefined);
  assert.ok(validate.steps[1].uses.startsWith('actions/checkout@'));

  assert.deepEqual(guard.env, {
    CALLER_EVENT: '${{ github.event_name }}',
    CALLER_REF: '${{ github.ref }}',
    CALLER_PROTECTED: '${{ github.ref_protected }}',
  });

  const valid = {
    CALLER_EVENT: 'workflow_dispatch',
    CALLER_REF: 'refs/heads/main',
    CALLER_PROTECTED: 'true',
  };

  function execute(overrides) {
    const result = spawnSync('bash', ['-c', guard.run], {
      env: { ...process.env, ...valid, ...overrides },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }

  const accepted = execute({});
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /PASS:/);

  for (const overrides of [
    { CALLER_REF: 'refs/heads/test' },
    { CALLER_REF: 'refs/heads/feature' },
    { CALLER_REF: 'refs/tags/v0.9.0-beta.1' },
    { CALLER_REF: '' },
    { CALLER_EVENT: 'push' },
    { CALLER_EVENT: 'pull_request' },
    { CALLER_EVENT: 'workflow_call' },
    { CALLER_PROTECTED: 'false' },
    { CALLER_PROTECTED: '' },
  ]) {
    const rejected = execute(overrides);
    assert.equal(rejected.status, 1, JSON.stringify(overrides));
    assert.match(rejected.stderr, /BLOCKED:/);
    assert.doesNotMatch(rejected.stdout, /PASS:/);
  }

  const draft = jobs.draft.steps.find(step =>
    step.name === 'Create draft only; never overwrite'
  );

  assert.ok(draft);
  assert.equal(draft.if, undefined);
  assert.equal(draft['continue-on-error'], undefined);
  const install = jobs.draft.steps.findIndex(step =>
    step.run === 'python3 scripts/ci/publication-gh.py'
  );
  assert.ok(install >= 0 && install < jobs.draft.steps.indexOf(draft));
  assert.deepEqual(jobs.draft.steps[install].env, {
    QUALIFIED_GH_ID: '${{ needs.images.outputs.qualified_gh_id }}',
    QUALIFIED_GH_DIGEST: '${{ needs.images.outputs.qualified_gh_digest }}',
    QUALIFIED_GH_SHA256: '${{ needs.images.outputs.qualified_gh_sha256 }}',
  });
  assert.equal(
    draft.env.QUALIFIED_GH_SHA256,
    '${{ needs.images.outputs.qualified_gh_sha256 }}'
  );
  assert.match(draft.run, /^qualified_gh="\$RUNNER_TEMP\/qualified-release-gh\/bin\/gh"$/m);
  assert.doesNotMatch(draft.run, /^\s*gh\s+release\s+create\b/m);

  const command = /^"\$qualified_gh" release create "\$TAG" .* --verify-tag --draft --prerelease /m;
  const create = draft.run.search(command);
  const checksum = draft.run.indexOf(' | sha256sum --check');
  const lock = draft.run.indexOf('verify-lock-sig --lock release-lock.json ');
  const bootstrap = draft.run.indexOf('verify-lock-sig --lock upgrade-bootstrap.py ');
  assert.ok(checksum >= 0 && checksum < lock && lock < bootstrap && bootstrap < create);
});
