// Native recovery must not regress into full release qualification.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const yaml = require('../../backend/node_modules/js-yaml');

const root = path.resolve(__dirname, '../..');

const read = name => yaml.load(
  fs.readFileSync(
    path.join(root, '.github/workflows', name), 'utf8'
  )
);

const workflow = read('recovery-native.yml');
const job = workflow.jobs['native-recovery'];
const scenarioJob = workflow.jobs['native-recovery-scenarios'];
const gateJob = workflow.jobs['native-recovery-gate'];
const steps = job.steps;
const scenarioSteps = scenarioJob.steps;
const runs = steps.map(step => step.run || '').join('\n');
const scenarioRuns = scenarioSteps.map(step => step.run || '').join('\n');
const allRuns = Object.values(workflow.jobs).flatMap(
  item => item.steps || []
).map(step => step.run || '').join('\n');
const named = name => steps.find(step => step.name === name);
const scenarioNamed = name => scenarioSteps.find(step => step.name === name);
const expectedScenarios = [
  'plain',
  'encrypted',
  'historical',
  'partial-stop',
  'staged',
  'db-restored',
  'reconciled',
  'ready-before-clear',
  'ready-after-clear',
  'foreign-writer',
];

test('recovery is read-only and manual-only', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs, {
    source_sha: { type: 'string', required: true },
  });
  assert.deepEqual(Object.keys(workflow.jobs), [
    'native-recovery',
    'native-recovery-scenarios',
    'native-recovery-gate',
  ]);
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.equal(job.strategy, undefined);
  assert.equal(job['continue-on-error'], undefined);
  assert.equal(job.uses, undefined);
  assert.ok(steps.every(step => !step['continue-on-error']));
  assert.ok(steps.every(step => !step.if));
  assert.ok(steps.every(step => !(step.uses || '').includes('docker/login-action')));
  assert.equal(scenarioJob['continue-on-error'], undefined);
  assert.equal(gateJob['continue-on-error'], undefined);
  assert.ok(scenarioSteps.every(step => !step['continue-on-error']));
  assert.ok(scenarioSteps.every(step => !(step.uses || '').includes('docker/login-action')));
});

test('recovery checks exact source and builds offline AMD64 OCI once', () => {
  const checkout = steps.find(
    step => (step.uses || '').startsWith('actions/checkout@')
  );
  assert.equal(checkout.with.repository, '${{ github.repository }}');
  assert.equal(checkout.with.ref, '${{ github.sha }}');
  assert.equal(checkout.with['persist-credentials'], false);

  const verify = named('Verify exact checkout before candidate code');

  assert.ok(verify);
  assert.equal(verify.env.EXPECTED_SOURCE_SHA, '${{ github.sha }}');
  assert.match(verify.run, /git rev-parse HEAD.*EXPECTED_SOURCE_SHA/);
  assert.equal(steps.indexOf(verify), steps.indexOf(checkout) + 1);

  const bootstrap = steps.find(
    step => step.run === 'python3 scripts/ci/install-npm.py'
  );

  assert.ok(bootstrap);
  assert.ok(steps.indexOf(verify) < steps.indexOf(bootstrap));
  assert.doesNotMatch(allRuns, /minimize-runner\.py/);

  const source = steps.find(step => step.id === 'source');
  assert.equal(source.env.EXPECTED_SOURCE_SHA, '${{ github.sha }}');
  assert.match(source.run, /git rev-parse HEAD.*EXPECTED_SOURCE_SHA/);

  const build = steps.find(step => step.id === 'offline');
  assert.ok(steps.indexOf(source) < steps.indexOf(build));
  assert.equal(build.with.platforms, 'linux/amd64');
  assert.equal(build.with.context, './backend');
  assert.equal(build.with.push, false);
  assert.equal(build.with.load, false);
  assert.match(build.with.outputs, /^type=oci,/);
  assert.equal(build.with.provenance, 'mode=max,version=v0.2');

  const builder = steps.find(
    step => (step.uses || '').startsWith('docker/setup-buildx-action@')
  );
  assert.match(builder.with['driver-opts'], /@sha256:[a-f0-9]{64}$/);

  const archive = steps.find(step => step.id === 'candidate-archive');
  assert.equal(
    archive.with.name,
    'native-recovery-backend-oci-${{ github.run_attempt }}'
  );
  assert.equal(archive.with.path, '${{ runner.temp }}/backend.oci.tar');
  assert.equal(archive.with['compression-level'], 0);
  assert.equal(archive.with['if-no-files-found'], 'error');
});

