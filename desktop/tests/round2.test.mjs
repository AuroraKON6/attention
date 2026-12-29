import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, defaults } from '../out/config.js'
import { DesktopController } from '../out/controller.js'
import { localAuthorization } from '../out/main.js'
import { Updater } from '../out/updater.js'
import { TEST_PUBLIC_KEY_SPKI_B64, signManifest } from './manifestSign.mjs'

const meta = (appVersion = '1.0.4') => ({
  dataDir: '/tmp/attention-data', platform: 'darwin', appVersion, arch: 'arm64', packaged: false,
})
const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0X2xlYXJuZXJfMSJ9.signature0123456789'
const verifiedUser = { user_id: 'test_learner_1', display_name: 'Learner', role: 'user', plan: 'free' }
const authUrl = 'https://auth.example.test'
const sessionPrefs = () => apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' },
})
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej }); return { promise, resolve, reject } }
async function waitFor(fn) {
  for (let i = 0; i < 500 && !fn(); i++) await new Promise(r => setTimeout(r, 0))
  assert.ok(fn(), 'condition not reached')
}

function harness({ initial = { ...defaults }, store, updater, fetch: fetchImpl, meta: metaOverride = meta(), uiPrefs } = {}) {
  const saved = store ?? {
    prefs: structuredClone(initial), saves: 0,
    load: async () => structuredClone(saved.prefs),
    save: async next => { saved.prefs = structuredClone(next); saved.saves += 1 },
  }
  const starts = [], broadcasts = []
  const controller = new DesktopController({
    store: { load: store?.load ?? (async () => structuredClone(saved.prefs)), save: store?.save ?? saved.save },
    updater, meta: metaOverride, fetch: fetchImpl ?? (async () => json({})),
    sidecar: { stop: async () => {}, start: async (prefs, authToken) => { starts.push({ prefs: structuredClone(prefs), token: authToken }) } },
    broadcast: () => { broadcasts.push(controller.authState()) },
    ...(uiPrefs ? { uiPrefs } : {}),
  })
  return { controller, saved, starts, broadcasts }
}

function stubUpdater(state = { phase: 'idle', currentVersion: '1.0.4' }) {
  const updater = {
    locking: false, state, resets: [], checks: [],
    async check(feed) { updater.checks.push(feed); return updater.state },
    async reset(options) {
      updater.resets.push(options)
      if (options?.preserveMandatory && updater.state.mandatory === true) {
        updater.state = { ...updater.state, phase: 'error', error: '正在从新的更新源重新核验版本要求' }
      } else updater.state = { phase: 'idle', currentVersion: '1.0.4' }
      return updater.state
    },
  }
  return updater
}

test('saveSettings source switch keeps a lock that appeared mid-save and persists its floor', async () => {
  const updater = stubUpdater()
  let locked = false
  const saved = { prefs: structuredClone({ ...defaults }), saves: 0 }
  const store = {
    prefs: saved.prefs,
    async load() { return structuredClone(saved.prefs) },
    async save(next) {
      saved.prefs = structuredClone(next); saved.saves += 1
      if (!locked && next.updateUrl) {
        locked = true
        updater.state = { phase: 'error', currentVersion: '1.0.4', mandatory: true, minVersion: '1.0.5', mandatoryReason: '安全升级' }
      }
    },
  }
  const { controller } = harness({ store, updater })
  await controller.bootAuth()
  const result = await controller.saveSettings({ updateUrl: 'https://new.example.test/latest.json' })
  assert.equal(result.ok, true, result.error)
  assert.deepEqual(updater.resets, [{ preserveMandatory: true }])
  assert.deepEqual(updater.checks, ['https://new.example.test/latest.json'])
  assert.equal(controller.updateState().mandatory, true)
  assert.equal(controller.updateState().minVersion, '1.0.5')
  assert.equal(saved.prefs.mandatoryMinVersion, '1.0.5')
  assert.equal(controller.preferences.mandatoryMinVersion, '1.0.5')
})

