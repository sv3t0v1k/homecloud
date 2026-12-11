// Это проверки ОС, а не моки. Запускается только в изолированном контейнере.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const { assertPreviewSandbox } = require('../dist/previews/isolated-preview/sandbox');

test('entrypoint проверяет фактические границы sandbox', async () => {
  await assertPreviewSandbox();
});
test('нет маршрута к PostgreSQL, интернету и метаданным облака', async () => {
  for (const host of ['192.0.2.1', '169.254.169.254', '127.0.0.1']) {
    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port: 5432 });
      socket.once('connect', () => { socket.destroy(); reject(new Error('Network accessible')); });
      socket.once('error', () => { socket.destroy(); resolve(); });
      socket.setTimeout(500, () => { socket.destroy(); reject(new Error('Unexpected network timeout')); });
    });
  }
});
test('rootfs не допускает запись, storage и секреты не смонтированы', async () => {
  await assert.rejects(fs.writeFile('/app/forbidden-preview-write', 'x'), { code: 'EROFS' });
  for (const path of ['/var/run/docker.sock', '/etc/homecloud/runtime.env', '/run/secrets', '/storage/.tmp']) {
    // Образ имеет пустой /storage/.tmp: он не является пользовательским томом.
    if (path === '/storage/.tmp') {
      // Runtime имеет пустой каталог, builder может не иметь storage вообще.
      const entries = await fs.readdir(path).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      assert.deepEqual(entries, []);
    }
    else await assert.rejects(fs.stat(path), { code: 'ENOENT' });
  }
});
test('tmpfs действительно ограничен 32 МиБ и не допускает превышения', async () => {
  const file = await fs.open('/tmp/budget-test', 'wx');
  try { await assert.rejects(file.writeFile(Buffer.alloc(33554433)), { code: 'ENOSPC' }); }
  finally { await file.close(); await fs.unlink('/tmp/budget-test'); }
});
