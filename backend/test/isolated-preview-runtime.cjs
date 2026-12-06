// Реальный Unix socket и реальные FFmpeg/ffprobe. Запускается в Linux sandbox.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const { execFileSync, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { renderIsolatedPreview } = require('../dist/previews/isolated-preview/client');
const { startPreviewWorker } = require('../dist/previews/isolated-preview/worker');
const socketPath = '/run/homecloud-preview/worker.sock';
let worker;
const pngSignature = Buffer.from([137,80,78,71,13,10,26,10]);

function fixture(format, width = 64, height = 48) {
  const args = ['-v', 'error', '-filter_threads', '1', '-filter_complex_threads', '1', '-f', 'lavfi', '-i', `color=c=red:s=${width}x${height}:r=10`, '-threads', '1'];
  if (format === 'png') args.push('-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1');
  else if (format === 'webm') args.push('-t', '0.2', '-c:v', 'libvpx', '-f', 'webm', 'pipe:1');
  else args.push('-t', '0.2', '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1');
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
});
for (const format of ['png', 'mp4', 'webm']) {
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
