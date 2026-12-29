import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, defaults } from '../out/config.js'
import { DesktopController } from '../out/controller.js'
import { Updater } from '../out/updater.js'
import { TEST_PUBLIC_KEY_SPKI_B64, signManifest } from './manifestSign.mjs'

const meta = { dataDir: '/tmp/attention-data', platform: 'darwin', appVersion: '1.0.4', arch: 'arm64', packaged: false }
const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0X2xlYXJuZXJfMSJ9.signature0123456789'
const verifiedUser = { user_id: 'test_learner_1', display_name: 'Learner', role: 'user', plan: 'free' }
const authUrl = 'https://auth.example.test'
const sessionPrefs = () => apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
const response = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' },
})
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej }); return { promise, resolve, reject } }
async function waitFor(fn) {
  for (let i = 0; i < 500 && !fn(); i++) await new Promise(r => setTimeout(r, 0))
  assert.ok(fn(), 'condition not reached')
}
function controllerHarness({ initial, updater, fetch: fetchImpl, save }) {
  const saved = { prefs: structuredClone(initial), saves: 0 }
  const store = {
    load: async () => structuredClone(initial),
    save: save ? (next) => save(next, saved) : async (next) => { saved.prefs = structuredClone(next); saved.saves += 1 },
  }
  const starts = []
  const broadcasts = []
  const controller = new DesktopController({
    store, updater, meta, fetch: fetchImpl,
    sidecar: { stop: async () => {}, start: async (prefs, authToken) => { starts.push({ prefs: structuredClone(prefs), token: authToken }) } },
    broadcast: () => { broadcasts.push(controller.authState()) },
  })
  return { controller, saved, starts, broadcasts }
}
function stubUpdater(state) {
  const updater = {
    locking: false, state, checks: [], resets: [], resetOptions: [],
    async check(feed) { updater.checks.push(feed); return updater.state },
    async reset(options) {
      updater.resets.push(1); updater.resetOptions.push(options)
      if (options?.preserveMandatory && updater.state.mandatory) {
        updater.state = { ...updater.state, phase: 'error', error: '正在从新的更新源重新核验版本要求' }
      } else updater.state = { phase: 'idle', currentVersion: '1.0.4' }
      return updater.state
    },
  }
  return updater
}

test('mandatory state: saveSettings only allows updateUrl and preserves mandatory lock across reset/check', async () => {
  const updater = stubUpdater({ phase: 'available', currentVersion: '1.0.4', mandatory: true, minVersion: '1.0.5', mandatoryReason: '必须升级' })
  const { controller, saved, starts } = controllerHarness({
    initial: { ...defaults }, updater,
    fetch: async () => response({ detail: 'not found' }, 404),
  })
  await controller.bootAuth()
  const blocked = await controller.saveSettings({ relayUrl: 'https://evil.example.test' })
  assert.equal(blocked.ok, false)
  assert.match(blocked.error, /强制更新/)
  assert.equal(controller.preferences.relayUrl, '')
  assert.equal(saved.prefs.relayUrl, '')
  assert.equal(starts.length, 0)

  const nested = await controller.saveSettings({ updateUrl: 'https://new.example.test/latest.json', autoCheckUpdates: false })
  assert.equal(nested.ok, false)
  assert.equal(saved.prefs.autoCheckUpdates, true)

  const allowed = await controller.saveSettings({ updateUrl: 'https://new.example.test/latest.json' })
  assert.equal(allowed.ok, true, allowed.error)
  assert.equal(controller.preferences.updateUrl, 'https://new.example.test/latest.json')
  assert.equal(saved.prefs.updateUrl, 'https://new.example.test/latest.json')
  assert.deepEqual(updater.resetOptions, [{ preserveMandatory: true }])
  assert.deepEqual(updater.checks, ['https://new.example.test/latest.json'])
  assert.equal(controller.updateState().mandatory, true)
  assert.equal(starts.length, 0)
})

