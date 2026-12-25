// docker run --rm -i --network none --entrypoint node IMAGE - < backend/test/production-image.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');

assert.equal(process.cwd(), '/app');
assert.equal(process.env.NODE_ENV, 'production');
assert.equal(process.getuid(), 1001);

for (const name of [
  'dist/main.js', 'dist/data-source.js', 'dist/users/admin-bootstrap-cli.js',
  'dist/files/file-copy-recovery-cli.js', 'dist/previews/preview-io-worker.js',
  'dist/previews/isolated-preview/worker.js', 'dist/previews/isolated-preview/healthcheck.js',
  'dist/updates/host-test-candidate.js', 'dist/updates/test-build.js',
  'docker/entrypoint.sh', 'docker/copy-root-fence-supervisor.cjs', 'docker/healthcheck.cjs',
  'native/secure-fs.node', 'native/nfs-identity.node', 'native/nfs-append.node', 'dist/external-libraries/nfs-append/nfs-append-writer-entry.js', 'dist/external-libraries/nfs-append/nfs-append-writer-health.js', 'native/preview-decoder', 'node_modules/typeorm/cli.js',
]) {
  assert.ok(fs.statSync(name).isFile(), name);
}
assert.ok(fs.readdirSync('dist/migrations').some(name => /^\d+-.+\.js$/.test(name)));
require('./native/secure-fs.node');
fs.accessSync('native/preview-decoder', fs.constants.X_OK);

for (const name of [
  'src', 'test', 'bench', 'coverage', 'dist-bench',
  'node_modules/jest', 'node_modules/ts-jest', 'node_modules/supertest',
  'node_modules/@nestjs/testing', 'node_modules/eslint',
]) {
  assert.ok(!fs.existsSync(name), name);
}

const entries = fs.readdirSync('dist', { recursive: true });
const forbidden = entries.filter(name =>
  /(?:^|\/)(?:__tests__|__mocks__|tests?|fixtures?|bench|coverage)(?:\/|$)/.test(name) ||
  /(?:\.(?:spec|test)\.js|-fixture\.js|\.map|\.ts|\.tsbuildinfo)$/.test(name));
assert.deepEqual(forbidden, []);
console.log('Production dist JS files:', entries.filter(name => name.endsWith('.js')).length);
