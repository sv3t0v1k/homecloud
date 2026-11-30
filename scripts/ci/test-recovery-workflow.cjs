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
  for (const name of ['pr-fast-backend', 'backend', 'frontend', 'security']) {
    const steps = workflow.jobs[name].steps;
    const runtime = steps.findIndex(step =>
      (step.uses || '').startsWith('actions/setup-node@')
    );
    const bootstrap = steps.findIndex(step =>
      step.run === 'python3 scripts/ci/install-npm.py'
    );
    const install = steps.findIndex(step =>
      (step.run || '').startsWith('npm ci ')
    );

    assert.ok(runtime >= 0 && runtime < bootstrap, name);
    assert.ok(bootstrap >= 0 && bootstrap < install, name);
    assert.equal(steps[runtime].with['node-version'], '24.21.0');
  }
});

test('RELEASE v3 has exact artifact coverage without legacy environment scans', () => {
  const jobs = workflow.jobs;

  assert.deepEqual(Object.keys(jobs).sort(), [
    'backend',
    'configuration',
    'frontend',
    'gate',
    'image-build',
    'policy-coverage',
    'pr-fast-backend',
    'provenance-pair',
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

  assert.deepEqual(
    jobs.gate.needs.slice().sort(),
    Object.keys(jobs).filter(name => name !== 'gate').sort()
  );

  const collector = jobs['policy-coverage'];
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
    assert.ok(
      names.includes(name + '-${{ github.run_attempt }}'),
      name
    );
  }

  assert.equal(names.length, 9);
  assert.match(
    jobs.gate.steps.find(step => step.name === 'Require every gate').run,
    /--profile release-v3/
  );

  const publisher = read('release.yml');

  assert.deepEqual(
    publisher.jobs.images.needs,
    ['validate', 'ci']
  );

  assert.ok(
    publisher.jobs.images.steps.some(step =>
      (step.run || '').includes('homecloud-production-qualification-v3')
    )
  );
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

test('real age is installed before RELEASE recovery contracts', () => {
  const helper = fs.readFileSync(path.join(root, 'scripts/ci/qualify-apt-tool.sh'), 'utf8');
  const baseline = helper.indexOf('skopeo-closure.py baseline');
  const install = helper.indexOf('apt-get install --no-install-recommends -y "$tool"');
  const capture = helper.indexOf('skopeo-closure.py capture');
  const evaluate = helper.indexOf('skopeo-closure.py evaluate');
  assert.ok(baseline >= 0 && baseline < install && install < capture && capture < evaluate);
  for (const filename of ['ci.yml']) {
    const steps = read(filename).jobs.configuration.steps;
    const setup = steps.findIndex(step => step.name === 'Install real age before recovery and scheduled contracts');
    const contracts = steps.findIndex(step => (step.run || '').includes('bash scripts/ci/test-recovery-contracts.sh'));
    assert.ok(setup >= 0 && setup < contracts, filename);
    assert.match(steps[setup].run, /qualify-apt-tool\.sh age/);
  }
});

test('TEST publication is push-only and retained recovery contract is read-only', () => {
  const parent = read('ci-v2-fast.yml');

  assert.deepEqual(parent.on, {
    push: { branches: ['test'] },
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
    workflow_call: {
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
    'Verify trusted PR source before checkout'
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
    assert.ok(workflow.jobs[gate].needs.includes('provenance-pair'));
  }
  assert.ok(workflow.jobs.gate.needs.includes('policy-coverage'));
});


test('RELEASE qualification retains its workflow regression', () => {
  const runs = workflow.jobs['pr-fast-backend'].steps
    .map(step => step.run || '').join('\n');

  assert.match(runs, /node --test scripts\/ci\/test-recovery-workflow\.cjs/);
});

test('clean CI builds real production modules before spawning unit and PG crash workers', () => {
  for (const filename of ['ci.yml']) {
    const jobs = read(filename).jobs;
    for (const name of ['pr-fast-backend', 'backend']) {
      const steps = jobs[name].steps;
      const compile = steps.findIndex(step => step.run === 'npm run build' && step['working-directory'] === 'backend');
      const tests = steps.findIndex(step => (step.run || '').includes('npm test -- --runInBand'));
      assert.ok(compile >= 0 && compile < tests, `${filename}/${name}: real compiled crash-worker dependency missing`);
      assert.equal(steps[compile]['continue-on-error'], undefined);
    }
  }
});
