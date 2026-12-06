const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');

const filter = process.argv[2] ||
  require('../dist/previews/isolated-preview/worker')
    .PREVIEW_FRAME_FILTER;

assert.ok(filter);

function frame(width, height) {
  return execFileSync('ffmpeg', [
    '-v', 'error',
    '-filter_threads', '1',
    '-f', 'lavfi',
    '-i', `color=c=red:s=${width}x${height}:r=10`,
    '-frames:v', '1',
    '-threads', '1',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-x264-params', 'repeat-headers=1',
    '-f', 'h264', 'pipe:1',
  ]);
}

function decode(input, vf, count = 2) {
  const result = spawnSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-xerror',
    '-nostats', '-progress', 'pipe:1',
    '-max_pixels', '9437184',
    '-max_alloc', '33554432',
    '-threads', '1',
    '-reinit_filter', '1',
    '-drop_changed', '0',
    '-noautorotate',
    '-f', 'h264',
    '-i', 'pipe:0',
    '-map', '0:v:0',
    '-an', '-sn', '-dn',
    '-filter_threads', '1',
    '-vf', vf,
    '-fps_mode', 'passthrough',
    '-frames:v', String(count),
    '-threads', '1',
    '-f', 'null', '-',
  ], {
    input,
    encoding: 'utf8',
    timeout: 10000,
  });

  assert.ifError(result.error);
  assert.equal(result.signal, null);

  return result;
}

test('допустимые кадры и граничные размеры', () => {
  for (const [w, h] of [
    [64, 48],
    [4096, 24],
    [24, 2304],
  ]) {
    const result = decode(frame(w, h), filter, 1);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /frame=1\b/);
  }
});

test('допустимое изменение разрешения', () => {
  const input = Buffer.concat([
    frame(64, 48),
    frame(128, 96),
  ]);

  const result = decode(input, filter);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /frame=2\b/);
});

for (const [w, h] of [
  [4098, 24],
  [24, 2306],
]) {
  test(`отказ при изменении разрешения на ${w}x${h}`, () => {
    const input = Buffer.concat([
      frame(64, 48),
      frame(w, h),
    ]);

    // Отрицательный контроль без ограничения осей.
    const control = decode(input, 'scale=64:48');

    assert.equal(control.status, 0, control.stderr);
    assert.match(control.stdout, /frame=2\b/);

    // Тот же поток, но с production-фильтром.
    const guarded = decode(input, filter);

    assert.notEqual(guarded.status, 0);
    assert.match(
      guarded.stderr,
      /Invalid too big or non positive size/,
    );
  });

  test(`отказ для первого кадра ${w}x${h}`, () => {
    const result = decode(frame(w, h), filter, 1);

    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /Invalid too big or non positive size/,
    );
  });
}
