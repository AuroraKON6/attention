import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import yazl from 'yazl'
import { Updater } from '../out/updater.js'
import { localAuthorization, mandatoryAllowsIpc, stripLocalAuthorization } from '../out/main.js'
import { TEST_PUBLIC_KEY_SPKI_B64, signManifest } from './manifestSign.mjs'

async function zip(entries) {
  const file = new yazl.ZipFile()
  for (const [name, data, mode] of entries) {
    if (name.endsWith('/')) file.addEmptyDirectory(name, { mode })
    else file.addBuffer(Buffer.from(data), name, { mode })
  }
  file.end()
  return buffer(file.outputStream)
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'attention-mandatory-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bytes = await zip([['Attention.app/Contents/MacOS/Attention', '1.0.5', 0o100755]])
  const pack = {
    kind: 'zip', url: 'files/mac.zip', size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
  const manifest = { version: '1.0.5', platforms: { 'darwin-arm64': { ...pack } } }
  let failDownload = true
  const server = createServer((req, res) => {
    if (req.url === '/updates/latest.json' || req.url === '/updates/latest.json.sig') {
      const manifestBytes = Buffer.from(JSON.stringify(manifest))
      return res.end(req.url.endsWith('.sig') ? signManifest(manifestBytes) : manifestBytes)
    }
    if (req.url === '/updates/files/mac.zip') {
      if (failDownload) return res.writeHead(503).end()
      return res.end(bytes)
    }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  const events = []
  const updater = new Updater({
    app: join(root, 'Attention.app'), platform: 'darwin', arch: 'arm64', version: '1.0.4',
    portable: false, local: root, publicKeySpkiDerB64: TEST_PUBLIC_KEY_SPKI_B64,
    notify: state => events.push(state),
  })
  return { root, manifest, base, feed: base + '/updates/latest.json', updater, events, setFail: value => { failDownload = value } }
}

test('manifest parses mandatory fields and rejects invalid min_version', async t => {
  const { feed, updater, manifest } = await fixture(t)
  manifest.mandatory = false
  let state = await updater.check(feed)
  assert.equal(state.phase, 'available', state.error)
  assert.equal(state.mandatory, false)
  assert.equal(state.minVersion, undefined)
  assert.equal(state.mandatoryReason, undefined)
  assert.match(state.downloadUrl, /\/updates\/files\/mac\.zip$/)

  manifest.mandatory = true
  manifest.min_version = '1.0.5'
  manifest.mandatory_reason = '安全修复 ' + 'x'.repeat(600)
  await updater.reset()
  state = await updater.check(feed)
  assert.equal(state.phase, 'available', state.error)
  assert.equal(state.mandatory, true)
  assert.equal(state.minVersion, '1.0.5')
  assert.equal(state.mandatoryReason.length, 500)
  assert.ok(state.mandatoryReason.startsWith('安全修复'))

  manifest.mandatory = false
  manifest.min_version = '1.0.4'
  manifest.mandatory_reason = ''
  await updater.reset()
  state = await updater.check(feed)
  assert.equal(state.phase, 'available', state.error)
  assert.equal(state.mandatory, false)

  manifest.min_version = 'v1.0.5'
  await updater.reset()
  state = await updater.check(feed)
  assert.equal(state.phase, 'error')
  assert.match(state.error, /SemVer/)
})

test('mandatory stays locked across download error, retry, verify, install and resets only on reset', async t => {
  const { root, feed, updater, manifest, events, setFail } = await fixture(t)
  manifest.mandatory = true
  manifest.min_version = '1.0.5'
  manifest.mandatory_reason = '必须升级后才能继续使用'
  setFail(true)
  const available = await updater.check(feed)
  assert.equal(available.phase, 'available', available.error)
  assert.equal(available.mandatory, true)

  const failed = await updater.download()
  assert.equal(failed.phase, 'error')
  assert.equal(failed.mandatory, true)
  assert.ok(failed.error)
  assert.ok(events.some(state => state.phase === 'downloading' && state.mandatory === true))
  assert.ok(events.some(state => state.phase === 'error' && state.mandatory === true))

  // Error state supports re-clicking download: re-check then download to ready.
  setFail(false)
  const ready = await updater.download()
  assert.equal(ready.phase, 'ready', ready.error)
  assert.equal(ready.mandatory, true)
  assert.ok(events.some(state => state.phase === 'verifying' && state.mandatory === true))
  assert.ok(events.some(state => state.phase === 'ready' && state.mandatory === true))

  // Tampering forces install failure after the installing phase; the gate must remain locked.
  const stageRoot = join(root, '.attention-update')
  const stageDir = (await readdir(stageRoot))[0]
  await writeFile(join(stageRoot, stageDir, 'update.zip'), 'tampered')
  await assert.rejects(updater.install(0), /SHA-256/)
  assert.ok(events.some(state => state.phase === 'installing' && state.mandatory === true))
  assert.equal(updater.state.phase, 'error')
  assert.equal(updater.state.mandatory, true)
  assert.match(updater.state.error, /SHA-256/)

  await updater.reset()
  assert.equal(updater.state.phase, 'idle')
  assert.notEqual(updater.state.mandatory, true)
})

test('fail-closed IPC allowlist and local sidecar authorization stripping', () => {
  for (const name of ['state', 'check', 'download', 'install', 'settings', 'save']) {
    assert.equal(mandatoryAllowsIpc(name), true, name)
  }
  for (const name of ['authState', 'authVerify', 'authLogout', 'authSetServer', 'open', 'test', 'testAi', 'revealSecret', 'unknown']) {
    assert.equal(mandatoryAllowsIpc(name), false, name)
  }
  const user = { user_id: 'test_learner_1', display_name: 'Learner', role: 'user', plan: 'free' }
  const bearer = () => 'Bearer local-jwt'
  assert.equal(localAuthorization({ mandatory: false, user, bearer }), 'Bearer local-jwt')
  assert.equal(localAuthorization({ mandatory: true, user, bearer }), undefined)
  assert.equal(localAuthorization({ mandatory: false, user: null, bearer }), undefined)

  const headers = { authorization: 'Bearer stale', 'content-type': 'application/json' }
  stripLocalAuthorization(headers, undefined)
  assert.equal(Object.keys(headers).some(key => key.toLowerCase() === 'authorization'), false)
  assert.equal(headers['content-type'], 'application/json')
  const fresh = stripLocalAuthorization({ authorization: 'Bearer stale' }, 'Bearer fresh')
  assert.deepEqual(fresh, { Authorization: 'Bearer fresh' })
})
