// Run only in an explicitly disposable Linux builder container as root:
// docker run --rm --network none --security-opt no-new-privileges:true \
//   -e HC_PREVIEW_HELPER_QA_CONTAINER=1 -v "$PWD/native:/qa/native:ro" \
//   -v "$PWD/test:/qa/test:ro" --entrypoint node BUILDER /qa/test/preview-decoder-native.cjs
// It compiles into /tmp and temporarily overlays ffprobe only in the container.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
if (process.platform !== 'linux' || process.getuid() !== 0 || process.env.HC_PREVIEW_HELPER_QA_CONTAINER !== '1') {
  throw new Error('Requires explicitly disposable root Linux QA container');
}
const root = fs.mkdtempSync('/tmp/preview-helper-qa-');
const own = fs.mkdtempSync('/tmp/hc-preview-');
const peer = fs.mkdtempSync('/tmp/hc-preview-');
const helper = path.join(root, 'preview-decoder');
const probe = path.join(root, 'probe');
const original = fs.readFileSync('/usr/bin/ffprobe');
const compile = (source, output, extra = []) => {
  const result = spawnSync('cc', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', ...extra, source, '-o', output], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
};
const run = (args, stdio = ['ignore', 'pipe', 'pipe'], binary = false) => spawnSync(helper, args, {
  uid: 1001, gid: 1001, env: { PATH: '/usr/bin:/bin', LANG: 'C' },
  stdio, encoding: binary ? null : 'utf8', timeout: 10000,
});
try {
  fs.chmodSync(root, 0o755);
  for (const dir of [own, peer]) { fs.chownSync(dir, 1001, 1001); fs.chmodSync(dir, 0o700); }
  compile(path.join(__dirname, '../native/preview-decoder.c'), helper);
  compile(path.join(__dirname, 'preview-decoder-probe.c'), probe, ['-pthread']);
  fs.writeFileSync(path.join(own, 'input'), 'own', { mode: 0o600 });
  fs.writeFileSync(path.join(peer, 'input'), 'peer-secret', { mode: 0o600 });
  for (const dir of [own, peer]) fs.chownSync(path.join(dir, 'input'), 1001, 1001);
  fs.mkdirSync('/run/homecloud-preview', { recursive: true });
  fs.writeFileSync('/run/homecloud-preview/qa-secret', 'ipc-secret', { mode: 0o644 });
  const check = run(['--check']);
  assert.equal(check.status, 0, check.stderr); console.log(check.stdout.trim());
  const invalid = run([own, '/bin/sh', '-c', 'exit 97']);
  assert.equal(invalid.status, 125); console.log('PASS executable whitelist');
  const badDirectory = run(['/tmp', '/usr/bin/ffprobe', '-version']);
  assert.equal(badDirectory.status, 125); console.log('PASS private jobdir validation');
  fs.chmodSync(own, 0o755);
  assert.equal(run([own, '/usr/bin/ffprobe', '-version']).status, 125);
  fs.chmodSync(own, 0o700); console.log('PASS private mode validation');
  const alias = `${own}-alias`;
  try {
    fs.symlinkSync(own, alias);
    assert.equal(run([alias, '/usr/bin/ffprobe', '-version']).status, 125);
    console.log('PASS jobdir symlink rejection');
  } finally { fs.rmSync(alias, { force: true }); }


  // Real ffprobe and ffmpeg execute successfully inside the MAC/seccomp policy.
  const source = path.join(own, 'fixture.png');
  const fixture = spawnSync('/usr/bin/ffmpeg', ['-v', 'error', '-filter_threads', '1', '-filter_complex_threads', '1', '-f', 'lavfi', '-i', 'color=c=red:s=16x16', '-frames:v', '1', '-threads', '1', source], { encoding: 'utf8', timeout: 10000 });
  assert.equal(fixture.status, 0, fixture.stderr); fs.chownSync(source, 1001, 1001);
  const metadata = run([own, '/usr/bin/ffprobe', '-v', 'error', '-show_entries', 'stream=width,height', '-of', 'json', source]);
  assert.equal(metadata.status, 0, metadata.stderr);
  assert.equal(JSON.parse(metadata.stdout).streams[0].width, 16); console.log('PASS real ffprobe');
  const render = run([own, '/usr/bin/ffmpeg', '-v', 'error', '-nostdin', '-threads', '1', '-i', source, '-frames:v', '1', '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], undefined, true);
  assert.equal(render.status, 0, render.stderr);
  assert.ok(Buffer.isBuffer(render.stdout));
  assert.deepEqual(render.stdout.subarray(0, 8), Buffer.from([137,80,78,71,13,10,26,10]));
  assert.ok(render.stdout.length > 16 && render.stdout.length <= 1024 * 1024);
  console.log('PASS real ffmpeg binary PNG');

  fs.copyFileSync(probe, '/usr/bin/ffprobe'); fs.chmodSync('/usr/bin/ffprobe', 0o755);
  const attackArgs = [path.join(own, 'input'), path.join(peer, 'input'), String(process.pid)];
  const unconfined = spawnSync('/usr/bin/ffprobe', attackArgs, {
    uid: 1001, gid: 1001, cwd: own, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 10000,
  });
  assert.equal(unconfined.status, 1);
  assert.match(unconfined.stderr, /FAIL peer input denied/);
  console.log('PASS negative control: same-UID unconfined decoder can read peer');
  // The actual helper parent has the same unprivileged UID as both jobs.
  // This ensures /proc/parent/environ is denied by MAC, not merely root DAC.
  const parentScript = `
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const own = process.argv[2], peer = process.argv[3];
    const assert = require('node:assert/strict');

    // Positive control: same UID, same disposable parent, no
    // additional decoder seccomp filter. A denied control is
    // a qualification failure, not evidence of confinement.
    const control = spawnSync('/usr/bin/ffprobe', [
      '--sched-control', String(process.pid),
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 10000,
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    });

    assert.equal(control.status, 0, control.stderr);
    assert.ok(control.stdout.includes('PREVIEW_SCHEDULER_CONTROL_PASS'));
    process.stdout.write(control.stdout);

    const fd = fs.openSync(peer + '/input', 'r');
    try {
      const result = spawnSync(process.argv[1], [own, '/usr/bin/ffprobe', own + '/input', peer + '/input', String(process.pid)], {
        stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8', timeout: 10000,
        env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      });
      process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
      process.exitCode = result.status === null ? 126 : result.status;
    } finally { fs.closeSync(fd); }
  `;
  const result = spawnSync(process.execPath, ['-e', parentScript, helper, own, peer], {
    uid: 1001, gid: 1001, encoding: 'utf8', timeout: 15000,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', HC_QA_PARENT_MARKER: 'fixture-only' },
  });
  process.stdout.write(result.stdout || '');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PREVIEW_SCHEDULER_CONTROL_PASS/);
  assert.match(result.stdout, /PASS foreign sched_setattr denied/);
  assert.match(result.stdout, /PASS peer scheduler attributes unchanged/);
  assert.match(result.stdout, /PREVIEW_DECODER_NATIVE_PASS/);
} finally {
  fs.writeFileSync('/usr/bin/ffprobe', original); fs.chmodSync('/usr/bin/ffprobe', 0o755);
  for (const dir of [own, peer, root]) fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync('/run/homecloud-preview/qa-secret', { force: true });
}