test('one verified OCI reaches ten independent parallel recovery scenarios', () => {
  const provenance = named('Verify offline OCI digest, source and attestation');
  assert.match(provenance.run, /scripts\/ci\/provenance\.py dry-run/);

  const runtime = steps.find(step => step.id === 'runtime');
  assert.match(runtime.run, /Linux\/x86_64/);
  assert.match(runtime.run, /oci-scan-binding\.py.*--loaded-inspect/);
  assert.match(runtime.run, /skopeo copy --override-os linux --override-arch amd64/);

  const native = named('Real copy recovery and maintenance admission on the production image');
  assert.match(native.run, /native-boundary-preflight\.cjs/);
  assert.match(native.run, /--strict/);
  assert.match(native.run, /test-maintenance-supervisor\.sh/);
  assert.match(native.run, /test-copy-recovery-e2e\.sh/);

  const binding = steps.find(step => step.id === 'image');
  assert.ok(binding);
  assert.equal(steps.indexOf(runtime) + 1, steps.indexOf(binding));
  assert.ok(steps.indexOf(binding) < steps.indexOf(native));
  assert.ok(steps.indexOf(provenance) < steps.indexOf(runtime));
  assert.ok(steps.indexOf(runtime) < steps.indexOf(native));

  assert.equal(scenarioJob.needs, 'native-recovery');
  assert.equal(scenarioJob['runs-on'], 'ubuntu-24.04');
  assert.equal(scenarioJob.strategy['fail-fast'], false);
  assert.deepEqual(scenarioJob.strategy.matrix.scenario, expectedScenarios);
  assert.equal(new Set(expectedScenarios).size, 10);

  const checkout = scenarioSteps.find(
    step => (step.uses || '').startsWith('actions/checkout@')
  );
  assert.equal(checkout.with.ref, '${{ github.sha }}');
  assert.equal(checkout.with['persist-credentials'], false);

  const download = scenarioSteps.find(
    step => (step.uses || '').startsWith('actions/download-artifact@')
  );
  assert.equal(
    download.with.name,
    'native-recovery-backend-oci-${{ github.run_attempt }}'
  );

  const scenarioRuntime = scenarioSteps.find(step => step.id === 'runtime');
  assert.match(scenarioRuntime.run, /Linux\/x86_64/);
  assert.match(scenarioRuntime.run, /skopeo copy --override-os linux --override-arch amd64/);
  assert.match(scenarioRuntime.run, /oci-scan-binding\.py.*--loaded-inspect/);
  assert.match(scenarioRuntime.run, /native-recovery-candidate\/backend\.oci\.tar/);

  const scenarioBinding = scenarioSteps.find(step => step.id === 'image');
  assert.equal(
    scenarioSteps.indexOf(scenarioBinding),
    scenarioSteps.indexOf(scenarioRuntime) + 1
  );
  assert.equal(
    scenarioBinding.env.EXPECTED_SOURCE_SHA,
    '${{ github.sha }}'
  );
  assert.equal(scenarioBinding.run, binding.run);

  const recovery = scenarioNamed('Run one fresh isolated Backup Restore scenario');
  const exactImage = '${{ steps.image.outputs.image_id }}';
  assert.deepEqual(recovery.env, {
    SCENARIO: '${{ matrix.scenario }}',
    HOMECLOUD_E2E_BACKEND_IMAGE: exactImage,
    HOMECLOUD_E2E_BACKEND_IMAGE_ID: exactImage,
    GH_TOKEN: '${{ github.token }}',
  });
  assert.match(recovery.run, /encrypted\) options=\(--encrypted-only\)/);
  assert.match(recovery.run, /historical\) options=\(--historical-schema-only\)/);
  assert.match(recovery.run, /options=\("--fault-case=\$SCENARIO"\)/);
  assert.match(recovery.run, /run-restore-e2e-local\.sh linux\/amd64 "\$\{options\[@\]\}"/);
  assert.doesNotMatch(recovery.run, /run-restore-fault-e2e-local\.sh/);
  assert.ok(scenarioSteps.indexOf(scenarioBinding) < scenarioSteps.indexOf(recovery));

  const upload = scenarioNamed('Retain evidence for this exact scenario');
  assert.equal(
    upload.with.name,
    'native-recovery-scenario-${{ matrix.scenario }}-${{ github.run_attempt }}'
  );
  assert.equal(upload.with['if-no-files-found'], 'error');
  assert.match(upload.with.path, /native-recovery-\$\{\{ matrix\.scenario \}\}\.json/);
  assert.match(upload.with.path, /backend\.loaded\.binding\.json/);
});