test('persisted mandatoryMinVersion locks boot against a 503 source until the installed version upgrades', async t => {
  const pack = { kind: 'zip', url: 'files/mac.zip', size: 10, sha256: '0'.repeat(64) }
  const manifest = { version: '1.0.6', min_version: '1.0.6', mandatory_reason: '必须升级', platforms: { 'darwin-arm64': pack } }
  const good = createServer((req, res) => {
    const bytes = Buffer.from(JSON.stringify(manifest))
    res.writeHead(200, { 'content-type': req.url.endsWith('.sig') ? 'text/plain' : 'application/json' })
    res.end(req.url.endsWith('.sig') ? signManifest(bytes) : bytes)
  })
  const broken = createServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ detail: 'busy' }))
  })
  good.listen(0, '127.0.0.1')
  broken.listen(0, '127.0.0.1')
  await Promise.all([once(good, 'listening'), once(broken, 'listening')])
  const dir = await mkdtemp(join(tmpdir(), 'attention-round2-'))
  t.after(() => { good.close(); broken.close(); return rm(dir, { recursive: true, force: true }) })
  const goodFeed = `http://127.0.0.1:${good.address().port}/latest.json`
  const badFeed = `http://127.0.0.1:${broken.address().port}/latest.json`
  const makeUpdater = (version = '1.0.4') => new Updater({
    app: join(dir, 'Attention.app'), platform: 'darwin', arch: 'arm64', version,
    portable: false, local: dir, publicKeySpkiDerB64: TEST_PUBLIC_KEY_SPKI_B64, notify: () => {},
  })
  const saved = { prefs: structuredClone(apply(sessionPrefs(), { updateUrl: goodFeed })), saves: 0 }
  const store = {
    async load() { return structuredClone(saved.prefs) },
    async save(next) { saved.prefs = structuredClone(next); saved.saves += 1 },
  }
  const authFetch = async input => {
    const path = new URL(String(input)).pathname
    if (path === '/auth/me') return json({ user: verifiedUser })
    if (path === '/auth/config') return json({})
    return json({})
  }

  const first = harness({ store, updater: makeUpdater(), fetch: authFetch })
  await first.controller.bootAuth()
  const checked = await first.controller.checkForUpdates()
  assert.equal(checked.mandatory, true)
  assert.equal(checked.minVersion, '1.0.6')
  assert.equal(saved.prefs.mandatoryMinVersion, '1.0.6')
  const switched = await first.controller.saveSettings({ updateUrl: badFeed })
  assert.equal(switched.ok, true, switched.error)
  assert.equal(saved.prefs.updateUrl, badFeed)
  assert.equal(first.controller.updateState().mandatory, true)
  assert.equal(saved.prefs.mandatoryMinVersion, '1.0.6')

  const rebootedUpdater = makeUpdater()
  const rebooted = harness({ store, updater: rebootedUpdater, fetch: authFetch })
  await rebooted.controller.bootAuth()
  assert.equal(rebooted.controller.user?.user_id, 'test_learner_1')
  assert.equal(rebootedUpdater.state.mandatory, true)
  assert.equal(rebootedUpdater.state.minVersion, '1.0.6')
  assert.equal(localAuthorization({
    mandatory: rebooted.controller.updateState().mandatory === true,
    user: rebooted.controller.user, bearer: () => 'Bearer local-sidecar',
  }), undefined)
  const afterBadCheck = await rebooted.controller.maybeAutoCheckUpdates()
  assert.equal(afterBadCheck.mandatory, true)
  assert.equal(rebooted.controller.updateState().mandatory, true)
  const bearerWhileLocked = localAuthorization({
    mandatory: rebooted.controller.updateState().mandatory === true,
    user: rebooted.controller.user, bearer: () => 'Bearer local-sidecar',
  })
  assert.equal(bearerWhileLocked, undefined)
  assert.equal(saved.prefs.mandatoryMinVersion, '1.0.6')

  const upgradedUpdater = makeUpdater('1.0.6')
  const upgraded = harness({ store, updater: upgradedUpdater, fetch: authFetch, meta: meta('1.0.6') })
  await upgraded.controller.bootAuth()
  assert.equal(saved.prefs.mandatoryMinVersion, '')
  assert.notEqual(upgradedUpdater.state.mandatory, true)
  assert.equal(localAuthorization({
    mandatory: upgraded.controller.updateState().mandatory === true,
    user: upgraded.controller.user, bearer: () => 'Bearer local-sidecar',
  }), 'Bearer local-sidecar')
})

