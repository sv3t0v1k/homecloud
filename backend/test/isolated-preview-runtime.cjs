// Реальный Unix socket и реальные FFmpeg/ffprobe. Запускается в Linux sandbox.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { checkPreviewHealth } = require('../dist/previews/isolated-preview/healthcheck');
const { renderIsolatedPreview } = require('../dist/previews/isolated-preview/client');
const { startPreviewWorker } = require('../dist/previews/isolated-preview/worker');
const socketPath = '/run/homecloud-preview/worker.sock';
let worker;
const pngSignature = Buffer.from([137,80,78,71,13,10,26,10]);

function fixture(format, width = 64, height = 48) {
  const args = ['-v', 'error', '-filter_threads', '1', '-filter_complex_threads', '1', '-f', 'lavfi', '-i', `color=c=red:s=${width}x${height}:r=10`, '-threads', '1'];
  if (format === 'mov') args.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709');
  if (format === 'png') args.push('-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1');
  else if (format === 'webm' || format === 'matroska') args.push('-t', '0.2', '-c:v', 'libvpx', '-f', format, 'pipe:1');
  else args.push('-t', '0.2', '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', format, 'pipe:1');
  return execFileSync('ffmpeg', args, { maxBuffer: 8 * 1024 * 1024 });
}
function exchange(bytes, end = true) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks = [];
    socket.on('error', error => error.code === 'EPIPE' || error.code === 'ECONNRESET' ? resolve(Buffer.alloc(0)) : reject(error));
    socket.on('connect', () => end ? socket.end(bytes) : socket.write(bytes));
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('close', () => resolve(Buffer.concat(chunks)));
  });
}
function packet(bytes) {
  const header = Buffer.alloc(8);
  header.write('HCP1'); header.writeUInt32BE(bytes.length, 4);
  return Buffer.concat([header, bytes]);
}
after(async () => { if (worker) await worker.close(); });

test('запускает реальный worker с приватным Unix socket', async () => {
  worker = await startPreviewWorker();
  const stat = await fs.stat(socketPath);
  assert.equal(stat.isSocket(), true);
  assert.equal(stat.mode & 0o777, 0o600);
  await checkPreviewHealth();
});
for (const format of ['png', 'mp4', 'mov', 'webm']) {
  test(`${format} → ограниченный декодируемый PNG через IPC`, async () => {
    const output = await renderIsolatedPreview(fixture(format));
    assert.deepEqual(output.subarray(0, 8), pngSignature);
    assert.ok(output.length <= 1048576);
    const meta = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-threads', '1', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', '-i', 'pipe:0'], { input: output }));
    assert.equal(meta.streams[0].codec_name, 'png');
    assert.ok(meta.streams[0].width > 0 && meta.streams[0].width <= 640);
    assert.ok(meta.streams[0].height > 0 && meta.streams[0].height <= 640);
  });
}
test('уменьшает большую картинку до 640×360', async () => {
  const output = await renderIsolatedPreview(fixture('png', 1920, 1080));
  assert.equal(output.readUInt32BE(16), 640);
  assert.equal(output.readUInt32BE(20), 360);
});
test('отклоняет слишком большое исходное разрешение', async () => {
  await assert.rejects(renderIsolatedPreview(fixture('png', 4098, 24)));
  await assert.rejects(renderIsolatedPreview(fixture('png', 24, 2306)));
});

// T-04 / T-08: проверка реального контейнера, а не только фильтра.

const geometryDecoders =
  'png,mjpeg,webp,gif,h264,hevc,vp8,vp9,av1,libdav1d,mpeg4,aac,opus,vorbis';

function geometryInputOptions(codecs = geometryDecoders) {
  return [
    '-protocol_whitelist', 'file',
    '-format_whitelist', 'mov',
    '-codec_whitelist', codecs,
    '-probesize', '5242880',
    '-analyzeduration', '1000000',
    '-max_alloc', '33554432',
    '-max_pixels', '9437184',
    '-threads', '1',
    '-f', 'mov',
  ];
}

