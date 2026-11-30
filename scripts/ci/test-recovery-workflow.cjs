// Verify the actual PR -> reusable qualification -> retained runtime graph.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const yaml = require('../../backend/node_modules/js-yaml');
const root = path.resolve(__dirname, '../..');
const read = name => yaml.load(fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8'));
const workflow = read('ci.yml');

test('all actual environment qualification jobs bootstrap the pinned global npm', () => {
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const steps = job.steps || [];
    const scan = steps.findIndex(step => (step.run || '').includes('sh scripts/ci/scan-environment.sh'));
    if (scan < 0) continue;
    const bootstrap = steps.findIndex(step => step.run === 'python3 scripts/ci/install-npm.py');
    assert.ok(bootstrap >= 0 && bootstrap < scan, name);
    if (!job.container) {
      const runtime = steps.findIndex(step => step.uses === 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020');
      assert.ok(runtime >= 0 && runtime < bootstrap, name);
      assert.equal(steps[runtime].with['node-version'], '24.21.0', name);
    }
  }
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

test('real age is installed before scheduled recovery contracts in both CI routes', () => {
  const helper = fs.readFileSync(path.join(root, 'scripts/ci/qualify-apt-tool.sh'), 'utf8');
  const baseline = helper.indexOf('skopeo-closure.py baseline');
  const install = helper.indexOf('apt-get install --no-install-recommends -y "$tool"');
  const capture = helper.indexOf('skopeo-closure.py capture');
  const evaluate = helper.indexOf('skopeo-closure.py evaluate');
  assert.ok(baseline >= 0 && baseline < install && install < capture && capture < evaluate);
  for (const filename of ['ci-v2-fast.yml', 'ci.yml']) {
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

  const invocation = parent.jobs['recovery-qualification'];

  assert.deepEqual(invocation, {
    needs: 'recovery-scope',
    if: "github.event_name == 'pull_request' && needs.recovery-scope.outputs.mode == 'full'",
    uses: './.github/workflows/recovery-native.yml',
    with: { source_sha: '${{ github.event.pull_request.head.sha }}' },
    permissions: { contents: 'read', packages: 'read', attestations: 'read' },
  });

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
  const recovery = job.steps.find(step => step.name === 'Real Backup Restore in an isolated nested Docker daemon');
  const commands = recovery.run.split('\n').filter(line => line.includes('bash scripts/ci/run-restore-'));
  assert.equal(commands.length, 4);
  assert.ok(commands.every(line => line.includes('HOMECLOUD_E2E_BACKEND_IMAGE="homecloud-ci-backend:${{ github.sha }}"')));
  for (const mode of ['--encrypted-only', '--historical-schema-only', 'run-restore-fault-e2e-local.sh']) {
    assert.ok(commands.some(line => line.includes(mode)), mode);
  }
  assert.equal(recovery['continue-on-error'], undefined);
  for (const gate of ['gate', 'policy-coverage']) {
    assert.ok(workflow.jobs[gate].needs.includes('image-build'));
    assert.ok(workflow.jobs[gate].needs.includes('provenance-pair'));
  }
  assert.ok(workflow.jobs.gate.needs.includes('policy-coverage'));
});

test('existing required terminal status cannot pass before recovery qualification', () => {
  const gate = read('ci-v2-fast.yml').jobs['fast-integration-gate'];
  assert.equal(gate.name, 'ci-v2-fast-terminal');
  assert.equal(gate.if, 'always()');
  assert.ok(gate.needs.includes('recovery-qualification'));
  assert.equal(gate['continue-on-error'], undefined);
  const step = gate.steps.find(item => (item.run || '').includes('scripts/ci/ci-v2-fast-gate.py'));
  assert.equal(step.env.EVENT_NAME, '${{ github.event_name }}');
  assert.match(step.run, /--event-name "\$EVENT_NAME"/);
});

test('both PR fast tests and full qualification execute this routing regression', () => {
  for (const name of ['ci-v2-fast.yml', 'ci.yml']) {
    const runs = read(name).jobs['pr-fast-backend'].steps.map(step => step.run || '').join('\n');
    assert.match(runs, /node --test scripts\/ci\/test-recovery-workflow\.cjs/);
  }
});

test('clean CI builds real production modules before spawning unit and PG crash workers', () => {
  for (const filename of ['ci-v2-fast.yml', 'ci.yml']) {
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