test('uiPrefs load/save enforce login and tenant isolation; renderer cannot set mandatoryMinVersion', async () => {
  const disk = { test_learner_1: { version: 1, skin: { skinId: 'gravity-dots' } } }
  let loads = 0, saves = 0
  const uiPrefs = {
    async load(userId) { loads += 1; return structuredClone(disk[userId] ?? null) },
    async save(userId, data) { saves += 1; disk[userId] = structuredClone(data) },
  }
  const loggedOut = harness({ updater: stubUpdater(), uiPrefs })
  await loggedOut.controller.bootAuth()
  assert.deepEqual(await loggedOut.controller.uiPrefsLoad('test_learner_1'), {})
  assert.equal(loads, 0)
  await assert.rejects(() => loggedOut.controller.uiPrefsSave('test_learner_1', { version: 1 }), /登录/)
  assert.equal(saves, 0)
  const stripped = await loggedOut.controller.saveSettings({ mandatoryMinVersion: '9.9.9' })
  assert.equal(stripped.ok, true, stripped.error)
  assert.notEqual(loggedOut.controller.preferences.mandatoryMinVersion, '9.9.9')
  assert.notEqual(loggedOut.saved.prefs.mandatoryMinVersion, '9.9.9')

  const authFetch = async input => {
    const path = new URL(String(input)).pathname
    return path === '/auth/me' ? json({ user: verifiedUser }) : json({})
  }
  const run = harness({ initial: sessionPrefs(), updater: stubUpdater(), fetch: authFetch, uiPrefs })
  await run.controller.bootAuth()
  assert.deepEqual(await run.controller.uiPrefsLoad('test_learner_1'), disk.test_learner_1)
  assert.equal(loads, 1)
  const updated = { version: 1, skin: { skinId: 'aurora-waves' }, settings: { voiceInput: false } }
  assert.deepEqual(await run.controller.uiPrefsSave('test_learner_1', updated), { ok: true })
  assert.deepEqual(disk.test_learner_1, updated)
  await assert.rejects(() => run.controller.uiPrefsLoad('bob'), /无权/)
  await assert.rejects(() => run.controller.uiPrefsSave('bob', { version: 1 }), /无权/)
  assert.equal(loads, 1)
  assert.equal(saves, 1)
  assert.equal(disk.bob, undefined)
})

test('authLogout takes effect while authRedeem is in flight and discards a late 200', async () => {
  const redeemGate = deferred()
  let redeemRequested = false
  const logoutAuth = []
  const fetchImpl = async (input, init = {}) => {
    const path = new URL(String(input)).pathname
    if (path === '/auth/me') return json({ user: verifiedUser })
    if (path === '/auth/redeem') { redeemRequested = true; return redeemGate.promise }
    if (path === '/auth/logout') {
      logoutAuth.push(new Headers(init.headers).get('authorization'))
      return json({})
    }
    if (path === '/auth/config') return json({})
    return json({})
  }
  const run = harness({ initial: sessionPrefs(), updater: stubUpdater(), fetch: fetchImpl })
  await run.controller.bootAuth()
  await run.controller.startService()
  assert.equal(run.controller.user?.user_id, 'test_learner_1')
  const pending = run.controller.authRedeem('PROMO-2026')
  await waitFor(() => redeemRequested)
  const signedOut = await run.controller.authLogout()
  assert.equal(signedOut.loggedIn, false)
  assert.equal(run.controller.user, null)
  assert.equal(run.controller.preferences.authToken, '')
  assert.equal(run.saved.prefs.authToken, '')
  assert.deepEqual(logoutAuth, ['Bearer ' + token])
  redeemGate.resolve(json({ user: { ...verifiedUser, plan: 'pro' } }))
  await assert.rejects(pending, /登录状态已变更|登录已失效/)
  assert.equal(run.controller.user, null)
  assert.equal(run.controller.preferences.authToken, '')
  assert.equal(run.saved.prefs.authToken, '')
  assert.equal((await run.broadcasts.at(-1)).loggedIn, false)
})