test('the aggregate gate requires the build and complete matrix', () => {
  assert.equal(gateJob.if, 'always()');
  assert.deepEqual(
    gateJob.needs,
    ['native-recovery', 'native-recovery-scenarios']
  );

  const gate = gateJob.steps[0];
  const code = gate.run.split("python3 - <<'PY'\n")[1].split('\nPY')[0];
  const { spawnSync } = require('node:child_process');
  const execute = results => spawnSync('python3', ['-c', code], {
    env: { ...process.env, RESULTS: JSON.stringify(results) },
    encoding: 'utf8',
    timeout: 5000,
  });
  const valid = {
    'native-recovery': { result: 'success' },
    'native-recovery-scenarios': { result: 'success' },
  };

  const accepted = execute(valid);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /all 10 Native Recovery scenarios/);

  for (const name of Object.keys(valid)) {
    for (const result of ['failure', 'cancelled', 'skipped']) {
      const rejected = execute({
        ...valid,
        [name]: { result },
      });
      assert.notEqual(rejected.status, 0, `${name}=${result}`);
      assert.doesNotMatch(rejected.stdout, /PASS:/);
    }
  }
});

test('recovery does not run the entire release pipeline', () => {
  assert.doesNotMatch(allRuns, /scan-environment\.sh/);
  assert.doesNotMatch(allRuns, /qualify-stages\.sh/);
  assert.doesNotMatch(allRuns, /policy-coverage\.py/);
  assert.doesNotMatch(allRuns, /npm test -- --runInBand/);
  assert.doesNotMatch(allRuns, /docker push/);
  assert.doesNotMatch(scenarioRuns, /docker\/build-push-action/);

  const upload = steps.find(
    step => (step.uses || '').startsWith('actions/upload-artifact@')
  );

  assert.equal(upload.with.name, 'native-recovery-evidence-${{ github.run_attempt }}');
  assert.equal(upload.with['if-no-files-found'], 'error');
  assert.match(upload.with.path, /backend\.loaded\.binding\.json/);
  assert.doesNotMatch(upload.with.path, /\.oci\.tar/);
});

