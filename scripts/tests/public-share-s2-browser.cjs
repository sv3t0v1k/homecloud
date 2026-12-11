'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createReadStream } = require('node:fs')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { setTimeout: delay } = require('node:timers/promises')

const exec = promisify(execFile)
const timeout = 30000
const sha256Pattern = /^[a-f0-9]{64}$/

const zipReader = `
import hashlib
import json
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1]) as archive:
    entries = archive.infolist()
    assert len(entries) <= 10000 and len(set(entry.filename for entry in entries)) == len(entries)
    assert sum(entry.file_size for entry in entries) <= 64 * 1024 * 1024
    result = []
    for entry in entries:
        name = entry.filename
        if name == "./" and entry.is_dir():
            continue
        assert name and not name.startswith("/") and chr(92) not in name
        assert all(part not in ("", ".", "..") for part in name.rstrip("/").split("/"))
        if entry.is_dir():
            result.append({"name": name, "directory": True})
            continue
        digest = hashlib.sha256()
        with archive.open(entry) as content:
            for chunk in iter(lambda: content.read(256 * 1024), b""):
                digest.update(chunk)
        result.append({"name": name, "sha256": digest.hexdigest()})
    print(json.dumps(result, ensure_ascii=False))
`

async function readFixture() {
  const file = process.env.HOMECLOUD_S2_BROWSER_FIXTURE
  if (!file) throw new Error('Требуется HOMECLOUD_S2_BROWSER_FIXTURE')
  const fixture = JSON.parse(await fs.readFile(file, 'utf8'))
  const url = new URL(fixture.origin)
  assert.equal(url.protocol, 'https:')
  assert.equal(url.href, url.origin + '/')
  const cases = ['direct', 'password', 'child', 'zip']
  for (const name of ['html', 'svg']) {
    if (fixture[name]) cases.push(name)
  }
  for (const kind of cases) {
    const item = fixture[kind]
    assert.match(item.token, /^[a-zA-Z0-9_-]+$/)
    assert.equal(typeof item.name, 'string')
    assert.ok(item.name.length > 0)
    if (kind === 'zip') {
      assert.ok(Array.isArray(item.members) && item.members.length > 0)
      for (const member of item.members) {
        assert.equal(typeof member.name, 'string')
        if (member.directory) assert.ok(member.name.endsWith('/'))
        else assert.match(member.sha256, sha256Pattern)
      }
    } else {
      assert.match(item.sha256, sha256Pattern)
    }
  }
  assert.equal(typeof fixture.password.password, 'string')
  assert.ok(fixture.password.password.length > 0)
  return { origin: url.origin, fixture, cases }
}

async function hashFile(filePath) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) digest.update(chunk)
  return digest.digest('hex')
}

function downloadHeaders(session, url) {
  let requestId
  let response
  session.on('Network.requestWillBeSent', (event) => {
    if (event.request.method === 'POST' && new URL(event.request.url).pathname === url.pathname) {
      requestId = event.requestId
    }
  })
  function capture(id, status, headers) {
    if (id !== requestId) return
    response = {
      status,
      headers: Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
      ),
    }
  }
  session.on('Network.responseReceivedExtraInfo', (event) => {
    capture(event.requestId, event.statusCode, event.headers)
  })
  session.on('Network.responseReceived', (event) => {
    capture(event.requestId, event.response.status, event.response.headers)
  })
  return () => response
}

function assertAttachment(response, item, kind) {
  assert.equal(response?.status, 200, 'Ожидался HTTP 200 для скачивания')
  const headers = response.headers
  assert.match(headers['content-disposition'], /^attachment\s*;/i)
  assert.match(headers['content-disposition'], /filename\*\s*=/i)
  assert.match(headers['cache-control'], /(?:^|,)\s*no-store\s*(?:,|$)/i)
  assert.equal(headers['x-content-type-options'], 'nosniff')
  if (kind === 'zip') assert.match(headers['content-type'], /^application\/zip(?:$|;)/i)
  if (item.mimeType) assert.equal(headers['content-type'].split(';')[0], item.mimeType)
}

