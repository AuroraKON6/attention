import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, defaults } from '../out/config.js'
import { DesktopController } from '../out/controller.js'
import { aiEnvironment } from '../out/sidecar.js'
import { mandatoryAllowsIpc } from '../out/main.js'
import { parseAuthConfig, parsePasswordLogin } from '../out/authClient.js'

const authUrl = 'https://auth.example.test'
const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJiZXRhMSJ9.signature0123456789'
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' },
})
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej }); return { promise, resolve, reject } }
const user = (overrides = {}) => ({
  user_id: 'u_beta1', username: 'beta1', display_name: 'Beta', role: 'user', plan: 'free',
  plan_until: null, is_test: false, ai_unlimited: true, ...overrides,
})

function harness({ initial = { ...defaults }, route, updaterState = { phase: 'idle', currentVersion: '1.0.4' },
  meta, save, sidecar } = {}) {
  const saved = { prefs: structuredClone(initial), saves: 0 }
  const store = {
    load: async () => structuredClone(saved.prefs),
    save: save ? next => save(next, saved) : async next => { saved.prefs = structuredClone(next); saved.saves += 1 },
  }
  const requests = []
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input))
    const entry = {
      url: String(input), host: url.host, path: url.pathname, method: init.method ?? 'GET',
      authorization: new Headers(init.headers).get('authorization'),
      body: init.body ? JSON.parse(init.body) : undefined,
    }
    requests.push(entry)
    return route(entry)
  }
  const starts = [], stops = [], broadcasts = []
  const updater = {
    locking: false, state: structuredClone(updaterState),
    async check() { return updater.state }, async reset() {},
    async install() { throw Error('安装失败') },
  }
  const defaultSidecar = {
    stop: async () => { stops.push(1) },
    start: async (prefs, authToken, authUser) => {
      starts.push({ prefs: structuredClone(prefs), token: authToken, user: authUser ? structuredClone(authUser) : authUser,
        env: aiEnvironment(prefs, authToken, authUser) })
    },
  }
  const controller = new DesktopController({
    store, updater, fetch: fetchImpl, meta: meta ?? { dataDir: '/tmp', platform: 'darwin', appVersion: '1.0.4', arch: 'arm64', packaged: false },
    sidecar: sidecar ?? defaultSidecar,
    broadcast: () => { broadcasts.push(1) },
  })
  return { controller, saved, requests, starts, stops, broadcasts, updater }
}

test('sidecar env injects unlimited identity only for an explicit trusted flag', () => {
  assert.deepEqual(aiEnvironment(defaults, undefined, null), { ATTENTION_RELAY_URL: '', ATTENTION_RELAY_TOKEN: '' })
  assert.deepEqual(aiEnvironment(defaults, undefined, user({ ai_unlimited: false })),
    { ATTENTION_RELAY_URL: '', ATTENTION_RELAY_TOKEN: '' })
  assert.deepEqual(aiEnvironment(defaults, undefined, user()), {
    ATTENTION_RELAY_URL: '', ATTENTION_RELAY_TOKEN: '', LUMINA_AUTH_USER_ID: 'u_beta1', LUMINA_AI_UNLIMITED: '1',
  })
  assert.deepEqual(aiEnvironment(defaults, undefined, user({ user_id: 'bad id\n' })),
    { ATTENTION_RELAY_URL: '', ATTENTION_RELAY_TOKEN: '' })
  assert.deepEqual(aiEnvironment(apply(defaults, { aiMode: 'custom' }), undefined, user()), {
    LUMINA_AUTH_USER_ID: 'u_beta1', LUMINA_AI_UNLIMITED: '1',
  })
  assert.equal(mandatoryAllowsIpc('authPasswordLogin'), false)
  assert.deepEqual(parsePasswordLogin({ identifier: ' beta1 ', password: ' p w ' }), { identifier: 'beta1', password: ' p w ' })
  assert.equal(parsePasswordLogin({ identifier: '', password: 'x' }), null)
  assert.equal(parsePasswordLogin({ identifier: 'beta1', password: 'x'.repeat(257) }), null)
  assert.deepEqual(parseAuthConfig({ dev_otp: false, password_login_enabled: true, otp_login_enabled: false,
    allow_self_register: false, test_accounts: [] }), {
    devOtp: false, passwordLoginEnabled: true, otpLoginEnabled: false, allowSelfRegister: false, testAccounts: [],
  })
})