test('TEST publication contains only the required publication jobs', () => {
  const fast = read('ci-v2-fast.yml');

  assert.deepEqual(fast.on, {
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

  assert.deepEqual(Object.keys(fast.jobs), [
    'test-image',
    'test-pair',
    'test-publication-gate',
  ]);

  const image = fast.jobs['test-image'];

  assert.equal(image.needs, undefined);
  assert.equal(
    image.if,
    "${{ github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/test' }}"
  );

  assert.deepEqual(
    image.strategy.matrix.component,
    ['backend', 'frontend']
  );

  assert.equal(image['continue-on-error'], undefined);
  assert.equal(
    fast.jobs['test-pair']['continue-on-error'],
    undefined
  );
});


test('native recovery binds manual source before checkout', () => {
  const guard = named('Verify trusted manual source before checkout');
  const checkout = steps.find(step =>
    (step.uses || '').startsWith('actions/checkout@')
  );

  assert.ok(guard);
  assert.equal(steps[0], guard);
  assert.equal(steps[1], checkout);
  assert.equal(guard.shell, 'bash');
  assert.equal(guard.if, undefined);
  assert.equal(guard['continue-on-error'], undefined);

  assert.deepEqual(guard.env, {
    CALLER_EVENT_NAME: '${{ github.event_name }}',
    CALLER_HEAD_SHA: '${{ github.sha }}',
    CALLER_REF: '${{ github.ref }}',
    CALLER_REF_PROTECTED: '${{ github.ref_protected }}',
    REQUESTED_SOURCE_SHA: '${{ inputs.source_sha }}',
  });

  const { spawnSync } = require('node:child_process');
  const sha = 'a'.repeat(40);

  const valid = {
    CALLER_EVENT_NAME: 'workflow_dispatch',
    CALLER_HEAD_SHA: sha,
    CALLER_REF: 'refs/heads/test',
    CALLER_REF_PROTECTED: 'true',
    REQUESTED_SOURCE_SHA: sha,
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

  for (const branch of ['refs/heads/test', 'refs/heads/main']) {
    const result = execute({ CALLER_REF: branch });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /PASS:/);
  }

  const rejected = [
    { REQUESTED_SOURCE_SHA: 'b'.repeat(40) },
    { CALLER_HEAD_SHA: '' },
    { REQUESTED_SOURCE_SHA: '' },
    { CALLER_REF: 'refs/heads/feature' },
    { CALLER_REF: 'refs/tags/v1.0.0' },
    { CALLER_REF: '' },
    { CALLER_REF_PROTECTED: 'false' },
    { CALLER_REF_PROTECTED: '' },
    { CALLER_EVENT_NAME: 'push' },
    { CALLER_EVENT_NAME: 'pull_request' },
    { CALLER_EVENT_NAME: 'pull_request_target' },
    { CALLER_EVENT_NAME: 'workflow_call' },
  ];

  for (const value of [
    'invalid', 'a'.repeat(39), 'a'.repeat(41),
    'a'.repeat(39) + 'g',
    'a'.repeat(39) + '\n',
    'a'.repeat(39) + ' ',
    sha.toUpperCase(),
  ]) {
    rejected.push({
      CALLER_HEAD_SHA: value,
      REQUESTED_SOURCE_SHA: value,
    });
  }

  for (const overrides of rejected) {
    const result = execute(overrides);
    assert.notEqual(result.status, 0, JSON.stringify(overrides));
    assert.doesNotMatch(result.stdout, /PASS:/);
  }

  for (const item of [job, scenarioJob]) {
    const check = item.steps.find(step =>
      (step.uses || '').startsWith('actions/checkout@')
    );
    assert.equal(check.with.ref, '${{ github.sha }}');
    assert.equal(check.with['persist-credentials'], false);
  }

  const scenarioGuard = scenarioNamed('Verify exact scenario checkout');
  assert.equal(
    scenarioGuard.env.REQUESTED_SOURCE_SHA,
    '${{ inputs.source_sha }}'
  );
  assert.match(
    scenarioGuard.run,
    /test "\$EXPECTED_SOURCE_SHA" = "\$REQUESTED_SOURCE_SHA"/
  );
});

test('native recovery verifies exact backend context immediately before build', () => {
  const context = steps.find(step => step.id === 'context');
  const build = steps.find(step => step.id === 'offline');
  const source = steps.find(step => step.id === 'source');
  const builder = steps.find(
    step => (step.uses || '').startsWith('docker/setup-buildx-action@')
  );

  assert.ok(context);
  assert.ok(build);
  assert.ok(source);
  assert.ok(builder);

  assert.equal(context.name, 'Verify exact backend context before build');
  assert.equal(context.shell, 'bash');
  assert.equal(context.if, undefined);
  assert.equal(context['continue-on-error'], undefined);

  assert.equal(
    context.env.EXPECTED_SOURCE_SHA,
    '${{ github.sha }}'
  );

  assert.equal(
    build.with.context,
    './backend'
  );

  assert.ok(steps.indexOf(source) < steps.indexOf(context));
  assert.ok(steps.indexOf(builder) < steps.indexOf(context));
  assert.equal(steps.indexOf(context) + 1, steps.indexOf(build));

  assert.match(context.run, /set -euo pipefail/);
  assert.match(context.run, /python3 -B scripts\/ci\/verify-recovery-context\.py/);
  assert.match(context.run, /--commit "\$EXPECTED_SOURCE_SHA"/);
  assert.match(context.run, /--output backend\.context\.binding\.json/);
  assert.match(context.run, /test -s backend\.context\.binding\.json \|\| exit 1/);

  const evidence = named('Verify recovery evidence files');
  assert.match(evidence.run, /backend\.context\.binding\.json/);

  const upload = steps.find(
    step => (step.uses || '').startsWith('actions/upload-artifact@')
  );

  assert.ok(
    upload.with.path.split('\n').includes('backend.context.binding.json')
  );

  assert.equal(upload.with['if-no-files-found'], 'error');


});


test('runtime OCI binding rejects substituted images', () => {
  const guard = steps.find(step => step.id === 'image');
  const runtime = steps.find(step => step.id === 'runtime');
  const identity = '${{ steps.image.outputs.image_id }}';

  assert.ok(guard);
  assert.equal(steps.indexOf(guard), steps.indexOf(runtime) + 1);
  assert.equal(guard.if, undefined);
  assert.equal(guard['continue-on-error'], undefined);

  assert.equal(
    guard.env.EXPECTED_SOURCE_SHA,
    '${{ github.sha }}'
  );

  const smoke = named(
    'Backend production image native dependencies, without mounts or startup'
  );

  const native = named(
    'Real copy recovery and maintenance admission on the production image'
  );

  const architecture = named('Verify runtime image architecture');

  for (const step of [smoke, native, architecture]) {
    assert.equal(step.env.IMAGE, identity);
    assert.ok(steps.indexOf(guard) < steps.indexOf(step));
  }

  assert.match(smoke.run, /docker run --rm --pull=never/);
  assert.match(native.run, /docker run --rm --pull=never/);
  assert.match(architecture.run, /--format '\{\{\.Id\}\}'/);

  const { spawnSync } = require('node:child_process');
  const os = require('node:os');

  // Execute the real Python guard embedded in the workflow.
  const sections = guard.run.split("python3 - <<'PY'\n");
  assert.equal(sections.length, 2);

  const code = sections[1].split('\nPY')[0];

  const temporary = fs.mkdtempSync(
    path.join(os.tmpdir(), 'hc-runtime-binding-fixture-')
  );

  try {
    const commit = 'a'.repeat(40);
    const imageId = 'sha256:' + '1'.repeat(64);
    const output = path.join(temporary, 'output.txt');
    const docker = path.join(temporary, 'docker');

    fs.writeFileSync(
      docker,
      '#!/bin/sh\n' +
      'printf "%s %s\\n" "$HC_FAKE_ID" "$HC_FAKE_PLATFORM"\n',
      { mode: 0o755 }
    );

    const proof = {
      role: 'backend',
      source_commit: commit,
      config_digest: imageId,
      binding: 'LOADED_EXACT_OCI_CONFIG_AND_FILESYSTEM',
    };

    function execute(changes = {}, envChanges = {}) {
      fs.writeFileSync(
        path.join(temporary, 'backend.loaded.binding.json'),
        JSON.stringify({ ...proof, ...changes })
      );

      fs.writeFileSync(output, '');

      const result = spawnSync('python3', ['-c', code], {
        cwd: temporary,
        env: {
          ...process.env,
          PATH: temporary + path.delimiter + process.env.PATH,
          EXPECTED_SOURCE_SHA: commit,
          GITHUB_OUTPUT: output,
          HC_FAKE_ID: imageId,
          HC_FAKE_PLATFORM: 'linux/amd64',
          ...envChanges,
        },
        encoding: 'utf8',
        timeout: 10000,
      });

      assert.ifError(result.error);
      assert.equal(result.signal, null);

      return {
        status: result.status,
        output: fs.readFileSync(output, 'utf8'),
      };
    }

    const accepted = execute();

    assert.equal(accepted.status, 0);
    assert.equal(accepted.output, 'image_id=' + imageId + '\n');

    const rejected = [
      [{ role: 'frontend' }, {}],
      [{ source_commit: 'b'.repeat(40) }, {}],
      [{ binding: 'UNVERIFIED' }, {}],
      [{ config_digest: 'invalid' }, {}],
      [{ config_digest: 'sha256:' + 'A'.repeat(64) }, {}],
      [{}, { HC_FAKE_ID: 'sha256:' + '2'.repeat(64) }],
      [{}, { HC_FAKE_PLATFORM: 'linux/arm64' }],
    ];

    for (const [changes, envChanges] of rejected) {
      const result = execute(changes, envChanges);
      assert.notEqual(result.status, 0);
      assert.equal(result.output, '');
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});


test('TEST manifest requires successful image publication', () => {
  const jobs = read('ci-v2-fast.yml').jobs;

  assert.equal(jobs['test-pair'].needs, 'test-image');

  assert.equal(
    jobs['test-pair'].if,
    "${{ always() && !cancelled() && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/test' && needs.test-image.result == 'success' }}"
  );

  assert.equal(jobs['test-pair']['continue-on-error'], undefined);
});

test('TEST pair exposes the identity of the actual uploaded manifest', () => {
  const pair = read('ci-v2-fast.yml').jobs['test-pair'];

  assert.equal(
    pair.outputs.manifest_sha256,
    '${{ steps.manifest.outputs.sha256 }}'
  );

  assert.equal(
    pair.outputs.artifact_id,
    '${{ steps.publish-manifest.outputs.artifact-id }}'
  );

  const upload = pair.steps.find(step => step.id === 'publish-manifest');

  assert.ok(upload);
  assert.ok(upload.uses.startsWith('actions/upload-artifact@'));
  assert.equal(upload.with.name, 'test-channel-${{ github.run_attempt }}');
  assert.equal(upload.with.path, 'test-channel.json');
  assert.equal(upload.with['if-no-files-found'], 'error');
});

test('TEST publication terminal is manual-only and checks the entire chain', () => {
  const gate = read('ci-v2-fast.yml').jobs['test-publication-gate'];

  assert.equal(gate.name, 'test-publication-terminal');

  assert.equal(
    gate.if,
    "${{ always() }}"
  );

  assert.deepEqual(
    gate.needs,
    ['test-image', 'test-pair']
  );

  assert.deepEqual(gate.permissions, {
    contents: 'write',
    actions: 'read',
    packages: 'read',
    attestations: 'read',
  });
  assert.equal(gate.environment, 'homecloud-test-signing');
  assert.equal(gate['continue-on-error'], undefined);

  const step = gate.steps[0];

  assert.equal(step.shell, 'bash');

  assert.deepEqual(step.env, {
    IMAGE_RESULT: '${{ needs.test-image.result }}',
    PAIR_RESULT: '${{ needs.test-pair.result }}',
    MANIFEST_SHA256: '${{ needs.test-pair.outputs.manifest_sha256 }}',
    ARTIFACT_ID: '${{ needs.test-pair.outputs.artifact_id }}',
  });
});

test('TEST publication terminal executes successfully only with complete evidence', () => {
  const { spawnSync } = require('node:child_process');

  const gate = read('ci-v2-fast.yml').jobs['test-publication-gate'];

  const valid = {
    IMAGE_RESULT: 'success',
    PAIR_RESULT: 'success',
    MANIFEST_SHA256: 'a'.repeat(64),
    ARTIFACT_ID: '12345',
  };

  const execute = overrides => {
    const result = spawnSync(
      'bash',
      ['-c', gate.steps[0].run],
      {
        encoding: 'utf8',
        env: { ...process.env, ...valid, ...overrides },
      }
    );

    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);

    return result;
  };

  const success = execute({});

  assert.equal(success.status, 0);
  assert.match(success.stdout, /PASS: TEST publication inputs validated/);

  for (const key of ['IMAGE_RESULT', 'PAIR_RESULT']) {
    for (const state of ['failure', 'skipped', 'cancelled', '']) {
      const result = execute({ [key]: state });

      assert.equal(result.status, 1, `${key}=${state}`);
      assert.match(result.stderr, /BLOCKED: incomplete TEST publication/);
    }
  }

  for (const digest of ['', 'bad', 'A'.repeat(64), 'a'.repeat(63)]) {
    const result = execute({ MANIFEST_SHA256: digest });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /BLOCKED: missing or invalid TEST manifest SHA256/);
  }

  for (const id of ['', '0', '-1', 'invalid']) {
    const result = execute({ ARTIFACT_ID: id });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /BLOCKED: missing or invalid TEST manifest artifact ID/);
  }
});

test('manual TEST publication validates protected HEAD before OCI writes', () => {
  const fast = read('ci-v2-fast.yml');

  assert.deepEqual(Object.keys(fast.on), ['workflow_dispatch']);
  assert.equal(fast.on.workflow_dispatch.inputs.commit.required, true);
  assert.equal(fast.on.workflow_dispatch.inputs.commit.type, 'string');
  assert.equal(fast.concurrency['cancel-in-progress'], false);

  for (const name of ['test-image', 'test-pair']) {
    const job = fast.jobs[name];

    assert.match(job.if, /workflow_dispatch/);
    assert.match(job.if, /refs\/heads\/test/);
    assert.equal(job.permissions.actions, 'read');

    const index = job.steps.findIndex(step =>
      (step.run || '').includes('scripts/ci/ci-v2-candidate.py')
    );

    assert.ok(index >= 0, name);

    const verification = job.steps[index];

    assert.match(verification.run, /branches\/test/);
    assert.match(verification.run, /head_sha=\$GITHUB_SHA/);
    assert.match(verification.run, /--dispatch-sha "\$GITHUB_SHA"/);
    assert.match(verification.run, /--run-id "\$GITHUB_RUN_ID"/);
    assert.match(verification.run, /--runs /);
    assert.equal(verification['continue-on-error'], undefined);
    assert.equal(verification.if, undefined);

    if (name === 'test-image') {
      const build = job.steps.findIndex(step =>
        (step.uses || '').startsWith('docker/build-push-action@')
      );
      const login = job.steps.findIndex(step =>
        (step.uses || '').startsWith('docker/login-action@')
      );

      assert.ok(index < login && login < build);
    } else {
      assert.match(verification.run, /test-channel\.py create/);
    }
  }

  assert.equal(fast.jobs['test-publication-gate'].if, '${{ always() }}');
  assert.deepEqual(
    fast.jobs['test-publication-gate'].needs,
    ['test-image', 'test-pair']
  );
});

test('TEST terminal revalidates the actual publication before PASS', () => {
  const gate = read('ci-v2-fast.yml').jobs['test-publication-gate'];

  assert.equal(gate.steps.length, 7);
  assert.equal(gate.steps[1].with.ref, '${{ github.sha }}');
  assert.equal(gate.steps[1].with['persist-credentials'], false);

  const download = gate.steps[2];
  assert.equal(download.with.name, 'test-channel-${{ github.run_attempt }}');
  assert.equal(download.with.path, 'terminal-evidence');

  const bundle = gate.steps[4];
  const sign = gate.steps[5];
  const publish = gate.steps[6];

  assert.equal(bundle.name, 'Verify support images and create exact TEST bundle');
  assert.match(bundle.run, /sec03-provenance\.py/);
  assert.match(bundle.run, /test-bundle\.py/);
  assert.match(bundle.run, /trusted_test_public_key/);

  assert.equal(sign.name, 'Sign TEST deployment bundle');
  assert.match(sign.run, /sign_test_bundle/);

  assert.equal(publish.name, 'Publish signed TEST catalogue and bundle atomically');
  assert.match(publish.run, /publish-test-bundle\.py/);
  assert.match(publish.run, /--signature/);

  for (const step of [bundle, sign, publish]) {
    assert.equal(step.if, undefined);
    assert.equal(step['continue-on-error'], undefined);
  }

  for (const step of [sign, publish]) {
    assert.equal(
      step.env.TEST_SIGNING_PRIVATE_KEY_B64,
      '${{ secrets.TEST_SIGNING_PRIVATE_KEY_B64 }}'
    );
  }

  for (const step of gate.steps) {
    assert.doesNotMatch(
      JSON.stringify(step),
      /RELEASE_SIGNING_PRIVATE_KEY_B64/
    );
  }

  const final = gate.steps[3];

  assert.equal(final.if, undefined);
  assert.equal(final['continue-on-error'], undefined);
  assert.equal(final.env.GH_TOKEN, '${{ github.token }}');

  for (const required of [
    'test-channel.py check',
    'validate_terminal_artifact',
    'validate_publication_inventory',
    'validate_dispatch',
    'actions/runs/$GITHUB_RUN_ID/artifacts',
    'actions/workflows/ci-v2-fast.yml/runs',
    'branches/test',
    'GITHUB_RUN_ATTEMPT',
    'MANIFEST_SHA256',
    'ARTIFACT_ID',
  ]) {
    assert.ok(final.run.includes(required), required);
  }

  assert.ok(
    final.run.lastIndexOf('validate_dispatch') <
    final.run.lastIndexOf('PASS: complete TEST publication')
  );

  assert.doesNotMatch(
    gate.steps[0].run,
    /PASS: complete TEST publication/
  );
});
