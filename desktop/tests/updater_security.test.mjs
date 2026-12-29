import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, defaults, load } from '../out/config.js'
import { httpUrl, updateUrl, Updater } from '../out/updater.js'
import { TEST_PUBLIC_KEY_SPKI_B64, signManifest } from './manifestSign.mjs'

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'attention-security-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('updater refuses numeric, hex and malformed-slash bypasses before URL normalization', () => {
  for (const url of [
    '//2130706433:8814/feed', '//0x7f000001:8814/local.zip',
    'http:///127.0.0.1/', 'http:127.0.0.1/a', 'http:/127.0.0.1/a',
    'https:///example.com/feed', 'https:example.com/feed', '///127.0.0.1/feed',
    'http://0177.0.0.1/', 'http://127.0.0.1./', 'https://[0:0:0:0:0:0:0:1]/feed',
  ]) {
    assert.throws(() => updateUrl(url, 'http://127.0.0.1:8814/feed'), url)
    if (url.startsWith('//') || url.includes('2130706433') || url.includes('0x7f')) {
      assert.throws(() => updateUrl(url, 'https://example.com/feed'), url + ' @ https')
    }
  }
  assert.equal(updateUrl('//127.0.0.1:8814/feed', 'http://127.0.0.1:8814/feed'), 'http://127.0.0.1:8814/feed')
})