test('authPasswordLogin sends credentials only to the auth server and injects unlimited env after success', async () => {
  const fetchRoute = entry => {
    if (entry.path === '/auth/password-login') return json({ ok: true, token, user: user() })
    if (entry.path === '/auth/me') return json({ user: user() })
    if (entry.path === '/auth/config') return json({})
    return json({ detail: 'not found' }, 404)
  }
  const run = harness({ initial: apply(defaults, { authServerUrl: authUrl }), route: fetchRoute })
  await run.controller.bootAuth()
  await run.controller.startService()
  const result = await run.controller.authPasswordLogin(' beta1 ', 'Sup3r-Secret-Password')
  assert.equal(result.loggedIn, true, result.error)
  assert.equal(result.errorStatus, undefined)
  assert.equal(run.controller.user?.ai_unlimited, true)
  assert.equal(result.user?.ai_unlimited, true)
  assert.equal(run.saved.prefs.authToken, token)
  assert.equal(run.saved.prefs.authTokenOrigin, authUrl)
  const request = run.requests.find(r => r.path === '/auth/password-login')
  assert.equal(request.method, 'POST')
  assert.equal(request.host, 'auth.example.test')
  assert.equal(request.authorization, null)
  assert.deepEqual(request.body, { identifier: 'beta1', password: 'Sup3r-Secret-Password' })
  assert.equal(run.requests.some(r => JSON.stringify(r.body ?? '').includes('Sup3r-Secret-Password') && r.path !== '/auth/password-login'), false)
  const started = run.starts.at(-1)
  assert.equal(started.token, token)
  assert.equal(started.user?.user_id, 'u_beta1')
  assert.equal(started.env.LUMINA_AUTH_USER_ID, 'u_beta1')
  assert.equal(started.env.LUMINA_AI_UNLIMITED, '1')
  assert.ok(run.stops.length >= 1 && run.broadcasts.length >= 1)
  assert.ok(!JSON.stringify(run.saved.prefs).includes('Sup3r-Secret-Password'))

  const locked = harness({ initial: apply(defaults, { authServerUrl: authUrl }), route: fetchRoute })
  locked.updater.locking = true
  const blocked = await locked.controller.authPasswordLogin('beta1', 'Sup3r-Secret-Password')
  assert.equal(blocked.errorStatus, 409)
  assert.equal(locked.requests.length, 0)

  locked.updater.locking = false
  const invalid = await locked.controller.authPasswordLogin('beta1', 'x'.repeat(257))
  assert.equal(invalid.errorStatus, 400)
  assert.equal(JSON.stringify(invalid).includes('x'.repeat(257)), false)
})

test('failed password login preserves existing session and never logs or clears it', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  const existing = user({ ai_unlimited: false, username: 'existing' })
  const run = harness({ initial, route: entry => {
    if (entry.path === '/auth/me') return json({ user: existing })
    if (entry.path === '/auth/password-login') {
      return json({ detail: '账号或密码错误', code: 'invalid_credentials' }, 401)
    }
    return json({})
  } })
  await run.controller.bootAuth()
  await run.controller.startService()
  const before = run.starts.length
  const failed = await run.controller.authPasswordLogin('beta1', 'Wrong-Secret-999')
  assert.equal(failed.errorStatus, 401)
  assert.equal(failed.errorCode, 'invalid_credentials')
  assert.equal(failed.error, '账号或密码错误')
  assert.equal(JSON.stringify(failed).includes('Wrong-Secret-999'), false)
  assert.equal(run.controller.user?.user_id, existing.user_id)
  assert.equal(run.controller.user?.ai_unlimited, false)
  assert.equal(run.saved.prefs.authToken, token)
  assert.equal(run.saved.prefs.authTokenOrigin, authUrl)
  assert.equal(run.starts.length, before)
})