async function validateZip(filePath, expected) {
  const { stdout } = await exec('python3', ['-c', zipReader, filePath], {
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  })
  const order = (left, right) => left.name.localeCompare(right.name)
  const actual = JSON.parse(stdout)
  assert.deepEqual(actual.sort(order), [...expected].sort(order), 'Состав и SHA-256 ZIP')
  return { entries: actual.length, files: actual.filter((member) => !member.directory).length, crc: 'PASS' }
}

async function runCase(browser, tempDir, origin, item, kind) {
  const context = await browser.newContext({ acceptDownloads: true })
  let stage = 'page'
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(timeout)
    const pageUrl = new URL('/share/' + encodeURIComponent(item.token), origin)
    const postUrl = new URL('/api/v1/sharing/public/' + encodeURIComponent(item.token) + '/download', origin)
    const session = await context.newCDPSession(page)
    const getHeaders = downloadHeaders(session, postUrl)
    await session.send('Network.enable')

    const initial = await page.goto(pageUrl.href)
    assert.equal(initial?.status(), 200)
    assert.match(initial.headers()['content-security-policy'], /frame-ancestors 'none'/)
    stage = 'password'
    if (item.password) {
      assert.equal(await page.getByRole('button', { name: 'Скачать файл', exact: true }).count(), 0)
      await page.getByLabel('Пароль ссылки').fill(item.password)
      await page.getByRole('button', { name: 'Открыть доступ', exact: true }).click()
    }

    stage = 'folder navigation'
    for (const folder of item.folders || []) {
      await page.getByRole('button', { name: 'Открыть ' + folder, exact: true }).click()
    }
    const label = kind === 'zip'
      ? 'Скачать всю общую папку ZIP'
      : kind === 'child' ? 'Скачать ' + item.name : 'Скачать файл'
    stage = 'browser download'
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout }),
      page.getByRole('button', { name: label, exact: true }).click(),
    ])
    await download.saveAs(path.join(tempDir, kind))
    assert.equal(await download.failure(), null)
    assert.equal(download.suggestedFilename(), item.name)
    assert.equal(new URL(page.url()).pathname, pageUrl.pathname)
    stage = 'attachment headers'
    assertAttachment(getHeaders(), item, kind)

    stage = 'download integrity'

    if (kind === 'zip') return await validateZip(path.join(tempDir, kind), item.members)
    const sha256 = await hashFile(path.join(tempDir, kind))
    assert.equal(sha256, item.sha256)
    return { sha256 }
  } catch {
    // Playwright errors can include the private share URL. Keep only the stage.
    throw new Error(stage)
  } finally {
    await context.close()
  }
}

async function main() {
  const { origin, fixture, cases } = await readFixture()
  const { chromium } = require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE || 'playwright')
  const args = ['--no-proxy-server']
  const resolver = process.env.HOMECLOUD_S2_HOST_RESOLVER_RULES
  if (resolver) args.push('--host-resolver-rules=' + resolver)
  const spki = process.env.HOMECLOUD_S2_TLS_SPKI
  if (spki) {
    assert.match(spki, /^[A-Za-z0-9+/]{43}=$/)
    args.push('--ignore-certificate-errors-spki-list=' + spki)
  }
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homecloud-share-s2-'))
  let browser
  try {
    browser = await chromium.launch({ headless: true, args })
    const checks = []
    for (const kind of cases) {
      // All profiles share the VM ingress IP and its public attempt budget.
      if (kind === 'zip') await delay(61000)
      try {
        const result = await runCase(browser, tempDir, origin, fixture[kind], kind)
        checks.push({ kind, outcome: 'PASS', filename: true, attachment: true, ...result })
      } catch (error) {
        // Only report stage values assigned by this script.
        const stages = ['page', 'password', 'folder navigation', 'browser download', 'attachment headers', 'download integrity']
        const stage = stages.includes(error?.message) ? error.message : 'browser context'
        console.error(JSON.stringify({ kind, outcome: 'FAIL', stage }))
        process.exitCode = 1
        break
      }
    }
    console.log(JSON.stringify({ browser: browser.version(), https: true, checks }))
  } finally {
    await browser?.close()
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}

main().catch(() => {
  console.error('Ошибка конфигурации или запуска HTTPS-проверки S2')
  process.exitCode = 1
})
