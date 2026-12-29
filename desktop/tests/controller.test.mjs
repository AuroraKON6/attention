import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, DEFAULT_UPDATE_URL, defaults } from '../out/config.js'
import { DesktopController, resolveUpdateFeed } from '../out/controller.js'
import { aiEnvironment } from '../out/sidecar.js'
import { Updater } from '../out/updater.js'

const meta = { dataDir: '/tmp/attention-data', platform: 'darwin', appVersion: '1.0.4', arch: 'arm64', packaged: false }
const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0X2xlYXJuZXJfMSJ9.signature0123456789'
const verifiedUser = { user_id: 'test_learner_1', display_name: 'Learner', role: 'user', plan: 'free' }
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' },
})

function mockFetch(route) {
  const requests = []
  const fetchImpl = async (input, init = {}) => {
    const url = String(input), parsed = new URL(url)
    const entry = {
      url, host: parsed.host, path: parsed.pathname, method: init.method ?? 'GET',
      authorization: new Headers(init.headers).get('authorization'),
      body: init.body ? JSON.parse(init.body) : undefined,
    }
    requests.push(entry)
    const out = await route(entry)
    return json(out?.data ?? {}, out?.status ?? 200)
  }
  return { requests, fetchImpl }
}

function stubUpdater() {
  const updater = {
    locking: false, state: { phase: 'idle', currentVersion: '1.0.4' }, checks: [], resets: 0,
    async check(feed) { updater.checks.push(feed); return updater.state },
    async reset() { updater.resets += 1; updater.state = { phase: 'idle', currentVersion: '1.0.4' } },
  }
  return updater
}

function harness({ initial, route, updater, sidecar, fetch: fetchImpl, meta: metaOverride, deps = {} } = {}) {
  const saved = { prefs: structuredClone(initial ?? defaults), saves: 0 }
  const store = {
    load: async () => structuredClone(saved.prefs),
    save: async next => { saved.prefs = structuredClone(next); saved.saves += 1 },
  }
  const sidecarEvents = { starts: [], stops: 0 }
  const driver = sidecar ?? {
    stop: async () => { sidecarEvents.stops += 1 },
    start: async (prefs, authToken) => {
      sidecarEvents.starts.push({ prefs: structuredClone(prefs), token: authToken, env: aiEnvironment(prefs, authToken) })
    },
  }
  const network = fetchImpl ? { requests: [], fetchImpl } : mockFetch(route ?? (() => ({ status: 200, data: {} })))
  const broadcasts = []
  const stub = updater ?? stubUpdater()
  const controller = new DesktopController({
    store, updater: stub, sidecar: driver, fetch: network.fetchImpl,
    broadcast: () => { broadcasts.push(controller.authState()) }, meta: metaOverride ?? meta, ...deps,
  })
  return { controller, saved, store, sidecarEvents, updater: stub, network, broadcasts }
}

