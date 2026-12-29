import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import yazl from 'yazl'
import { Updater } from '../out/updater.js'
import { verifyManifestSignature, MAX_MANIFEST_BYTES } from '../out/manifest_signature.js'
import { UPDATE_PUBLIC_KEY_SPKI_B64 } from '../out/updatePublicKey.js'
import { DesktopController } from '../out/controller.js'
import { apply, defaults } from '../out/config.js'
import { TEST_PUBLIC_KEY_SPKI_B64, signManifest, otherKeyPair } from './manifestSign.mjs'

async function zip(entries) {
  const file = new yazl.ZipFile()
  for (const [name, data, mode] of entries) {
    if (name.endsWith('/')) file.addEmptyDirectory(name, { mode })
    else file.addBuffer(Buffer.from(data), name, { mode })
  }
  file.end()
  return buffer(file.outputStream)
}

const other = otherKeyPair()

test('frozen production key is a valid Ed25519 SPKI key and differs from the test key', () => {
  assert.notEqual(UPDATE_PUBLIC_KEY_SPKI_B64, TEST_PUBLIC_KEY_SPKI_B64)
  const bytes = Buffer.from(JSON.stringify({ version: '1.0.0' }))
  // The production private key is never in the repo, so a test signature must NOT verify
  // against the frozen production public key.
  assert.equal(verifyManifestSignature(bytes, signManifest(bytes), UPDATE_PUBLIC_KEY_SPKI_B64), false)
})

test('verifyManifestSignature accepts the final bytes with one trailing LF and rejects tampering', () => {
  const bytes = Buffer.from(JSON.stringify({ version: '1.0.5', mandatory: true }))
  const sig = signManifest(bytes)
  assert.equal(verifyManifestSignature(bytes, sig, TEST_PUBLIC_KEY_SPKI_B64), true)
  assert.equal(verifyManifestSignature(bytes, sig.replace(/\n$/, ''), TEST_PUBLIC_KEY_SPKI_B64), true)
  // Tamper a single byte of the manifest after signing.
  const tampered = Buffer.from(bytes)
  tampered[0] ^= 0x01
  assert.equal(verifyManifestSignature(tampered, sig, TEST_PUBLIC_KEY_SPKI_B64), false)
  // Wrong public key.
  assert.equal(verifyManifestSignature(bytes, sig, other.publicB64), false)
  // A signature made by a different key over the same bytes.
  assert.equal(verifyManifestSignature(bytes, other.sign(bytes), TEST_PUBLIC_KEY_SPKI_B64), false)
})

test('verifyManifestSignature rejects oversized manifests, bad signature shape and bad keys', () => {
  const bytes = Buffer.from('{}')
  const sig = signManifest(bytes)
  assert.throws(() => verifyManifestSignature(Buffer.alloc(MAX_MANIFEST_BYTES + 1), sig, TEST_PUBLIC_KEY_SPKI_B64), /太大/)
  assert.equal(verifyManifestSignature(Buffer.alloc(MAX_MANIFEST_BYTES), signManifest(Buffer.alloc(MAX_MANIFEST_BYTES)), TEST_PUBLIC_KEY_SPKI_B64), true)
  for (const bad of ['', 'not base64!!', sig + '\n', sig.replace(/\n$/, '') + '\r\n', 'AAAA', Buffer.alloc(63).toString('base64') + '\n', Buffer.alloc(65).toString('base64') + '\n']) {
    assert.throws(() => verifyManifestSignature(bytes, bad, TEST_PUBLIC_KEY_SPKI_B64), /签名/)
  }
  assert.throws(() => verifyManifestSignature(bytes, sig, 'not-a-key'), /公钥/)
  assert.throws(() => verifyManifestSignature(bytes, sig, ''), /公钥/)
})