function geometryFrame(width, height) {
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

function geometryContainer(frames) {
  return execFileSync('ffmpeg', [
    '-v', 'error',
    '-threads', '1',
    '-f', 'h264',
    '-i', 'pipe:0',
    '-map', '0:v:0',
    '-c:v', 'copy',
    '-tag:v', 'avc3',
    '-movflags', 'frag_keyframe+empty_moov',
    '-f', 'mp4', 'pipe:1',
  ], {
    input: Buffer.concat(frames),
    maxBuffer: 8 * 1024 * 1024,
  });
}

function geometryCommand(command, args) {
  const result = spawnSync(command, args, {
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024,
  });

  assert.ifError(result.error);
  assert.equal(result.signal, null);

  return result;
}

function geometryProbe(file, codecs = geometryDecoders) {
  return geometryCommand('ffprobe', [
    '-v', 'error',
    ...geometryInputOptions(codecs),
    '-select_streams', 'v:0',
    '-show_entries',
    'stream=width,height,codec_name:stream_side_data=rotation',
    '-of', 'json',
    file,
  ]);
}

function geometryControl(file, autorotate = false) {
  return geometryCommand('ffmpeg', [
    '-nostdin', '-v', 'error', '-xerror',
    ...geometryInputOptions(),
    '-reinit_filter', '1',
    '-drop_changed', '0',
    ...(autorotate ? [] : ['-noautorotate']),
    '-an', '-discard:a', 'all',
    '-i', file,
    '-map', '0:v:0',
    '-an', '-sn', '-dn',
    '-frames:v', '1',
    '-filter_threads', '1',
    '-filter_complex_threads', '1',
    '-vf', 'null',
    '-threads', '1',
    '-c:v', 'png',
    '-pix_fmt', 'rgb24',
    '-f', 'image2pipe', 'pipe:1',
  ]);
}

function pngGeometry(bytes) {
  assert.ok(bytes.length >= 24);

  assert.deepEqual(
    bytes.subarray(0, 8),
    pngSignature,
  );

  return [
    bytes.readUInt32BE(16),
    bytes.readUInt32BE(20),
  ];
}

async function withGeometryFixture(bytes, run) {
  assert.ok(bytes.length > 0);
  assert.ok(bytes.length <= 5242880);

  const root = await fs.mkdtemp('/tmp/hc-geometry-');
  const file = `${root}/input.mp4`;

  try {
    await fs.writeFile(file, bytes, {
      mode: 0o600,
      flag: 'wx',
    });

    return await run(file);
  } finally {
    await fs.rm(root, {
      recursive: true,
      force: true,
    });
  }
}

for (const [first, second] of [
  [[64, 48], [128, 96]],
  [[128, 96], [64, 48]],
]) {
  test(
    `T-04: MP4 ${first.join('x')} → ${second.join('x')}, первый кадр`,
    async () => {
      const input = geometryContainer([
        geometryFrame(...first),
        geometryFrame(...second),
      ]);

      await withGeometryFixture(input, async file => {
        const probe = geometryProbe(file);

        assert.equal(
          probe.status, 0,
          probe.stderr.toString(),
        );

        assert.equal(probe.stderr.length, 0);

        const stream = JSON.parse(
          probe.stdout.toString('utf8'),
        ).streams[0];

        assert.deepEqual(
          [stream.width, stream.height],
          second,
        );

        const control = geometryControl(file);

        assert.equal(control.status, 0);
        assert.equal(control.stderr.length, 0);

        assert.deepEqual(
          pngGeometry(control.stdout),
          first,
        );

        const output = await renderIsolatedPreview(input);

        assert.deepEqual(pngGeometry(output), first);
      });
    },
  );
}

for (const dimensions of [
  [4098, 24],
  [24, 2306],
]) {
  test(
    `T-04: допустимые метаданные, недопустимый кадр ${dimensions.join('x')}`,
    async () => {
      const input = geometryContainer([
        geometryFrame(...dimensions),
        geometryFrame(64, 48),
      ]);

      await withGeometryFixture(input, async file => {
        const probe = geometryProbe(file);

        assert.equal(
          probe.status, 0,
          probe.stderr.toString(),
        );

        assert.equal(probe.stderr.length, 0);

        const stream = JSON.parse(
          probe.stdout.toString('utf8'),
        ).streams[0];

        // Доказываем прохождение предварительной проверки.
        assert.deepEqual(
          [stream.width, stream.height],
          [64, 48],
        );

        // Контроль без production-фильтра:
        // действительно декодируется недопустимый первый кадр.
        const control = geometryControl(file);

        assert.equal(control.status, 0);
        assert.equal(control.stderr.length, 0);

        assert.deepEqual(
          pngGeometry(control.stdout),
          dimensions,
        );

        // Полный production IPC, native helper, FFmpeg.
        await assert.rejects(
          renderIsolatedPreview(input),
        );

        await cleaned();

        // Отказ не повреждает следующие задания.
        assert.deepEqual(
          pngGeometry(
            await renderIsolatedPreview(fixture('mp4')),
          ),
          [64, 48],
        );
      });
    },
  );
}

test('неподдерживаемый PCM даёт отказ IPC', async () => {
  const input = execFileSync('ffmpeg', [
    '-v', 'error',
    '-filter_threads', '1',
    '-filter_complex_threads', '1',
    '-f', 'lavfi',
    '-i', 'color=c=red:s=64x48:r=10',
    '-f', 'lavfi',
    '-i', 'sine=frequency=440:sample_rate=48000',
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-t', '0.2',
    '-threads', '1',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-c:a', 'pcm_s16le',
    '-movflags', 'frag_keyframe+empty_moov',
    '-f', 'mov', 'pipe:1',
  ]);

  await withGeometryFixture(input, async file => {
    const allowed = geometryProbe(
      file,
      geometryDecoders + ',pcm_s16le',
    );

    assert.equal(
      allowed.status, 0,
      allowed.stderr.toString(),
    );

    assert.equal(allowed.stderr.length, 0);

    const strict = geometryProbe(file);

    // PCM исключён из production whitelist.
    assert.notEqual(
      strict.status, 0,
      strict.stderr.toString(),
    );

    assert.match(
      strict.stderr.toString(),
      /not on whitelist/i,
    );

    await assert.rejects(
      renderIsolatedPreview(input),
    );

    await cleaned();
  });
});

test('ffprobe exit 0 при ошибке stderr не допускает выдачу PNG', async () => {
  const frame = geometryFrame(64, 48);

  const valid = geometryContainer([
    frame, frame, frame,
  ]);

  await withGeometryFixture(valid, async file => {
    const probe = geometryProbe(file);

    assert.equal(probe.status, 0);
    assert.equal(probe.stderr.length, 0);

    assert.deepEqual(
      pngGeometry(await renderIsolatedPreview(valid)),
      [64, 48],
    );
  });

  // Locate actual fragmented MP4 media data.
  const media = [];

  for (let offset = 0; offset < valid.length;) {
    assert.ok(offset + 8 <= valid.length);

    const size = valid.readUInt32BE(offset);
    const type = valid.toString(
      'ascii', offset + 4, offset + 8,
    );

    assert.ok(size >= 8);
    assert.ok(offset + size <= valid.length);

    if (type === 'mdat') {
      media.push({
        start: offset + 8,
        end: offset + size,
      });
    }

    offset += size;
  }

  assert.equal(media.length, 3);

  const diagnostics = [];
  let qualified = 0;

  // Fixed malformed NAL lengths, preserving MP4 boxes.
  for (const index of [1, 0, 2]) {
    const sample = media[index];

    assert.ok(sample.end - sample.start > 4);

    const corrupted = Buffer.from(valid);

    corrupted.writeUInt32BE(
      0x7fffffff, sample.start,
    );

    await withGeometryFixture(corrupted, async file => {
      const probe = geometryProbe(file);

      let stream;

      try {
        stream = JSON.parse(
          probe.stdout.toString('utf8'),
        ).streams[0];
      } catch {}

      diagnostics.push({
        index,
        status: probe.status,
        stderr: probe.stderr.toString(),
        width: stream?.width,
        height: stream?.height,
      });

      // Every pinned fixture must prove exit-0/stderr
      // with admissible metadata.
      assert.equal(probe.status, 0, probe.stderr.toString());
      assert.ok(probe.stderr.length > 0);
      assert.equal(stream?.width, 64);
      assert.equal(stream?.height, 48);

      assert.match(
        probe.stderr.toString(),
        /Invalid NAL unit size|Error splitting|missing picture/i,
      );

      await assert.rejects(
        renderIsolatedPreview(corrupted),
      );

      await cleaned();

      qualified += 1;
    });
  }

  console.log(
    'STDERR_EXIT_ZERO_FIXTURE_DIAGNOSTICS',
    JSON.stringify(diagnostics),
  );

  // All three deterministic fixtures are mandatory.
  assert.equal(
    qualified, 3,
    'All three exit-0 stderr fixtures must qualify',
  );

  assert.deepEqual(
    pngGeometry(
      await renderIsolatedPreview(valid),
    ),
    [64, 48],
  );
});

test('T-08: rotation metadata 90 не меняет исходную геометрию preview', async () => {
  await withGeometryFixture(
    fixture('mp4'),
    async original => {
      const rotated = execFileSync('ffmpeg', [
        '-v', 'error',
        '-display_rotation:v:0', '90',
        '-i', original,
        '-map', '0:v:0',
        '-c:v', 'copy',
        '-movflags', 'frag_keyframe+empty_moov',
        '-f', 'mp4', 'pipe:1',
      ]);

      await withGeometryFixture(rotated, async file => {
        const probe = geometryProbe(file);

        assert.equal(
          probe.status, 0,
          probe.stderr.toString(),
        );

        assert.equal(probe.stderr.length, 0);

        const stream = JSON.parse(
          probe.stdout.toString('utf8'),
        ).streams[0];

        assert.deepEqual(
          [stream.width, stream.height],
          [64, 48],
        );

        assert.ok(
          stream.side_data_list?.some(
            value => Math.abs(value.rotation) === 90,
          ),
          'Rotation metadata must actually exist',
        );

        const rotatedControl = geometryControl(
          file, true,
        );

        assert.equal(rotatedControl.status, 0);
        assert.equal(rotatedControl.stderr.length, 0);

        assert.deepEqual(
          pngGeometry(rotatedControl.stdout),
          [48, 64],
        );

        // Production отключает autorotate намеренно.
        const output = await renderIsolatedPreview(rotated);

        assert.deepEqual(
          pngGeometry(output),
          [64, 48],
        );
      });
    },
  );
});

test('строгий контракт отклоняет реальные Matroska и неподдерживаемые BMFF brands', async () => {
  const matroska = fixture('matroska');

  // Контроль: fixture является настоящим декодируемым Matroska.
  const meta = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name',
    '-select_streams', 'v:0', '-of', 'json', '-i', 'pipe:0',
  ], { input: matroska }));

  assert.equal(meta.streams[0].codec_name, 'vp8');

  await assert.rejects(renderIsolatedPreview(matroska));

  const mp4 = fixture('mp4');
  const forged = Buffer.from(mp4);

  assert.equal(forged.toString('latin1', 4, 8), 'ftyp');

  forged.write('heic', 8, 'latin1');

  await assert.rejects(renderIsolatedPreview(forged));
  await cleaned();

  // Негативные fixtures не повреждают последующие задания.
  assert.deepEqual(
    pngGeometry(await renderIsolatedPreview(mp4)),
    [64, 48],
  );
});