test('authState revokes and restores sidecar unlimited env immediately when ai_unlimited or plan changes', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  let current = user({ ai_unlimited: true, plan: 'free' })
  const run = harness({ initial, route: entry => {
    if (entry.path === '/auth/me') return json({ user: current })
    if (entry.path === '/auth/config') return json({})
    return json({})
  } })
  await run.controller.bootAuth()
  await run.controller.startService()
  assert.equal(run.starts.length, 1)
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, '1')
  assert.equal(run.starts.at(-1).env.LUMINA_AUTH_USER_ID, current.user_id)

  current = user({ ai_unlimited: false, plan: 'free' })
  const revoked = await run.controller.authRetryOnline()
  assert.equal(revoked.user?.ai_unlimited, false)
  assert.equal(run.controller.user?.ai_unlimited, false)
  assert.equal(run.starts.length, 2)
  assert.ok(run.stops.length >= 1)
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
  assert.equal(run.starts.at(-1).env.LUMINA_AUTH_USER_ID, undefined)
  assert.equal(run.broadcasts.length, 1)

  current = user({ ai_unlimited: false, plan: 'pro' })
  const upgraded = await run.controller.authRetryOnline()
  assert.equal(upgraded.user?.plan, 'pro')
  assert.equal(run.starts.length, 3)
  assert.equal(run.broadcasts.length, 2)

  const stable = await run.controller.authState()
  assert.equal(stable.user?.plan, 'pro')
  assert.equal(run.starts.length, 3)
  assert.equal(run.broadcasts.length, 2)
})

test('mandatory lock withholds the unlimited sidecar identity and authPasswordLogin logout race stays signed out', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  const lockedRun = harness({ initial, updaterState: { phase: 'error', currentVersion: '1.0.4', mandatory: true, minVersion: '1.0.5' },
    route: entry => entry.path === '/auth/me' ? json({ user: user() }) : json({}) })
  await lockedRun.controller.bootAuth()
  await lockedRun.controller.startService()
  assert.equal(lockedRun.controller.user?.ai_unlimited, true)
  assert.equal(lockedRun.starts.at(-1).token, undefined)
  assert.equal(lockedRun.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)

  const gate = deferred()
  let loginSeen = false
  const race = harness({ initial: apply(defaults, { authServerUrl: authUrl }), route: async entry => {
    if (entry.path === '/auth/password-login') { loginSeen = true; return gate.promise }
    if (entry.path === '/auth/me') return json({ detail: 'expired' }, 401)
    if (entry.path === '/auth/logout') return json({})
    return json({})
  } })
  await race.controller.bootAuth()
  await race.controller.startService()
  const pending = race.controller.authPasswordLogin('beta1', 'Race-Secret-123')
  while (!loginSeen) await new Promise(resolve => setTimeout(resolve, 0))
  const logoutPending = race.controller.authLogout()
  await new Promise(resolve => setImmediate(resolve))
  gate.resolve(json({ ok: true, token, user: user() }))
  const late = await pending
  assert.equal(late.loggedIn, true)
  const loggedOut = await logoutPending
  assert.equal(loggedOut.loggedIn, false)
  assert.equal(race.controller.user, null)
  assert.equal(race.saved.prefs.authToken, '')
  assert.equal(race.saved.prefs.authTokenOrigin, '')
  assert.equal((await race.controller.authState()).loggedIn, false)
})