test('saveSettings mid-save mandatory lock survives a plain 200 replacement source and withholds bearer', async t => {
  const pack = { kind: 'zip', url: 'files/mac.zip', size: 10, sha256: '0'.repeat(64) }
  let normalHits = 0
  const normal = createServer((req, res) => {
    normalHits += 1
    const bytes = Buffer.from(JSON.stringify({ version: '1.0.5', platforms: { 'darwin-arm64': pack } }))
    res.writeHead(200, { 'content-type': req.url.endsWith('.sig') ? 'text/plain' : 'application/json' })
    res.end(req.url.endsWith('.sig') ? signManifest(bytes) : bytes)
  })
  normal.listen(0, '127.0.0.1')
  await once(normal, 'listening')
  const dir = await mkdtemp(join(tmpdir(), 'attention-midlock-'))
  t.after(() => { normal.close(); return rm(dir, { recursive: true, force: true }) })
  const oldFeed = 'https://old.example.test/latest.json'
  const newFeed = `http://127.0.0.1:${normal.address().port}/latest.json`
  const updater = new Updater({ app: join(dir, 'Attention.app'), platform: 'darwin', arch: 'arm64', version: '1.0.4',
    portable: false, local: dir, publicKeySpkiDerB64: TEST_PUBLIC_KEY_SPKI_B64, notify: () => {} })
  let locked = false
  const saved = { prefs: structuredClone(apply(sessionPrefs(), { updateUrl: oldFeed })), saves: 0 }
  const store = {
    async load() { return structuredClone(saved.prefs) },
    async save(next) {
      saved.prefs = structuredClone(next); saved.saves += 1
      if (!locked && next.updateUrl === newFeed) {
        locked = true
        updater.state = { phase: 'error', currentVersion: '1.0.4', mandatory: true, minVersion: '1.0.5', mandatoryReason: '安全升级' }
      }
    },
  }
  const authFetch = async input => {
    const path = new URL(String(input)).pathname
    return path === '/auth/me' ? json({ user: verifiedUser }) : json({})
  }
  const run = harness({ store, updater, fetch: authFetch })
  await run.controller.bootAuth()
  assert.equal(run.controller.user?.user_id, 'test_learner_1')
  const result = await run.controller.saveSettings({ updateUrl: newFeed })
  assert.equal(result.ok, true, result.error)
  assert.ok(normalHits >= 1, 'plain 200 replacement source must be checked')
  assert.equal(updater.state.mandatory, true)
  assert.equal(updater.state.minVersion, '1.0.5')
  assert.equal(saved.prefs.mandatoryMinVersion, '1.0.5')
  assert.equal(run.controller.updateState().mandatory, true)
  assert.equal(localAuthorization({
    mandatory: run.controller.updateState().mandatory === true,
    user: run.controller.user, bearer: () => 'Bearer local-sidecar',
  }), undefined)
})