test('updater mandates gate for equal version, missing pack, bad digest and invalid size; preserveMandatory reset keeps lock', async t => {
  let manifest = null
  const server = createServer((req, res) => {
    const bytes = Buffer.from(JSON.stringify(manifest))
    res.end(req.url.endsWith('.sig') ? signManifest(bytes) : bytes)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const dir = await mkdtemp(join(tmpdir(), 'attention-gate-'))
  t.after(() => { server.close(); return rm(dir, { recursive: true, force: true }) })
  const feed = `http://127.0.0.1:${server.address().port}/latest.json`
  const updater = new Updater({ app: join(dir, 'Attention.app'), platform: 'darwin', arch: 'arm64', version: '1.0.4',
    portable: false, local: dir, publicKeySpkiDerB64: TEST_PUBLIC_KEY_SPKI_B64, notify: () => {} })
  const pack = { kind: 'zip', url: 'files/mac.zip', size: 10, sha256: '0'.repeat(64) }
  const base = { min_version: '1.0.5', mandatory_reason: '低于最低版本' }
  for (const manifestCase of [
    { ...base, version: '1.0.4', platforms: { 'darwin-arm64': pack } },
    { ...base, version: '1.0.5' },
    { ...base, version: '1.0.5', platforms: { 'darwin-arm64': { ...pack, sha256: 'bad' } } },
    { ...base, version: '1.0.5', platforms: { 'darwin-arm64': { ...pack, size: 0 } } },
  ]) {
    manifest = manifestCase
    const state = await updater.check(feed)
    assert.equal(state.phase, 'error')
    assert.equal(state.mandatory, true)
    assert.equal(state.minVersion, '1.0.5')
    assert.equal(state.mandatoryReason, '低于最低版本')
    assert.notEqual(state.phase, 'up-to-date')
  }
  manifest = { ...base, version: '1.0.5', platforms: { 'darwin-arm64': pack } }
  const offer = await updater.check(feed)
  assert.equal(offer.phase, 'available', offer.error)
  assert.equal(offer.mandatory, true)
  const preserved = await updater.reset({ preserveMandatory: true })
  assert.notEqual(preserved.phase, 'idle')
  assert.equal(preserved.mandatory, true)
  assert.equal(preserved.minVersion, '1.0.5')
  assert.equal(preserved.mandatoryReason, '低于最低版本')
  manifest = { version: '1.0.4', platforms: { 'darwin-arm64': pack } }
  const verified = await updater.check(feed)
  assert.equal(verified.phase, 'up-to-date')
  assert.notEqual(verified.mandatory, true)
})

test('late authRedeem 200 after concurrent 401 is discarded without restoring the session', async () => {
  let meCalls = 0
  const meGate = deferred()
  const redeemGate = deferred()
  let redeemRequested = false
  const fetchImpl = async (input, init = {}) => {
    const path = new URL(String(input)).pathname
    if (path === '/auth/me') {
      meCalls += 1
      if (meCalls === 1) return response({ user: verifiedUser })
      return meGate.promise
    }
    if (path === '/auth/redeem') {
      redeemRequested = true
      return redeemGate.promise
    }
    if (path === '/auth/config') return response({})
    return response({ ok: true })
  }
  const { controller, broadcasts } = controllerHarness({ initial: sessionPrefs(), updater: stubUpdater({ phase: 'idle', currentVersion: '1.0.4' }), fetch: fetchImpl })
  await controller.bootAuth()
  await controller.startService()
  assert.equal(controller.user?.user_id, 'test_learner_1')
  const pendingState = controller.authState()
  await waitFor(() => meCalls === 2)
  const pendingRedeem = controller.authRedeem('PROMO-2026')
  await waitFor(() => redeemRequested)
  meGate.resolve(response({ detail: 'expired' }, 401))
  await waitFor(() => controller.user === null && controller.preferences.authToken === '')
  redeemGate.resolve(response({ user: { ...verifiedUser, plan: 'pro' } }))
  await assert.rejects(pendingRedeem, /登录状态已变更|登录已失效/)
  assert.equal(controller.user, null)
  assert.equal(controller.preferences.authToken, '')
  assert.equal((await pendingState).loggedIn, false)
  assert.equal((await broadcasts.at(-1)).loggedIn, false)
  assert.ok((await Promise.all(broadcasts)).every(state => state.loggedIn === false))
})

test('saveSettings failure rollback keeps concurrent /auth/me 401 valid and clears the session', async () => {
  let meCalls = 0
  const meGate = deferred()
  const saveEntered = deferred()
  const saveGate = deferred()
  const fetchImpl = async (input) => {
    const path = new URL(String(input)).pathname
    if (path === '/auth/me') {
      meCalls += 1
      return meCalls === 1 ? response({ user: verifiedUser }) : meGate.promise
    }
    if (path === '/auth/config') return response({})
    return response({ ok: true })
  }
  const save = async (next, saved) => {
    if (saved.saves === 0 && !saved.failed) {
      saved.failed = true
      saveEntered.resolve()
      await saveGate.promise
      throw Error('disk full')
    }
    saved.prefs = structuredClone(next)
    saved.saves += 1
  }
  const { controller, saved, broadcasts } = controllerHarness({
    initial: sessionPrefs(), updater: stubUpdater({ phase: 'idle', currentVersion: '1.0.4' }), fetch: fetchImpl, save,
  })
  await controller.bootAuth()
  await controller.startService()
  assert.equal(controller.user?.user_id, 'test_learner_1')
  const pendingState = controller.authState()
  await waitFor(() => meCalls === 2)
  const pendingSave = controller.saveSettings({ autoCheckUpdates: false })
  await saveEntered.promise
  meGate.resolve(response({ detail: 'expired' }, 401))
  await new Promise(r => setImmediate(r))
  assert.equal(controller.preferences.authToken, token)
  saveGate.resolve()
  const result = await pendingSave
  assert.equal(result.ok, false)
  assert.match(result.error, /disk full/)
  assert.equal(controller.preferences.autoCheckUpdates, true)
  const state = await pendingState
  assert.equal(state.loggedIn, false)
  assert.equal(controller.user, null)
  assert.equal(controller.preferences.authToken, '')
  assert.equal(saved.prefs.authToken, '')
  assert.equal((await broadcasts.at(-1)).loggedIn, false)
})