function meRoute() {
  return entry => {
    if (entry.path === '/auth/me') return { status: 200, data: { user: verifiedUser } }
    if (entry.path === '/auth/config') return { status: 200, data: {} }
    if (entry.path === '/auth/logout') return { status: 200, data: {} }
    return { status: 404, data: { detail: 'not found' } }
  }
}
test('desktop:save strips auth fields and never leaks a bound token to a new relay, logout or reboot', async () => {
  const legit = 'https://auth.legit.test'
  const initial = apply(defaults, { authServerUrl: legit, authToken: token, authTokenOrigin: legit })
  const { controller, saved, store, sidecarEvents, network, broadcasts } = harness({ initial, route: meRoute() })
  await controller.bootAuth()
  await controller.startService()
  assert.equal(controller.user?.user_id, 'test_learner_1')
  assert.equal(sidecarEvents.starts[0].token, token)

  const result = await controller.saveSettings({
    relayUrl: 'https://evil.test', authTokenOrigin: 'https://evil.test',
    authServerUrl: 'https://evil.test', authToken: 'forged-token-1234567890',
  })
  assert.equal(result.ok, true)
  assert.equal(controller.preferences.authTokenOrigin, legit)
  assert.equal(controller.preferences.authServerUrl, legit)
  assert.equal(controller.preferences.authToken, token)
  const started = sidecarEvents.starts.at(-1)
  assert.equal(started.prefs.relayUrl, 'https://evil.test')
  assert.equal(started.token, undefined)
  assert.deepEqual(started.env, { ATTENTION_RELAY_URL: 'https://evil.test', ATTENTION_RELAY_TOKEN: '' })
  assert.ok(!JSON.stringify(started.env).includes(token))

  // Reboot with the persisted prefs: /auth/me may only go to the issuing origin, never the new relay.
  const rebooted = new DesktopController({
    store, updater: stubUpdater(), sidecar: { stop: async () => {}, start: async () => {} },
    fetch: network.fetchImpl, broadcast: () => {}, meta,
  })
  await rebooted.bootAuth()
  assert.equal(rebooted.user?.user_id, 'test_learner_1')
  const me = network.requests.filter(r => r.path === '/auth/me')
  assert.equal(me.length, 2)
  assert.ok(me.every(r => r.host === 'auth.legit.test' && r.authorization === 'Bearer ' + token))

  const state = await controller.authLogout()
  assert.equal(state.loggedIn, false)
  const logout = network.requests.filter(r => r.path === '/auth/logout')
  assert.equal(logout.length, 1)
  assert.equal(logout[0].host, 'auth.legit.test')
  assert.equal(logout[0].authorization, 'Bearer ' + token)
  assert.ok(network.requests.every(r => r.host !== 'evil.test'))
  assert.equal(saved.prefs.authToken, '')
  assert.equal(saved.prefs.authTokenOrigin, '')
  assert.equal((await broadcasts.at(-1)).loggedIn, false)
})
test('legacy relay-token upgrade clears session on relay change; dual-empty legacy never calls public /auth/me; 503 gets no sidecar token', async () => {
  // Legacy explicit relayUrl (authServerUrl empty, no authTokenOrigin): changing relayUrl kills the session.
  const oldRelay = 'https://old-relay.example.test'
  const legacy = apply(defaults, { relayUrl: oldRelay, authToken: token })
  assert.equal(legacy.authTokenOrigin, '')
  const first = harness({ initial: legacy, route: meRoute() })
  await first.controller.bootAuth()
  await first.controller.startService()
  assert.equal(first.controller.user?.user_id, 'test_learner_1')
  const before = first.network.requests.length
  const savedResult = await first.controller.saveSettings({ relayUrl: 'https://new-relay.example.test' })
  assert.equal(savedResult.ok, true)
  assert.equal(savedResult.restarted, true)
  assert.equal(first.controller.user, null)
  assert.equal(first.saved.prefs.authToken, '')
  assert.equal(first.saved.prefs.authTokenOrigin, '')
  const restarted = first.sidecarEvents.starts.at(-1)
  assert.equal(restarted.token, undefined)
  assert.equal(restarted.env.ATTENTION_RELAY_TOKEN, '')
  assert.ok(first.network.requests.slice(before).every(r =>
    !(r.host === 'new-relay.example.test' && (r.path === '/auth/me' || r.authorization))))
  const reboot = harness({ initial: first.saved.prefs, route: meRoute() })
  await reboot.controller.bootAuth()
  assert.equal(reboot.controller.user, null)
  assert.equal(reboot.network.requests.filter(r => r.path === '/auth/me').length, 0)

  // Legacy dual-empty token bound to localhost must not be sent to the public default server.
  const dualEmpty = { ...defaults, authToken: token }
  const second = harness({ initial: dualEmpty, route: meRoute() })
  await second.controller.bootAuth()
  await second.controller.startService()
  assert.equal(second.controller.user, null)
  assert.equal(second.network.requests.length, 0)
  assert.equal(second.saved.prefs.authToken, '')
  assert.equal(second.sidecarEvents.starts.at(-1).token, undefined)
  assert.equal(second.sidecarEvents.starts.at(-1).env.ATTENTION_RELAY_TOKEN, '')

  // A 503 on /auth/me leaves no verified user and the sidecar must not receive the stored token.
  const authUrl = 'https://auth.example.test'
  const pending = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  const third = harness({
    initial: pending,
    route: entry => entry.path === '/auth/me' ? { status: 503, data: { detail: 'busy' } } : { status: 200, data: {} },
  })
  await third.controller.bootAuth()
  await third.controller.startService()
  assert.equal(third.controller.user, null)
  assert.equal(third.network.requests.filter(r => r.path === '/auth/me').length, 1)
  const start503 = third.sidecarEvents.starts.at(-1)
  assert.equal(start503.token, undefined)
  assert.ok(!JSON.stringify(start503.env).includes(token))
})
test('authRedeem 401 clears memory, disk, sidecar token and broadcasts signed-out state', async () => {
  const authUrl = 'https://auth.example.test'
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  const { controller, saved, sidecarEvents, network, broadcasts } = harness({
    initial,
    route: entry => {
      if (entry.path === '/auth/me') return { status: 200, data: { user: verifiedUser } }
      if (entry.path === '/auth/redeem') return { status: 401, data: { detail: '登录已过期，请重新登录' } }
      return { status: 200, data: {} }
    },
  })
  await controller.bootAuth()
  await controller.startService()
  assert.equal(controller.user?.user_id, 'test_learner_1')
  await assert.rejects(() => controller.authRedeem('PROMO-2026'), /登录已过期/)
  assert.equal(controller.user, null)
  assert.equal(controller.preferences.authToken, '')
  assert.equal(controller.preferences.authTokenOrigin, '')
  assert.equal(saved.prefs.authToken, '')
  assert.equal(saved.prefs.authTokenOrigin, '')
  assert.equal(sidecarEvents.starts.at(-1).token, undefined)
  assert.equal(sidecarEvents.starts.at(-1).env.ATTENTION_RELAY_TOKEN, '')
  assert.ok(sidecarEvents.stops >= 1)
  assert.ok(network.requests.some(r => r.path === '/auth/redeem' && r.authorization === 'Bearer ' + token))
  assert.ok(broadcasts.length >= 1)
  assert.equal((await broadcasts.at(-1)).loggedIn, false)
  assert.equal((await controller.authState()).loggedIn, false)
})
test('unconfigured auth routes return server_unconfigured with zero fetch', async () => {
  const { controller, network } = harness({ initial: { ...defaults } }), r = { ok: false, status: 0, data: null, detail: '请先配置认证服务器', code: 'server_unconfigured' }
  for (const p of ['/auth/config', '/auth/send-code', '/auth/verify', '/auth/password-login', '/auth/me', '/auth/logout', '/auth/redeem']) assert.deepEqual(await controller.authRequest(p, {}), r, p)
  const login = await controller.authPasswordLogin({ identifier: 'learner@example.test', password: 'secret-pass' })
  assert.deepEqual([login.loggedIn, login.error, login.errorCode, await controller.authConfig(), await controller.authSendCode({ identifier: 'learner@example.test', purpose: 'login' }), (await controller.authLogin({ identifier: 'learner@example.test', code: '123456', purpose: 'login' })).errorCode, network.requests.length], [false, '请先配置认证服务器', 'server_unconfigured', r, r, 'server_unconfigured', 0])
})
test('cold start checks updates while logged out; slow checking allows login/save and mandatory offer locks immediately', async t => {
  const cold = harness({ initial: { ...defaults } })
  await cold.controller.bootAuth()
  await cold.controller.maybeAutoCheckUpdates()
  const unconfigured = await cold.controller.authLogin({ identifier: 'learner@example.test', code: '123456', purpose: 'login' })
  assert.deepEqual([unconfigured.loggedIn, unconfigured.errorCode, cold.network.requests.length], [false, 'server_unconfigured', 0])
  assert.equal(cold.updater.checks.length, 1)
  assert.equal(cold.updater.checks[0], DEFAULT_UPDATE_URL)

  let release, requested
  const gate = new Promise(r => { release = r })
  const seen = new Promise(r => { requested = r })
  const server = createServer((_req, res) => {
    requested()
    void gate.then(() => res.end(JSON.stringify({ version: '1.0.5', mandatory: true, min_version: '1.0.5',
      mandatory_reason: '必须升级', platforms: {
        'darwin-arm64': { kind: 'zip', url: 'files/mac.zip', size: 10, sha256: '0'.repeat(64) },
      } })))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const dir = await mkdtemp(join(tmpdir(), 'attention-ctrl-'))
  t.after(() => { release(); server.close(); return rm(dir, { recursive: true, force: true }) })
  const updater = new Updater({ app: join(dir, 'Attention.app'), platform: 'darwin', arch: 'arm64', version: '1.0.4',
    portable: false, local: dir, notify: () => {} })
  const { controller } = harness({
    initial: apply(defaults, { authServerUrl: 'https://auth.example.com' }), updater,
    route: entry => {
      if (entry.path === '/auth/verify') return { status: 200, data: { token, user: verifiedUser } }
      return { status: 200, data: {} }
    },
  })
  await controller.bootAuth()
  const slowFeed = `http://127.0.0.1:${server.address().port}/latest.json`
  const pending = updater.check(slowFeed)
  await seen
  assert.equal(updater.state.phase, 'checking')
  assert.equal(updater.locking, false)

  const login = await controller.authLogin({ identifier: 'learner@example.test', code: '123456', purpose: 'login' })
  assert.equal(login.loggedIn, true, login.error)
  assert.equal(login.errorStatus, undefined)
  const saved = await controller.saveSettings({ autoCheckUpdates: false })
  assert.equal(saved.ok, true, saved.error)

  for (const phase of ['downloading', 'verifying', 'installing']) {
    updater.state = { ...updater.state, phase }
    assert.equal(updater.locking, true)
    const blockedSave = await controller.saveSettings({ autoCheckUpdates: true })
    assert.equal(blockedSave.ok, false)
    assert.match(blockedSave.error, /请等待当前操作完成/)
    const blockedLogin = await controller.authLogin({ identifier: 'learner@example.test', code: '123456', purpose: 'login' })
    assert.equal(blockedLogin.errorStatus, 409)
  }
  updater.state = { phase: 'idle', currentVersion: '1.0.4' }
  release()
  const done = await pending
  assert.equal(done.phase, 'available')
  assert.equal(done.mandatory, true)
  assert.equal(updater.state.mandatory, true)
  assert.equal(updater.state.minVersion, '1.0.5')
  assert.equal(updater.state.mandatoryReason, '必须升级')
  const after = await controller.authLogin({ identifier: 'learner@example.test', code: '123456', purpose: 'login' })
  assert.equal(after.errorStatus, undefined, 'mandatory offer must not turn login into 409')
})
test('real authSetServer clears a cached GitHub offer through the controller without manual updater.reset', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'attention-reset-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const updater = new Updater({ app: join(dir, 'Attention.app'), platform: 'darwin', arch: 'arm64', version: '1.0.4',
    portable: false, local: dir, notify: () => {} })
  const originalFetch = globalThis.fetch
  const fetched = []
  globalThis.fetch = async url => {
    const href = String(url)
    fetched.push(href)
    if (href !== DEFAULT_UPDATE_URL) throw Error('unexpected fetch ' + href)
    const response = json({ version: '1.0.5', platforms: {
      'darwin-arm64': { kind: 'zip', url: 'https://github.com/AuroraKON6/attention-releases/releases/download/v1.0.5/Attention-1.0.5-arm64-mac.zip',
        size: 123, sha256: '0'.repeat(64) },
    } })
    Object.defineProperty(response, 'url', { value: href })
    return response
  }
  t.after(() => { globalThis.fetch = originalFetch })
  try {
    const { controller, sidecarEvents, network } = harness({
      initial: { ...defaults }, updater,
      route: entry => entry.path === '/auth/config' ? { status: 200, data: {} } : { status: 404, data: {} },
    })
    await controller.bootAuth()
    assert.equal(resolveUpdateFeed(controller.preferences), DEFAULT_UPDATE_URL)
    const offer = await updater.check(resolveUpdateFeed(controller.preferences))
    assert.equal(offer.phase, 'available', offer.error)
    assert.equal(offer.latestVersion, '1.0.5')
    assert.equal(fetched.length, 1)

    const state = await controller.authSetServer('http://127.0.0.1:8814')
    assert.equal(state.loggedIn, false)
    assert.equal(updater.state.phase, 'idle')
    assert.equal(updater.state.latestVersion, undefined)
    assert.equal(sidecarEvents.starts.at(-1).prefs.relayUrl, 'http://127.0.0.1:8814')
    assert.equal(sidecarEvents.starts.at(-1).token, undefined)
    const download = await updater.download()
    assert.equal(download.phase, 'idle')
    assert.equal(fetched.length, 1)
    assert.ok(fetched.every(href => href === DEFAULT_UPDATE_URL))
    assert.ok(network.requests.every(r => r.path !== '/auth/me'))
  } finally {
    globalThis.fetch = originalFetch
  }
})
test('truncated HTTP 401 responses keep status 401 and clear redeem, boot and authState; 503 keeps login', async t => {
  let meMode = 'ok'
  const truncated401 = socket => socket.write(
    'HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{"detail":"rev',
    () => socket.destroy(),
  )
  const server = createServer((req, res) => {
    if (req.url === '/auth/me') {
      if (meMode === 'truncate401') { truncated401(req.socket); return }
      if (meMode === '503') {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end('{"detail":"busy"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ user: verifiedUser }))
      return
    }
    if (req.url === '/auth/redeem') { truncated401(req.socket); return }
    if (req.url === '/auth/config') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"detail":"not found"}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const initial = apply(defaults, { authServerUrl: origin, authToken: token, authTokenOrigin: origin })

  const redeemRun = harness({ initial, fetch })
  await redeemRun.controller.bootAuth()
  await redeemRun.controller.startService()
  assert.equal(redeemRun.controller.user?.user_id, 'test_learner_1')
  await assert.rejects(() => redeemRun.controller.authRedeem('PROMO-2026'), /HTTP 401/)
  assert.equal(redeemRun.controller.user, null)
  assert.equal(redeemRun.controller.preferences.authToken, '')
  assert.equal(redeemRun.controller.preferences.authTokenOrigin, '')
  assert.equal(redeemRun.saved.prefs.authToken, '')
  assert.equal(redeemRun.saved.prefs.authTokenOrigin, '')
  assert.equal(redeemRun.sidecarEvents.starts.at(-1).token, undefined)
  assert.equal(redeemRun.sidecarEvents.starts.at(-1).env.ATTENTION_RELAY_TOKEN, '')
  assert.ok(redeemRun.broadcasts.length >= 1)
  assert.equal((await redeemRun.broadcasts.at(-1)).loggedIn, false)

  meMode = 'truncate401'
  const bootRun = harness({ initial, fetch })
  await bootRun.controller.bootAuth()
  await bootRun.controller.startService()
  assert.equal(bootRun.controller.user, null)
  assert.equal(bootRun.controller.preferences.authToken, '')
  assert.equal(bootRun.controller.preferences.authTokenOrigin, '')
  assert.equal(bootRun.saved.prefs.authToken, '')
  assert.equal(bootRun.saved.prefs.authTokenOrigin, '')
  assert.equal(bootRun.sidecarEvents.starts.at(-1).token, undefined)

  // Live authState revalidation: a truncated 401 must clear memory, disk, sidecar and broadcast.
  meMode = 'ok'
  const liveRun = harness({ initial, fetch })
  await liveRun.controller.bootAuth()
  await liveRun.controller.startService()
  assert.equal(liveRun.controller.user?.user_id, 'test_learner_1')
  const startsBefore = liveRun.sidecarEvents.starts.length, broadcastsBefore = liveRun.broadcasts.length
  meMode = 'truncate401'
  const cleared = await liveRun.controller.authState()
  assert.equal(cleared.loggedIn, false)
  assert.equal(cleared.user, null)
  assert.equal(liveRun.controller.user, null)
  assert.equal(liveRun.controller.preferences.authToken, '')
  assert.equal(liveRun.controller.preferences.authTokenOrigin, '')
  assert.equal(liveRun.saved.prefs.authToken, '')
  assert.equal(liveRun.saved.prefs.authTokenOrigin, '')
  assert.ok(liveRun.sidecarEvents.stops >= 1)
  assert.equal(liveRun.sidecarEvents.starts.length, startsBefore + 1)
  assert.equal(liveRun.sidecarEvents.starts.at(-1).token, undefined)
  assert.equal(liveRun.sidecarEvents.starts.at(-1).env.ATTENTION_RELAY_TOKEN, '')
  assert.ok(liveRun.broadcasts.length > broadcastsBefore)
  assert.equal((await liveRun.broadcasts.at(-1)).loggedIn, false)

  // A 503 on /auth/me is transient: keep the logged-in user so offline local notes stay usable.
  meMode = 'ok'
  const offlineRun = harness({ initial, fetch })
  await offlineRun.controller.bootAuth()
  await offlineRun.controller.startService()
  meMode = '503'
  const kept = await offlineRun.controller.authState()
  assert.equal(kept.loggedIn, true)
  assert.equal(kept.user?.user_id, 'test_learner_1')
  assert.equal(offlineRun.saved.prefs.authToken, token)
  assert.equal(offlineRun.sidecarEvents.stops, 0)
})
test('updater.reset EACCES after committed settings never drops logout broadcast or misreports restarted', async () => {
  const failingUpdater = () => {
    const updater = {
      locking: false, state: { phase: 'idle', currentVersion: '1.0.4' }, resets: 0,
      async check() { return updater.state },
      async reset() { updater.resets += 1; throw Object.assign(Error('EACCES'), { code: 'EACCES' }) },
    }
    return updater
  }
  const oldRelay = 'https://old-relay.example.test'
  const legacy = apply(defaults, { relayUrl: oldRelay, authToken: token, authTokenOrigin: oldRelay })
  const saveRun = harness({ initial: legacy, updater: failingUpdater(), route: meRoute() })
  await saveRun.controller.bootAuth()
  await saveRun.controller.startService()
  assert.equal(saveRun.controller.user?.user_id, 'test_learner_1')
  const result = await saveRun.controller.saveSettings({ relayUrl: 'https://new-relay.example.test' })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.restarted, true)
  assert.equal(saveRun.updater.resets, 1)
  assert.equal(saveRun.controller.user, null)
  assert.equal(saveRun.saved.prefs.relayUrl, 'https://new-relay.example.test')
  assert.equal(saveRun.saved.prefs.authToken, '')
  assert.equal(saveRun.saved.prefs.authTokenOrigin, '')
  assert.equal(saveRun.sidecarEvents.starts.at(-1).token, undefined)
  assert.ok(saveRun.broadcasts.length >= 1)
  assert.equal((await saveRun.broadcasts.at(-1)).loggedIn, false)

  const oldAuth = 'https://auth-old.example.test'
  const initial = apply(defaults, { authServerUrl: oldAuth, authToken: token, authTokenOrigin: oldAuth })
  const serverRun = harness({ initial, updater: failingUpdater(), route: meRoute() })
  await serverRun.controller.bootAuth()
  await serverRun.controller.startService()
  const beforeBroadcasts = serverRun.broadcasts.length
  const state = await serverRun.controller.authSetServer('http://127.0.0.1:8814')
  assert.equal(state.loggedIn, false)
  assert.equal(serverRun.updater.resets, 1)
  assert.equal(serverRun.controller.user, null)
  assert.equal(serverRun.saved.prefs.authServerUrl, 'http://127.0.0.1:8814')
  assert.equal(serverRun.saved.prefs.relayUrl, 'http://127.0.0.1:8814')
  assert.equal(serverRun.saved.prefs.authToken, '')
  assert.equal(serverRun.saved.prefs.authTokenOrigin, '')
  assert.equal(serverRun.sidecarEvents.starts.at(-1).token, undefined)
  assert.ok(serverRun.broadcasts.length > beforeBroadcasts)
  assert.equal((await serverRun.broadcasts.at(-1)).loggedIn, false)
})
test('controller delegates revealSecret, downloadUpdate and installUpdate', async () => {
  const relaySecret = 'relay-secret-token-123', customSecret = 'custom-api-key-123'
  const initial = apply(defaults, { relayToken: relaySecret, customApiKey: customSecret })
  const downloads = [], installs = [], quits = []
  const updater = {
    locking: false, state: { phase: 'available', currentVersion: '1.0.4' }, resets: 0,
    async check() { return updater.state },
    async reset() {},
    async download() { downloads.push(1); return { phase: 'downloading', currentVersion: '1.0.4' } },
    async install(pid) { installs.push(pid) },
  }
  const sidecar = { pid: 4242, stop: async () => {}, start: async () => {} }
  const { controller } = harness({
    initial, updater, sidecar, meta: { ...meta, packaged: true }, deps: { quit: () => quits.push(1) },
  })
  await controller.bootAuth()
  assert.equal(controller.revealSecret('relay'), relaySecret)
  assert.equal(controller.revealSecret('custom'), customSecret)
  assert.throws(() => controller.revealSecret('other'), /无效的密钥类型/)
  assert.equal(controller.updateState().phase, 'available')
  assert.equal((await controller.downloadUpdate()).phase, 'downloading')
  assert.equal(downloads.length, 1)
  assert.deepEqual(await controller.installUpdate(), { ok: true })
  assert.deepEqual(installs, [4242])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(quits.length, 1)

  const unpackaged = harness({ initial, updater, sidecar, deps: { quit: () => quits.push(2) } })
  assert.deepEqual(await unpackaged.controller.installUpdate(), { ok: false, error: '请在安装版中完成设置后重试' })
  assert.equal(installs.length, 1)

  const failing = harness({
    initial,
    updater: { ...updater, install: async () => { throw Error('校验失败') } },
    sidecar, meta: { ...meta, packaged: true }, deps: { quit: () => quits.push(3) },
  })
  assert.deepEqual(await failing.controller.installUpdate(), { ok: false, error: '校验失败' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(quits.length, 1)
})

const AUTH_URL = 'https://auth.example.test'
const sessionPrefs = () => apply(defaults, { authServerUrl: AUTH_URL, authToken: token, authTokenOrigin: AUTH_URL })
const okUser = () => ({ status: 200, data: { user: verifiedUser } })
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
async function waitFor(fn) {
  for (let i = 0; i < 500 && !fn(); i++) await new Promise(r => setTimeout(r, 0))
  assert.ok(fn(), 'condition not reached')
}
function gatedRoute() {
  const gates = []
  return { gates, route: entry => {
    if (entry.path !== '/auth/me') return { status: 200, data: {} }
    const gate = deferred(); gates.push(gate); return gate.promise
  } }
}
async function booted(initial = sessionPrefs(), extra = {}) {
  const { gates, route } = gatedRoute()
  const run = harness({ initial, route, ...extra })
  const boot = run.controller.bootAuth()
  await waitFor(() => gates.length >= 1)
  gates[0].resolve(okUser())
  await boot
  await run.controller.startService()
  return { ...run, gates }
}
function assertCleared(run, state, starts = run.sidecarEvents.starts) {
  assert.equal(state.loggedIn, false)
  assert.equal(run.controller.user, null)
  assert.equal(run.controller.preferences.authToken, '')
  assert.equal(run.saved.prefs.authToken, '')
  assert.equal(starts.at(-1)?.token, undefined)
}
test('concurrent authState coalesces into one /auth/me and 401 clears the session', async () => {
  const run = await booted()
  const p1 = run.controller.authState(), p2 = run.controller.authState(), p3 = run.controller.authState()
  await waitFor(() => run.gates.length >= 2)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(run.gates.length, 2, 'three concurrent authState calls share one center request')
  run.gates[1].resolve({ status: 401, data: { detail: 'expired' } })
  for (const state of await Promise.all([p1, p2, p3])) assert.equal(state.loggedIn, false)
  assertCleared(run, await p1)
  assert.equal(run.controller.preferences.authTokenOrigin, '')
  assert.equal(run.saved.prefs.authTokenOrigin, '')
  assert.equal((await run.broadcasts.at(-1)).loggedIn, false)
})
test('authState reuses a result inside 15s; authRetryOnline forces one fresh check', async () => {
  const run = await booted()
  const first = run.controller.authState()
  await waitFor(() => run.gates.length >= 2)
  run.gates[1].resolve(okUser())
  assert.equal((await first).loggedIn, true)
  assert.equal((await run.controller.authState()).loggedIn, true)
  assert.equal(run.gates.length, 2)
  const forced = run.controller.authRetryOnline()
  await waitFor(() => run.gates.length >= 3)
  run.gates[2].resolve(okUser())
  assert.equal((await forced).loggedIn, true)
  assert.equal(run.gates.length, 3)
})
test('late authState 200 after authLogout is discarded and disk stays signed out', async () => {
  const run = await booted()
  const pendingState = run.controller.authState()
  await waitFor(() => run.gates.length >= 2)
  const loggedOut = await run.controller.authLogout()
  assert.equal(loggedOut.loggedIn, false)
  assert.equal(run.saved.prefs.authToken, '')
  run.gates[1].resolve(okUser())
  assertCleared(run, await pendingState)
})
test('saveSettings overlapping authState 401 serializes writes and never restores the cleared token', async () => {
  const restartGate = deferred()
  const starts = []
  const sidecar = {
    stop: async () => {},
    start: async (prefs, authToken) => {
      starts.push({ prefs: structuredClone(prefs), token: authToken })
      if (starts.length === 2) await restartGate.promise
    },
  }
  const run = await booted(sessionPrefs(), { sidecar })
  const pendingState = run.controller.authState()
  await waitFor(() => run.gates.length >= 2)
  const pendingSave = run.controller.saveSettings({ relayUrl: 'https://new-relay.example.test' })
  await waitFor(() => starts.length >= 2)
  run.gates[1].resolve({ status: 401, data: { detail: 'expired' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(run.saved.prefs.authToken, token)
  restartGate.resolve()
  const saved = await pendingSave
  assert.equal(saved.ok, true, saved.error)
  assert.equal(saved.restarted, true)
  assert.equal(run.saved.prefs.relayUrl, 'https://new-relay.example.test')
  assertCleared(run, await pendingState, starts)
  assert.equal(run.saved.prefs.authTokenOrigin, '')
  assert.ok(run.broadcasts.length >= 1)
  assert.equal((await run.broadcasts.at(-1)).loggedIn, false)
})