test('concurrent authState requests coalesce and clear sidecar unlimited env', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  let meCalls = 0
  const gate = deferred()
  const run = harness({ initial, route: entry => {
    if (entry.path === '/auth/me') { meCalls += 1; return meCalls === 1 ? json({ user: user({ ai_unlimited: true }) }) : gate.promise }
    if (entry.path === '/auth/config') return json({})
    return json({})
  } })
  await run.controller.bootAuth()
  await run.controller.startService()
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, '1')
  const first = run.controller.authState(), second = run.controller.authState(), third = run.controller.authState()
  while (meCalls < 2) await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(meCalls, 2, 'three concurrent authState calls share one /auth/me')
  gate.resolve(json({ user: user({ ai_unlimited: false }) }))
  const states = await Promise.all([first, second, third])
  assert.ok(states.every(state => state.loggedIn && state.user?.ai_unlimited === false))
  assert.equal(run.controller.user?.ai_unlimited, false)
  assert.equal(run.starts.length, 2)
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
})

test('authState revocation under updater.locking flushes sidecar restart after unlock', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  let current = user({ ai_unlimited: true })
  const run = harness({ initial, route: entry => entry.path === '/auth/me' ? json({ user: current }) : json({}) })
  await run.controller.bootAuth()
  await run.controller.startService()
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, '1')
  run.updater.locking = true
  current = user({ ai_unlimited: false })
  const revoked = await run.controller.authState()
  assert.equal(revoked.user?.ai_unlimited, false)
  assert.equal(run.controller.user?.ai_unlimited, false)
  assert.equal(run.starts.length, 1, 'restart must wait while updater is locking')
  run.updater.locking = false
  assert.equal(await run.controller.flushPendingSidecarSync(), true)
  assert.equal(run.starts.length, 2)
  assert.ok(run.stops.length >= 1)
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
  assert.equal(await run.controller.flushPendingSidecarSync(), false)
})

test('redeem revocation and auth-source switch clear activeUser and sidecar unlimited env', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  const run = harness({ initial, route: entry => {
    if (entry.path === '/auth/me') return json({ user: user({ ai_unlimited: true }) })
    if (entry.path === '/auth/redeem') return json({ ok: true, user: user({ ai_unlimited: false, plan: 'free' }) })
    if (entry.path === '/auth/config') return json({})
    return json({})
  } })
  await run.controller.bootAuth()
  await run.controller.startService()
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, '1')
  const redeemed = await run.controller.authRedeem('PROMO-2026')
  assert.equal(redeemed.ai_unlimited, false)
  assert.equal(run.controller.user?.ai_unlimited, false)
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
  assert.ok(run.stops.length >= 1)

  const switchRun = harness({ initial, route: entry => entry.path === '/auth/me' ? json({ user: user({ ai_unlimited: true }) }) : json({}) })
  await switchRun.controller.bootAuth()
  await switchRun.controller.startService()
  assert.equal(switchRun.starts.at(-1).env.LUMINA_AI_UNLIMITED, '1')
  const switched = await switchRun.controller.authSetServer('http://127.0.0.1:8814')
  assert.equal(switched.loggedIn, false)
  assert.equal(switchRun.controller.user, null)
  assert.equal(switchRun.starts.at(-1).token, undefined)
  assert.equal(switchRun.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
  assert.equal(switchRun.starts.at(-1).env.LUMINA_AUTH_USER_ID, undefined)

  const legacy = apply(defaults, { relayUrl: 'https://old-relay.example.test', authToken: token, authTokenOrigin: 'https://old-relay.example.test' })
  const saveRun = harness({ initial: legacy, route: entry => entry.path === '/auth/me' ? json({ user: user({ ai_unlimited: true }) }) : json({}) })
  await saveRun.controller.bootAuth()
  await saveRun.controller.startService()
  const saved = await saveRun.controller.saveSettings({ relayUrl: 'https://new-relay.example.test' })
  assert.equal(saved.ok, true, saved.error)
  assert.equal(saveRun.controller.user, null)
  assert.equal(saveRun.saved.prefs.authToken, '')
  assert.equal(saveRun.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
  assert.equal(saveRun.starts.at(-1).env.LUMINA_AUTH_USER_ID, undefined)
})