test('mandatory without min_version and missing platform pack persists floor, stays locked across 503 reboot and withholds bearer', async t => {
  const manifest = { version: '1.0.5', mandatory: true, mandatory_reason: '必须升级' }
  const good = createServer((req, res) => {
    const bytes = Buffer.from(JSON.stringify(manifest))
    res.writeHead(200, { 'content-type': req.url.endsWith('.sig') ? 'text/plain' : 'application/json' })
    res.end(req.url.endsWith('.sig') ? signManifest(bytes) : bytes)
  })
  const broken = createServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ detail: 'busy' }))
  })
  good.listen(0, '127.0.0.1')
  broken.listen(0, '127.0.0.1')
  await Promise.all([once(good, 'listening'), once(broken, 'listening')])
  const dir = await mkdtemp(join(tmpdir(), 'attention-nodefault-'))
  t.after(() => { good.close(); broken.close(); return rm(dir, { recursive: true, force: true }) })
  const goodFeed = `http://127.0.0.1:${good.address().port}/latest.json`
  const badFeed = `http://127.0.0.1:${broken.address().port}/latest.json`
  const makeUpdater = (version = '1.0.4') => new Updater({
    app: join(dir, 'Attention.app'), platform: 'darwin', arch: 'arm64', version,
    portable: false, local: dir, publicKeySpkiDerB64: TEST_PUBLIC_KEY_SPKI_B64, notify: () => {},
  })
  const saved = { prefs: structuredClone(apply(sessionPrefs(), { updateUrl: goodFeed })), saves: 0 }
  const store = {
    async load() { return structuredClone(saved.prefs) },
    async save(next) { saved.prefs = structuredClone(next); saved.saves += 1 },
  }
  const authFetch = async input => {
    const path = new URL(String(input)).pathname
    return path === '/auth/me' ? json({ user: verifiedUser }) : json({})
  }
  const first = harness({ store, updater: makeUpdater(), fetch: authFetch })
  await first.controller.bootAuth()
  const checked = await first.controller.checkForUpdates()
  assert.equal(checked.mandatory, true)
  assert.equal(checked.minVersion, '1.0.5')
  assert.equal(saved.prefs.mandatoryMinVersion, '1.0.5')
  const switched = await first.controller.saveSettings({ updateUrl: badFeed })
  assert.equal(switched.ok, true, switched.error)
  assert.equal(first.controller.updateState().mandatory, true)
  assert.equal(saved.prefs.mandatoryMinVersion, '1.0.5')

  const rebootedUpdater = makeUpdater()
  const rebooted = harness({ store, updater: rebootedUpdater, fetch: authFetch })
  await rebooted.controller.bootAuth()
  assert.equal(rebooted.controller.user?.user_id, 'test_learner_1')
  assert.equal(rebootedUpdater.state.mandatory, true)
  assert.equal(rebootedUpdater.state.minVersion, '1.0.5')
  const afterCheck = await rebooted.controller.maybeAutoCheckUpdates()
  assert.equal(afterCheck.mandatory, true)
  assert.equal(rebooted.controller.updateState().mandatory, true)
  assert.equal(saved.prefs.mandatoryMinVersion, '1.0.5')
  assert.equal(localAuthorization({
    mandatory: rebooted.controller.updateState().mandatory === true,
    user: rebooted.controller.user, bearer: () => 'Bearer local-sidecar',
  }), undefined)
})