async function fixture(t, { keyB64 = TEST_PUBLIC_KEY_SPKI_B64, version = '1.0.4' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'attention-sig-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const packBytes = await zip([['Attention.app/Contents/MacOS/Attention', '1.0.5', 0o100755]])
  const state = {
    manifest: { version: '1.0.5', platforms: { 'darwin-arm64': {
      kind: 'zip', url: 'files/mac.zip', size: packBytes.length,
      sha256: createHash('sha256').update(packBytes).digest('hex'),
    } } },
    omitSig: false, tamper: false, wrongKey: false, oversize: false, sigText: null,
  }
  const server = createServer((req, res) => {
    if (req.url === '/updates/latest.json') {
      let bytes = Buffer.from(JSON.stringify(state.manifest))
      if (state.oversize) bytes = Buffer.concat([bytes, Buffer.alloc(MAX_MANIFEST_BYTES)])
      if (state.tamper) bytes = Buffer.concat([bytes, Buffer.from(' ')])
      return res.end(bytes)
    }
    if (req.url === '/updates/latest.json.sig') {
      if (state.omitSig) return res.writeHead(404).end()
      const bytes = Buffer.from(JSON.stringify(state.manifest))
      return res.end(state.sigText ?? (state.wrongKey ? other.sign(bytes) : signManifest(bytes)))
    }
    if (req.url === '/updates/files/mac.zip') return res.end(packBytes)
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const events = []
  const updater = new Updater({
    app: join(root, 'Attention.app'), platform: 'darwin', arch: 'arm64', version,
    portable: false, local: root, publicKeySpkiDerB64: keyB64, notify: s => events.push(s),
  })
  return { root, state, updater, events, feed: 'http://127.0.0.1:' + server.address().port + '/updates/latest.json' }
}

test('a correctly signed manifest is accepted and downloads after SHA-256 verification', async t => {
  const { feed, updater } = await fixture(t)
  const offer = await updater.check(feed)
  assert.equal(offer.phase, 'available', offer.error)
  assert.equal(offer.latestVersion, '1.0.5')
  assert.equal((await updater.download()).phase, 'ready')
})

test('unsigned, tampered, wrong-key, oversized and malformed signatures all fail closed', async t => {
  const { feed, updater, state } = await fixture(t)
  for (const mode of ['omitSig', 'tamper', 'wrongKey', 'oversize']) {
    state[mode] = true
    const s = await updater.check(feed)
    assert.equal(s.phase, 'error', mode)
    assert.ok(s.error, mode)
    assert.notEqual(s.phase, 'available', mode)
    state[mode] = false
  }
  for (const sigText of ['garbage!!', signManifest(Buffer.from('{}')).replace(/\n$/, '') + '\n\n', 'AAAA\n']) {
    state.sigText = sigText
    const s = await updater.check(feed)
    assert.equal(s.phase, 'error', JSON.stringify(sigText))
  }
  state.sigText = null
  // No package may be downloaded while the manifest is untrusted.
  state.tamper = true
  await updater.check(feed)
  assert.equal(updater.activeTransfer, false)
})

test('a bad manifest never overwrites a pinned mandatory floor', async t => {
  const { feed, updater, state } = await fixture(t)
  updater.pinFloor('1.0.5')
  // An unsigned manifest that would otherwise raise the floor to 1.0.9 must be rejected
  // before any field is read, leaving the pinned 1.0.5 floor intact.
  state.manifest = { version: '1.0.9', min_version: '1.0.9', mandatory: true, mandatory_reason: 'x', platforms: {} }
  state.omitSig = true
  const bad = await updater.check(feed)
  assert.equal(bad.phase, 'error')
  state.omitSig = false
  // A valid signed offer at 1.0.5 still respects the intact 1.0.5 floor (not a raised 1.0.9).
  state.manifest = { version: '1.0.5', min_version: '1.0.4', mandatory: true, mandatory_reason: '安全',
    platforms: { 'darwin-arm64': { kind: 'zip', url: 'files/mac.zip', size: 10, sha256: '0'.repeat(64) } } }
  const good = await updater.check(feed)
  assert.equal(good.phase, 'available', good.error)
  assert.equal(good.mandatory, true)
  assert.equal(good.minVersion, '1.0.5')
})

test('persisted mandatoryMinVersion survives a tampered manifest through the controller', async t => {
  const { feed, updater, state } = await fixture(t)
  const authUrl = 'https://auth.example.test'
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0X2xlYXJuZXJfMSJ9.signature0123456789'
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl,
    updateUrl: feed, mandatoryMinVersion: '1.0.5' })
  const saved = { prefs: structuredClone(initial), saves: 0 }
  const store = { async load() { return structuredClone(saved.prefs) },
    async save(next) { saved.prefs = structuredClone(next); saved.saves += 1 } }
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
  const controller = new DesktopController({
    store, updater, meta: { dataDir: '/tmp/attention-sig', platform: 'darwin', appVersion: '1.0.4', arch: 'arm64', packaged: false },
    fetch: async input => (new URL(String(input)).pathname === '/auth/me'
      ? json({ user: { user_id: 'test_learner_1', display_name: 'Learner', role: 'user', plan: 'free' } }) : json({})),
    sidecar: { stop: async () => {}, start: async () => {} },
    broadcast: () => {},
  })
  await controller.bootAuth()
  assert.equal(controller.updateState().mandatory, true)
  assert.equal(saved.prefs.mandatoryMinVersion, '1.0.5')
  // Tampered manifest claiming a higher floor must not rewrite the persisted value.
  state.manifest = { version: '1.0.9', min_version: '1.0.9', mandatory: true, mandatory_reason: '篡改', platforms: {} }
  state.tamper = true
  const checked = await controller.checkForUpdates()
  assert.equal(checked.mandatory, true)
  assert.equal(saved.prefs.mandatoryMinVersion, '1.0.5')
  assert.equal(controller.preferences.mandatoryMinVersion, '1.0.5')
})

async function redirectFixture(t, { platform, arch, portable, kind, file }) {
  const root = await mkdtemp(join(tmpdir(), 'attention-sig-redirect-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const packBytes = await zip([[file, '1.0.5', 0o100755]])
  const manifest = { version: '1.0.5', platforms: { [`${platform}-${arch}${portable ? '-zip' : ''}`]: {
    kind, url: 'pack.bin', size: packBytes.length, sha256: createHash('sha256').update(packBytes).digest('hex'),
  } } }
  const manifestBytes = Buffer.from(JSON.stringify(manifest))
  const cdn = createServer((req, res) => {
    if (req.url === '/assets/latest.json') return res.end(manifestBytes)
    if (req.url === '/assets/latest.json.sig') return res.end(signManifest(manifestBytes))
    if (req.url === '/assets/pack.bin') return res.end(packBytes)
    res.writeHead(404).end()
  })
  cdn.listen(0, '127.0.0.1')
  await once(cdn, 'listening')
  t.after(() => cdn.close())
  const cdnBase = 'http://127.0.0.1:' + cdn.address().port
  const origin = createServer((req, res) => {
    if (req.url === '/latest.json') return res.writeHead(302, { Location: cdnBase + '/assets/latest.json' }).end()
    res.writeHead(404).end()
  })
  origin.listen(0, '127.0.0.1')
  await once(origin, 'listening')
  t.after(() => origin.close())
  const updater = new Updater({
    app: join(root, 'Attention.app'), platform, arch, version: '1.0.4', portable, local: root,
    publicKeySpkiDerB64: TEST_PUBLIC_KEY_SPKI_B64, notify: () => {},
  })
  return { root, updater, feed: 'http://127.0.0.1:' + origin.address().port + '/latest.json' }
}

test('signature follows the redirect to the CDN for mac zip, win nsis and win portable zip', async t => {
  for (const cfg of [
    { platform: 'darwin', arch: 'arm64', portable: false, kind: 'zip', file: 'Attention.app/Contents/MacOS/Attention' },
    { platform: 'win32', arch: 'x64', portable: false, kind: 'nsis', file: 'Attention.exe' },
    { platform: 'win32', arch: 'x64', portable: true, kind: 'zip', file: 'Attention.exe' },
  ]) {
    const { feed, updater } = await redirectFixture(t, cfg)
    const offer = await updater.check(feed)
    assert.equal(offer.phase, 'available', `${cfg.platform}-${cfg.arch} portable=${cfg.portable}: ${offer.error}`)
    assert.equal(offer.latestVersion, '1.0.5')
  }
})

test('a tampered manifest behind a redirect is rejected before download', async t => {
  const root = await mkdtemp(join(tmpdir(), 'attention-sig-redirect-bad-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const manifestBytes = Buffer.from(JSON.stringify({ version: '1.0.5', platforms: { 'darwin-arm64': {
    kind: 'zip', url: 'pack.bin', size: 10, sha256: '0'.repeat(64) } } }))
  const cdn = createServer((req, res) => {
    if (req.url === '/assets/latest.json') return res.end(Buffer.concat([manifestBytes, Buffer.from(' ')]))
    if (req.url === '/assets/latest.json.sig') return res.end(signManifest(manifestBytes))
    res.writeHead(404).end()
  })
  cdn.listen(0, '127.0.0.1')
  await once(cdn, 'listening')
  t.after(() => cdn.close())
  const origin = createServer((req, res) => {
    if (req.url === '/latest.json') return res.writeHead(302, { Location: 'http://127.0.0.1:' + cdn.address().port + '/assets/latest.json' }).end()
    res.writeHead(404).end()
  })
  origin.listen(0, '127.0.0.1')
  await once(origin, 'listening')
  t.after(() => origin.close())
  const updater = new Updater({ app: join(root, 'Attention.app'), platform: 'darwin', arch: 'arm64', version: '1.0.4',
    portable: false, local: root, publicKeySpkiDerB64: TEST_PUBLIC_KEY_SPKI_B64, notify: () => {} })
  const s = await updater.check('http://127.0.0.1:' + origin.address().port + '/latest.json')
  assert.equal(s.phase, 'error')
  assert.match(s.error, /签名/)
})

test('without an injected key the legacy unsigned path still parses (test/legacy mode only)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'attention-sig-nokey-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const packBytes = await zip([['Attention.app/Contents/MacOS/Attention', '1.0.5', 0o100755]])
  const manifest = { version: '1.0.5', platforms: { 'darwin-arm64': {
    kind: 'zip', url: 'files/mac.zip', size: packBytes.length, sha256: createHash('sha256').update(packBytes).digest('hex') } } }
  const server = createServer((req, res) => {
    if (req.url === '/latest.json') return res.end(JSON.stringify(manifest))
    if (req.url === '/files/mac.zip') return res.end(packBytes)
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const updater = new Updater({ app: join(root, 'Attention.app'), platform: 'darwin', arch: 'arm64', version: '1.0.4',
    portable: false, local: root, notify: () => {} })
  assert.equal((await updater.check('http://127.0.0.1:' + server.address().port + '/latest.json')).phase, 'available')
})