test('authPasswordLogin never echoes server error bodies containing the password', async () => {
  const secret = 'MySuperSecretPass!99'
  for (const [status, bodyCode] of [[401, 'invalid_credentials'], [400, 'invalid_input'], [500, 'server_error']]) {
    const run = harness({ initial: apply(defaults, { authServerUrl: authUrl }), route: entry => {
      if (entry.path === '/auth/password-login') {
        return json({ detail: `bad password ${secret}`, message: `echo ${secret}`, code: bodyCode }, status)
      }
      return json({})
    } })
    await run.controller.bootAuth()
    await run.controller.startService()
    const result = await run.controller.authPasswordLogin('beta1', secret)
    assert.equal(result.errorStatus, status)
    assert.equal(JSON.stringify(result).includes(secret), false, 'result must not echo password')
    assert.equal(JSON.stringify(run.broadcasts).includes(secret), false, 'broadcasts must not echo password')
    if (status === 401) assert.equal(result.error, '账号或密码错误')
    if (status === 400) assert.equal(result.error, '请输入有效的账号和密码')
    if (status === 500) assert.equal(result.error, '认证服务暂不可用，请稍后重试')
  }
})


test('authState caches success within 15s and manual retry applies newer revocation', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  let meCalls = 0
  const run = harness({ initial, route: entry => {
    if (entry.path === '/auth/me') {
      meCalls += 1
      return meCalls === 1 ? json({ user: user({ ai_unlimited: true }) })
        : meCalls === 2 ? json({ user: user({ ai_unlimited: true }) }) : json({ detail: 'expired', code: 'unauthorized' }, 401)
    }
    return json({})
  } })
  await run.controller.bootAuth()
  await run.controller.startService()
  assert.equal((await run.controller.authState()).user?.ai_unlimited, true)
  assert.equal((await run.controller.authState()).user?.ai_unlimited, true)
  assert.equal(meCalls, 2, '15s window reuses cached success')
  const revoked = await run.controller.authRetryOnline()
  assert.equal(revoked.loggedIn, false)
  assert.equal(run.controller.user, null)
  assert.equal(run.controller.preferences.authToken, '')
})

test('slow authState cannot overwrite authRedeem revocation after shared sequence bump', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  let meCalls = 0
  const slowGate = deferred()
  const run = harness({ initial, route: entry => {
    if (entry.path === '/auth/me') {
      meCalls += 1
      return meCalls === 1 ? json({ user: user({ ai_unlimited: true }) }) : slowGate.promise
    }
    if (entry.path === '/auth/redeem') return json({ ok: true, user: user({ ai_unlimited: false, plan: 'free' }) })
    return json({})
  } })
  await run.controller.bootAuth()
  await run.controller.startService()
  const slow = run.controller.authState()
  while (meCalls < 2) await new Promise(resolve => setTimeout(resolve, 0))
  const redeemed = await run.controller.authRedeem('PROMO-2026')
  assert.equal(redeemed.ai_unlimited, false)
  assert.equal(run.controller.user?.ai_unlimited, false)
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
  const starts = run.starts.length
  slowGate.resolve(json({ user: user({ ai_unlimited: true }) }))
  await slow
  assert.equal(run.controller.user?.ai_unlimited, false)
  assert.equal(run.starts.length, starts)
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
})

test('authState skipped during redeem marks pending revalidation and runs after redeem', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  let current = user({ ai_unlimited: true })
  let meCalls = 0
  let redeemSeen = false
  const redeemGate = deferred()
  const run = harness({ initial, route: entry => {
    if (entry.path === '/auth/me') { meCalls += 1; return json({ user: current }) }
    if (entry.path === '/auth/redeem') { redeemSeen = true; return redeemGate.promise }
    return json({})
  } })
  await run.controller.bootAuth()
  await run.controller.startService()
  const pending = run.controller.authRedeem('PROMO-2026')
  while (!redeemSeen) await new Promise(resolve => setTimeout(resolve, 0))
  current = user({ ai_unlimited: false })
  const during = await run.controller.authState()
  assert.equal(during.loggedIn, true, 'authState during redeem returns without blocking')
  assert.equal(meCalls, 1, 'no /auth/me fetch during redeem')
  redeemGate.resolve(json({ ok: true, user: user({ ai_unlimited: true }) }))
  await pending
  assert.equal(meCalls, 2, 'redeem finally revalidates /auth/me')
  assert.equal(run.controller.user?.ai_unlimited, false)
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
})