test('mandatory 1.0.6 without min_version raises a persisted 1.0.5 floor and locks a 1.0.5 reboot against 503', async t => {
  let manifest = null
  const good = createServer((req, res) => {
    const bytes = Buffer.from(JSON.stringify(manifest))
    res.writeHead(200, { 'content-type': req.url.endsWith('.sig') ? 'text/plain' : 'application/json' })
    res.end(req.url.endsWith('.sig') ? signManifest(bytes) : bytes)
  })
  const broken = createServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ detail: 'busy' }))
  })
  good.listen(0, '127.0.0.1')
  broken.listen(0, '127.0.0.1')
  await Promise.all([once(good, 'listening'), once(broken, 'listening')])
  t.after(() => { good.close(); broken.close() })
  const goodFeed = `http://127.0.0.1:${good.address().port}/latest.json`
  const badFeed = `http://127.0.0.1:${broken.address().port}/latest.json`
  const authFetch = async input => {
    const path = new URL(String(input)).pathname
    return path === '/auth/me' ? json({ user: verifiedUser }) : json({})
  }
  for (const [label, platforms, error] of [
    ['missing pack', undefined, /暂无适配 darwin-arm64/],
    ['bad digest', { 'darwin-arm64': { kind: 'zip', url: 'files/mac.zip', size: 10, sha256: 'bad' } }, /SHA-256/],
  ]) {
    manifest = { version: '1.0.6', mandatory: true, mandatory_reason: '必须升级', ...(platforms ? { platforms } : {}) }
    const dir = await mkdtemp(join(tmpdir(), 'attention-floor-raise-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const makeUpdater = (version = '1.0.4') => new Updater({
      app: join(dir, 'Attention.app'), platform: 'darwin', arch: 'arm64', version,
      portable: false, local: dir, publicKeySpkiDerB64: TEST_PUBLIC_KEY_SPKI_B64, notify: () => {},
    })
    const saved = {
      prefs: structuredClone(apply(sessionPrefs(), { updateUrl: goodFeed, mandatoryMinVersion: '1.0.5' })),
      saves: 0,
    }
    const store = {
      async load() { return structuredClone(saved.prefs) },
      async save(next) { saved.prefs = structuredClone(next); saved.saves += 1 },
    }
    const first = harness({ store, updater: makeUpdater(), fetch: authFetch })
    await first.controller.bootAuth()
    assert.equal(first.controller.updateState().minVersion, '1.0.5', label)
    const checked = await first.controller.checkForUpdates()
    assert.equal(checked.mandatory, true, label)
    assert.equal(checked.minVersion, '1.0.6', label)
    assert.match(checked.error, error, label)
    assert.equal(saved.prefs.mandatoryMinVersion, '1.0.6', label)
    const switched = await first.controller.saveSettings({ updateUrl: badFeed })
    assert.equal(switched.ok, true, label + ': ' + switched.error)
    assert.equal(saved.prefs.mandatoryMinVersion, '1.0.6', label)

    const bootedUpdater = makeUpdater('1.0.5')
    const booted = harness({ store, updater: bootedUpdater, fetch: authFetch, meta: meta('1.0.5') })
    await booted.controller.bootAuth()
    assert.equal(booted.controller.user?.user_id, 'test_learner_1', label)
    assert.equal(bootedUpdater.state.mandatory, true, label)
    assert.equal(bootedUpdater.state.minVersion, '1.0.6', label)
    await booted.controller.startService()
    assert.equal(booted.starts.at(-1).token, undefined, label)
    assert.equal(localAuthorization({
      mandatory: booted.controller.updateState().mandatory === true,
      user: booted.controller.user, bearer: () => 'Bearer local-sidecar',
    }), undefined, label)
    const after503 = await booted.controller.maybeAutoCheckUpdates()
    assert.equal(after503.mandatory, true, label)
    assert.equal(booted.controller.updateState().minVersion, '1.0.6', label)
    assert.equal(saved.prefs.mandatoryMinVersion, '1.0.6', label)
  }
})

test('failed mandatoryMinVersion write stays pending and retries on the next trigger', async () => {
  const updater = stubUpdater({ phase: 'error', currentVersion: '1.0.4', mandatory: true, minVersion: '1.0.5', mandatoryReason: '安全升级' })
  let failNext = true
  const saved = { prefs: structuredClone({ ...defaults }), saves: 0 }
  const saveCalls = []
  const store = {
    async load() { return structuredClone(saved.prefs) },
    async save(next) {
      saveCalls.push(structuredClone(next))
      if (failNext) { failNext = false; throw Error('EIO') }
      saved.prefs = structuredClone(next); saved.saves += 1
    },
  }
  const run = harness({ store, updater })
  await run.controller.bootAuth()
  const first = await run.controller.checkForUpdates()
  assert.equal(first.mandatory, true)
  assert.equal(run.controller.preferences.mandatoryMinVersion, '1.0.5')
  assert.equal(saved.prefs.mandatoryMinVersion ?? '', '')
  assert.equal(saveCalls.length, 1)
  const second = await run.controller.checkForUpdates()
  assert.equal(second.mandatory, true)
  assert.equal(saved.prefs.mandatoryMinVersion, '1.0.5')
  assert.equal(saveCalls.length, 2)
  await run.controller.checkForUpdates()
  assert.equal(saveCalls.length, 2, 'persisted floor must not rewrite on every check')
})