test('отклоняет повреждённые изображения, видео и неподдерживаемые форматы', async () => {
  for (const data of [Buffer.from('hello'), pngSignature, Buffer.from('0000ftypisom'), Buffer.from('#EXTM3U\nhttp://192.0.2.1/secret')]) {
    await assert.rejects(renderIsolatedPreview(data));
  }
});
test('клиент ограничивает размер до соединения с worker', async () => {
  await assert.rejects(renderIsolatedPreview(Buffer.alloc(5242881)));
  await assert.rejects(renderIsolatedPreview(Buffer.alloc(0)));
});
test('неверная версия и длина IPC не доходят до декодера', async () => {
  for (const header of [Buffer.from('c8c3d0b100000001', 'hex'), Buffer.from('HCP2\0\0\0\1'), Buffer.from('HCP1\0\0\0\0'), Buffer.from('HCP1\0\x50\0\1')]) {
    const response = await exchange(header);
    assert.ok(response.length === 0 || (response.length === 8 && response.readUInt32BE(4) === 0));
  }
});
test('короткий пакет и лишние байты получают отказ', async () => {
  const input = fixture('png');
  const truncated = await exchange(packet(input).subarray(0, 12));
  assert.ok(truncated.length === 0 || truncated.readUInt32BE(4) === 0);
  const overlong = await exchange(Buffer.concat([packet(input), Buffer.from('extra')]));
  assert.ok(overlong.length === 0 || overlong.readUInt32BE(4) === 0);
});
test('abort закрывает запрос без успешной выдачи', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(renderIsolatedPreview(fixture('png'), controller.signal));
});
test('две активные работы и восемь ожидающих ограничивают медленные клиенты', async () => {
  const sockets = [];
  try {
    for (let index = 0; index < 10; index++) {
      const socket = net.createConnection(socketPath);
      socket.on('error', () => {});
      await new Promise(resolve => socket.once('connect', resolve));
      socket.write(Buffer.from('HCP1'));
      sockets.push(socket);
    }
    // Health отвечает, даже когда десять media jobs заняты.
    await checkPreviewHealth();
    const response = await exchange(packet(fixture('png')));
    assert.ok(response.length === 0 || response.readUInt32BE(4) === 0);
  } finally {
    await Promise.all(sockets.map(socket => new Promise(resolve => {
      if (socket.destroyed) return resolve();
      socket.once('close', resolve); socket.destroy();
    })));
    await new Promise(resolve => setImmediate(resolve));
  }
});
test('выход более 1 МиБ прекращает реальный FFmpeg и удаляет tmpfs-копию', async () => {
  const input = execFileSync('ffmpeg', ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '640x640', '-i', 'pipe:0', '-filter_threads', '1', '-threads', '1', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], {
    input: randomBytes(640 * 640 * 3), maxBuffer: 2 * 1024 * 1024,
  });
  assert.ok(input.length > 1048576 && input.length < 5242880);
  await assert.rejects(renderIsolatedPreview(input));
  assert.deepEqual((await fs.readdir('/tmp')).filter(name => name.startsWith('hc-preview-')), []);
});
async function children() {
  return (await fs.readFile(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).map(Number);
}
async function decoderPid() {
  for (let attempt = 0; attempt < 200; attempt++) {
    for (const pid of await children()) {
      const name = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
      if (name.includes('/usr/bin/ffprobe') || name.includes('/usr/bin/ffmpeg')) return pid;
    }
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error('Настоящий decoder не был запущен');
}
async function cleaned() {
  for (let attempt = 0; attempt < 200; attempt++) {
    const temporary = (await fs.readdir('/tmp')).filter(name => name.startsWith('hc-preview-'));
    if ((await children()).length === 0 && temporary.length === 0) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Остались процессы или временные файлы');
}
test('abort выполняющегося decoder завершает процесс и удаляет копию', async () => {
  const controller = new AbortController();
  const output = renderIsolatedPreview(fixture('png', 4096, 2304), controller.signal);
  const rejected = assert.rejects(output);
  await decoderPid();
  controller.abort();
  await rejected; await cleaned();
  await renderIsolatedPreview(fixture('png'));
});
test('реально остановленный SIGSTOP decoder убивается по deadline', { timeout: 15000 }, async () => {
  const output = renderIsolatedPreview(fixture('png', 4096, 2304));
  const rejected = assert.rejects(output);
  const pid = await decoderPid();
  process.kill(pid, 'SIGSTOP');
  const started = Date.now();
  await rejected; await cleaned();
  assert.ok(Date.now() - started > 8000 && Date.now() - started < 12000);
  await renderIsolatedPreview(fixture('png'));
});
test('healthcheck проверяет точный IPC-ответ и закрывает соединения', async () => {
  await worker.close(); worker = undefined;

  try {
    await assert.rejects(checkPreviewHealth());

    const valid = Buffer.from('HCA1\0\0\0\0');

    for (const response of [
      null,
      Buffer.from('HCR1\0\0\0\0'),
      valid.subarray(0, 7),
      Buffer.concat([valid, Buffer.from('extra')]),
    ]) {
      const sockets = new Set();
      const server = net.createServer({ allowHalfOpen: true }, socket => {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => sockets.delete(socket));
        socket.on('data', () => {});
        socket.on('end', () => {
          if (response !== null) socket.end(response);
        });
      });

      await new Promise(resolve => server.listen(socketPath, resolve));

      try {
        await assert.rejects(checkPreviewHealth());
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(resolve));
      }
    }

    worker = await startPreviewWorker();

    for (const invalid of [
      Buffer.from('HCH1\0\0\0\1x'),
      Buffer.from('HCH1\0\0\0\0extra'),
      Buffer.from('HCH1\0\0\0'),
    ]) {
      assert.equal((await exchange(invalid)).length, 0);
    }

    const count = async () => (await fs.readdir('/proc/self/fd')).length;
    await checkPreviewHealth();
    await new Promise(resolve => setImmediate(resolve));
    const baseline = await count();

    for (let index = 0; index < 30; index++) {
      await checkPreviewHealth();
    }

    for (let attempt = 0; attempt < 50; attempt++) {
      if (await count() <= baseline) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(await count() <= baseline);
    await cleaned();
  } finally {
    if (!worker) worker = await startPreviewWorker();
  }
});

test('healthcheck отвергает зависший listener и оставшийся socket inode', { timeout: 15000 }, async () => {
  await worker.close(); worker = undefined;

  const child = spawn(
    process.execPath,
    ['/app/dist/previews/isolated-preview/worker.js'],
    { stdio: 'ignore' },
  );

  const exited = new Promise(resolve => child.once('exit', resolve));

  try {
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        await checkPreviewHealth();
        ready = true;
        break;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    assert.ok(ready);

    assert.equal(child.kill('SIGSTOP'), true);
    assert.ok((await fs.stat(socketPath)).isSocket());

    await assert.rejects(checkPreviewHealth());

    assert.equal(child.kill('SIGKILL'), true);
    await exited;

    assert.ok((await fs.stat(socketPath)).isSocket());
    await assert.rejects(checkPreviewHealth());
  } finally {
    child.kill('SIGKILL');
    await exited;
    worker = await startPreviewWorker();
  }
});

test('клиент отклоняет неверную версию, размер и неполный PNG от скомпрометированного worker', async () => {
  await worker.close(); worker = undefined;
  const valid = fixture('png');
  const invalid = Buffer.alloc(45);
  pngSignature.copy(invalid); invalid.writeUInt32BE(13, 8); invalid.write('IHDR', 12);
  invalid.writeUInt32BE(1, 16); invalid.writeUInt32BE(1, 20);
  Buffer.from('0000000049454e44ae426082', 'hex').copy(invalid, 33);
  const forged = Buffer.alloc(8); forged.write('HCR1'); forged.writeUInt32BE(45, 4);
  const aliased = Buffer.alloc(8); Buffer.from('c8c3d2b1', 'hex').copy(aliased); aliased.writeUInt32BE(valid.length, 4);
  const corruptCrc = Buffer.from(valid); corruptCrc[29] ^= 1;
  const goodHeader = Buffer.alloc(8); goodHeader.write('HCR1'); goodHeader.writeUInt32BE(valid.length, 4);
  for (const response of [Buffer.from('HCR2\0\0\0\1x'), Buffer.from('HCR1\0\x10\0\1'), Buffer.from('HCR1\0\0\0\x0812345678'), Buffer.concat([forged, invalid]), Buffer.concat([aliased, valid]), Buffer.concat([goodHeader, corruptCrc])]) {
    const server = net.createServer({ allowHalfOpen: true }, socket => { socket.on('error', () => {}); socket.resume(); socket.on('end', () => socket.end(response)); });
    await new Promise(resolve => server.listen(socketPath, resolve));
    try { await assert.rejects(renderIsolatedPreview(valid)); }
    finally { await new Promise(resolve => server.close(resolve)); }
  }
});
test('аварийный выход настоящего worker закрывает IPC без выдачи изображения', async () => {
  const child = spawn(process.execPath, ['/app/dist/previews/isolated-preview/worker.js'], { stdio: 'ignore' });
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await fs.stat(socketPath).catch(() => null)) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const socket = net.createConnection(socketPath);
    socket.on('error', () => {});
    await new Promise(resolve => socket.once('connect', resolve));
    socket.write(Buffer.from('HCP1'));
    const closed = new Promise(resolve => socket.once('close', resolve));
    const exit = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exit; await closed;
    await assert.rejects(renderIsolatedPreview(fixture('png')));
  } finally { child.kill('SIGKILL'); }
  worker = await startPreviewWorker();
});
test('таймаут медленного клиента освобождает очередь и tmpfs', { timeout: 15000 }, async () => {
  const started = Date.now();
  await exchange(Buffer.from('HCP1'), false);
  assert.ok(Date.now() - started >= 9000);
  assert.ok(Date.now() - started < 12000);
  await renderIsolatedPreview(fixture('png'));
  assert.deepEqual((await fs.readdir('/tmp')).filter(name => name.startsWith('hc-preview-')), []);
});