test('authSetServer save failure keeps epoch so in-flight revocation still commits and clears env', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  let meCalls = 0
  const meGate = deferred()
  const run = harness({
    initial,
    save: async () => { throw Error('disk full') },
    route: entry => {
      if (entry.path === '/auth/me') { meCalls += 1; return meCalls === 1 ? json({ user: user({ ai_unlimited: true }) }) : meGate.promise }
      return json({})
    },
  })
  await run.controller.bootAuth()
  await run.controller.startService()
  const pendingState = run.controller.authState()
  while (meCalls < 2) await new Promise(resolve => setTimeout(resolve, 0))
  await assert.rejects(() => run.controller.authSetServer('http://127.0.0.1:8814'), /disk full/)
  meGate.resolve(json({ user: user({ ai_unlimited: false }) }))
  const state = await pendingState
  assert.equal(state.loggedIn, true)
  assert.equal(run.controller.user?.ai_unlimited, false)
  assert.equal(run.controller.preferences.authToken, token)
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
})

test('install failure unlock flushes pending deletion sidecar restart', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  let current = user({ ai_unlimited: true })
  const run = harness({
    initial,
    meta: { dataDir: '/tmp', platform: 'darwin', appVersion: '1.0.4', arch: 'arm64', packaged: true },
    route: entry => entry.path === '/auth/me' ? json({ user: current }) : json({}),
  })
  await run.controller.bootAuth()
  await run.controller.startService()
  run.updater.locking = true
  current = user({ ai_unlimited: false })
  await run.controller.authState()
  assert.equal(run.starts.length, 1)
  run.updater.locking = false
  const result = await run.controller.installUpdate()
  assert.equal(result.ok, false)
  assert.match(result.error, /安装失败/)
  assert.equal(run.starts.length, 2)
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
})

test('logout restart failure releases queue without deadlock and flushes outside queue', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  const starts = []
  let attempts = 0
  const sidecar = {
    stop: async () => {},
    start: async (prefs, authToken, authUser) => {
      attempts += 1
      if (attempts === 2) throw Error('sidecar busy')
      starts.push({ prefs: structuredClone(prefs), token: authToken,
        env: aiEnvironment(prefs, authToken, authUser) })
    },
  }
  const run = harness({ initial, sidecar, route: entry => {
    if (entry.path === '/auth/me') return json({ user: user({ ai_unlimited: true }) })
    if (entry.path === '/auth/logout') return json({ ok: true })
    return json({})
  } })
  await run.controller.bootAuth()
  await run.controller.startService()
  assert.equal(attempts, 1)
  const loggedOut = await Promise.race([
    run.controller.authLogout(),
    new Promise((_, reject) => setTimeout(() => reject(Error('authLogout timed out')), 2000)),
  ])
  assert.equal(loggedOut.loggedIn, false)
  assert.equal(run.controller.user, null)
  assert.equal(attempts, 3, 'failed restart then outside-queue retry')
  assert.equal(starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
})