test('updater revalidates protocol-relative redirect hops from a local manifest', async t => {
  const dir = await temp(t)
  const server = createServer((req, res) => {
    const port = server.address().port
    if (req.url === '/numeric') return res.writeHead(302, { Location: `//2130706433:${port}/feed` }).end()
    if (req.url === '/hex') return res.writeHead(302, { Location: `//0x7f000001:${port}/local.zip` }).end()
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const updater = new Updater({ app: join(dir, 'Attention.app'), platform: 'darwin', arch: 'arm64', version: '1.0.4',
    portable: false, local: dir, notify: () => {} })
  for (const path of ['/numeric', '/hex']) {
    const state = await updater.check(`http://127.0.0.1:${server.address().port}${path}`)
    assert.equal(state.phase, 'error', path)
    assert.match(state.error, /更新地址无效/)
  }
})

test('legacy LAN HTTP updateUrl is isolated on load while credentials and mandatory floor survive', async t => {
  const dir = await temp(t), file = join(dir, 'preferences.json')
  const store = {
    available: () => true,
    encrypt: (value) => Buffer.from('sealed:' + value).toString('base64'),
    decrypt: (value) => Buffer.from(value, 'base64').toString('utf8').replace(/^sealed:/, ''),
  }
  await writeFile(file, JSON.stringify({
    relayUrl: 'https://relay.example.org', updateUrl: 'http://update.example.invalid:8814/updates/latest.json',
    autoCheckUpdates: false, aiMode: 'custom', customProvider: 'openai', customBaseUrl: 'https://api.deepseek.com/v1',
    customModel: 'deepseek-chat', authServerUrl: 'https://auth.example.org', authTokenOrigin: 'https://auth.example.org',
    mandatoryMinVersion: '1.3.0', encrypted: store.encrypt('relay-secret-legacy'),
    customEncrypted: store.encrypt('sk-custom-legacy-123456'), authEncrypted: store.encrypt('auth-token-legacy'),
  }))
  const warnings = []
  const original = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  let prefs
  try { prefs = await load(file, store) } finally { console.warn = original }
  assert.equal(prefs.updateUrl, '')
  assert.equal(prefs.autoCheckUpdates, false)
  assert.equal(prefs.relayUrl, 'https://relay.example.org')
  assert.equal(prefs.relayToken, 'relay-secret-legacy')
  assert.equal(prefs.customApiKey, 'sk-custom-legacy-123456')
  assert.equal(prefs.authToken, 'auth-token-legacy')
  assert.equal(prefs.customProvider, 'openai')
  assert.equal(prefs.customBaseUrl, 'https://api.deepseek.com/v1')
  assert.equal(prefs.customModel, 'deepseek-chat')
  assert.equal(prefs.authServerUrl, 'https://auth.example.org')
  assert.equal(prefs.authTokenOrigin, 'https://auth.example.org')
  assert.equal(prefs.mandatoryMinVersion, '1.3.0')
  assert.equal(warnings.length, 1)
  assert.ok(!warnings[0].includes('update.example.invalid') && !warnings[0].includes('legacy'))
  assert.throws(() => apply(defaults, { updateUrl: 'http://update.example.invalid:8814/updates/latest.json' }))
  assert.throws(() => updateUrl('http://update.example.invalid:8814/updates/latest.json'))
  assert.equal(httpUrl('http://relay.example.invalid:8814'), 'http://relay.example.invalid:8814/')
  assert.equal(apply(defaults, { updateUrl: 'https://updates.example.org/latest.json' }).updateUrl,
    'https://updates.example.org/latest.json')
})

test('valid HTTPS updateUrl still loads without diagnostics', async t => {
  const dir = await temp(t), file = join(dir, 'preferences.json')
  await writeFile(file, JSON.stringify({ relayUrl: 'https://relay.example.org', updateUrl: 'https://updates.example.org/latest.json' }))
  const prefs = await load(file, { available: () => true })
  assert.equal(prefs.updateUrl, 'https://updates.example.org/latest.json')
})

test('cross-host presigned 302 keeps the .sig on the feed URL and fails closed on 403/404', async t => {
  const dir = await temp(t)
  const manifestBytes = Buffer.from(JSON.stringify({ version: '1.0.5', platforms: { 'darwin-arm64': {
    kind: 'zip', url: 'pack.bin', size: 10, sha256: '0'.repeat(64) } } }))
  const state = { sigStatus: 200, originSigStatus: 302 }
  const cdnHits = []
  // The CDN hostname differs from the feed hostname, like objects.githubusercontent.com vs github.com.
  const cdn = createServer((req, res) => {
    cdnHits.push(req.url)
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/objects/uuid-manifest' && url.searchParams.get('sig') === 'manifest-token')
      return res.end(manifestBytes)
    if (url.pathname === '/objects/uuid-sig' && url.searchParams.get('sig') === 'sig-token') {
      if (state.sigStatus !== 200) return res.writeHead(state.sigStatus).end()
      return res.end(signManifest(manifestBytes))
    }
    res.writeHead(403).end()  // a presigned object URL never serves a sibling .sig path
  })
  cdn.listen(0, '127.0.0.1')
  await once(cdn, 'listening')
  t.after(() => cdn.close())
  const cdnBase = 'http://127.0.0.1:' + cdn.address().port
  const origin = createServer((req, res) => {
    if (req.url === '/releases/latest.json')
      return res.writeHead(302, { Location: cdnBase + '/objects/uuid-manifest?sig=manifest-token' }).end()
    if (req.url === '/releases/latest.json.sig') {
      if (state.originSigStatus !== 302) return res.writeHead(state.originSigStatus).end()
      return res.writeHead(302, { Location: cdnBase + '/objects/uuid-sig?sig=sig-token' }).end()
    }
    res.writeHead(404).end()
  })
  origin.listen(0, 'localhost')
  await once(origin, 'listening')
  t.after(() => origin.close())
  const updater = new Updater({ app: join(dir, 'Attention.app'), platform: 'darwin', arch: 'arm64',
    version: '1.0.4', portable: false, local: dir, publicKeySpkiDerB64: TEST_PUBLIC_KEY_SPKI_B64, notify: () => {} })
  const feed = 'http://localhost:' + origin.address().port + '/releases/latest.json'
  const offer = await updater.check(feed)
  assert.equal(offer.phase, 'available', offer.error)
  assert.equal(offer.latestVersion, '1.0.5')
  assert.ok(!cdnHits.some(url => url.includes('uuid-manifest.sig')), 'never appends .sig to the presigned CDN path')
  assert.ok(cdnHits.includes('/objects/uuid-sig?sig=sig-token'), 'the .sig followed its own redirect')
  for (const status of [403, 404]) {
    state.sigStatus = status
    const s = await updater.check(feed)
    assert.equal(s.phase, 'error', 'CDN .sig ' + status)
    assert.match(s.error, /更新服务器返回/, 'CDN .sig ' + status)
  }
  state.sigStatus = 200
  state.originSigStatus = 404
  const missing = await updater.check(feed)
  assert.equal(missing.phase, 'error')
  assert.match(missing.error, /更新服务器返回 404/)
})