test('invalidate restart failure releases authState without deadlock and flushes outside queue', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  const starts = []
  let attempts = 0
  const sidecar = {
    stop: async () => {},
    start: async (prefs, authToken, authUser) => {
      attempts += 1
      if (attempts === 2) throw Error('sidecar busy')
      starts.push({ prefs: structuredClone(prefs), token: authToken,
        env: aiEnvironment(prefs, authToken, authUser) })
    },
  }
  let meCalls = 0
  const run = harness({ initial, sidecar, route: entry => {
    if (entry.path === '/auth/me') {
      meCalls += 1
      return meCalls === 1 ? json({ user: user({ ai_unlimited: true }) }) : json({ detail: 'expired' }, 401)
    }
    return json({})
  } })
  await run.controller.bootAuth()
  await run.controller.startService()
  const state = await Promise.race([
    run.controller.authState(),
    new Promise((_, reject) => setTimeout(() => reject(Error('authState timed out')), 2000)),
  ])
  assert.equal(state.loggedIn, false)
  assert.equal(run.controller.user, null)
  assert.equal(attempts, 3, 'failed restart then outside-queue retry')
  assert.equal(starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
})

test('install failure unlock while another queued flush is running retries pending restart', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  let current = user({ ai_unlimited: true })
  const releaseFailure = deferred()
  let attempts = 0
  const starts = []
  const sidecar = {
    stop: async () => {},
    start: async (prefs, authToken, authUser) => {
      attempts += 1
      if (attempts === 2) {
        await releaseFailure.promise
        throw Error('sidecar transient failure')
      }
      starts.push({ prefs: structuredClone(prefs), token: authToken,
        env: aiEnvironment(prefs, authToken, authUser) })
    },
  }
  const run = harness({
    initial, sidecar,
    meta: { dataDir: '/tmp', platform: 'darwin', appVersion: '1.0.4', arch: 'arm64', packaged: true },
    route: entry => entry.path === '/auth/me' ? json({ user: current }) : json({}),
  })
  await run.controller.bootAuth()
  await run.controller.startService()
  assert.equal(attempts, 1); assert.equal(starts.at(-1).env.LUMINA_AI_UNLIMITED, '1')
  run.updater.locking = true
  current = user({ ai_unlimited: false })
  await run.controller.authState()
  assert.equal(attempts, 1)
  run.updater.locking = false
  const firstFlush = run.controller.flushPendingSidecarSync()
  while (attempts < 2) await new Promise(resolve => setTimeout(resolve, 0))
  const installing = run.controller.installUpdate()
  await new Promise(resolve => setTimeout(resolve, 0))
  releaseFailure.resolve()
  const [firstResult, installed] = await Promise.all([firstFlush, installing])
  assert.equal(firstResult, false); assert.equal(installed.ok, false); assert.match(installed.error, /安装失败/)
  assert.equal(attempts, 3, 'queued unlock flush must retry after the in-flight flush fails')
  assert.equal(starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
  assert.equal(await run.controller.flushPendingSidecarSync(), false)
})

test('redeem revalidation logout returns session_expired instead of stale redeemed user', async () => {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  let meCalls = 0
  let redeemSeen = false
  const redeemGate = deferred()
  const run = harness({ initial, route: entry => {
    if (entry.path === '/auth/me') {
      meCalls += 1
      return meCalls === 1 ? json({ user: user({ ai_unlimited: true }) }) : json({ detail: 'expired' }, 401)
    }
    if (entry.path === '/auth/redeem') { redeemSeen = true; return redeemGate.promise }
    return json({})
  } })
  await run.controller.bootAuth()
  await run.controller.startService()
  const pending = run.controller.authRedeem('PROMO-2026')
  while (!redeemSeen) await new Promise(resolve => setTimeout(resolve, 0))
  const during = await run.controller.authState()
  assert.equal(during.loggedIn, true)
  assert.equal(meCalls, 1)
  redeemGate.resolve(json({ ok: true, user: user({ plan: 'pro', ai_unlimited: true }) }))
  const result = await pending
  assert.equal(result.ok, false); assert.equal(result.error, '会话已失效，请重新登录')
  assert.equal(result.errorCode, 'session_expired'); assert.equal(result.errorStatus, 401); assert.equal(result.user, undefined)
  assert.equal(run.controller.user, null)
  assert.equal(run.saved.prefs.authToken, ''); assert.equal(run.saved.prefs.authTokenOrigin, '')
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined); assert.equal(meCalls, 2)
})
