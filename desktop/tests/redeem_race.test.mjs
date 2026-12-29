import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, defaults } from '../out/config.js'
import { DesktopController } from '../out/controller.js'
import { aiEnvironment } from '../out/sidecar.js'

const authUrl = 'https://auth.example.test'
const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJiZXRhMSJ9.signature0123456789'
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' },
})
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej }); return { promise, resolve, reject } }
const user = (overrides = {}) => ({
  user_id: 'u_beta1', username: 'beta1', display_name: 'Beta', role: 'user', plan: 'free',
  plan_until: null, is_test: false, ai_unlimited: false, ...overrides,
})

function harness(route, broadcast) {
  const initial = apply(defaults, { authServerUrl: authUrl, authToken: token, authTokenOrigin: authUrl })
  const requests = []
  let controller
  const starts = []
  const sidecar = {
    stop: async () => {},
    start: async (prefs, authToken, authUser) => {
      starts.push({ prefs: structuredClone(prefs), token: authToken, env: aiEnvironment(prefs, authToken, authUser) })
    },
  }
  controller = new DesktopController({
    store: { load: async () => structuredClone(initial), save: async () => {} },
    updater: { locking: false, state: { phase: 'idle', currentVersion: '1.0.4' }, check: async () => ({}), reset: async () => {}, install: async () => {} },
    fetch: async (input, init = {}) => {
      const url = new URL(String(input))
      const entry = { path: url.pathname, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined }
      requests.push(entry)
      return route(entry)
    },
    meta: { dataDir: '/tmp', platform: 'darwin', appVersion: '1.0.4', arch: 'arm64', packaged: false },
    sidecar,
    broadcast,
  })
  return { controller, requests, starts }
}

test('authRedeem waits for pending revalidation and broadcasts after its promise resolves', async () => {
  let meCalls = 0, redeemSeen = false
  const redeemGate = deferred(), revalidateGate = deferred()
  const events = []
  const order = []
  const run = harness(entry => {
    if (entry.path === '/auth/me') {
      meCalls += 1
      return meCalls === 1 ? json({ user: user() }) : revalidateGate.promise
    }
    if (entry.path === '/auth/redeem') { redeemSeen = true; return redeemGate.promise }
    return json({})
  }, () => events.push(run.controller.user ? `user:${run.controller.user.plan}` : 'none'))
  await run.controller.bootAuth()
  await run.controller.startService()
  const pending = run.controller.authRedeem('PROMO-2026')
  pending.then(() => order.push('resolved'))
  while (!redeemSeen) await new Promise(resolve => setTimeout(resolve, 0))
  const during = await run.controller.authState()
  assert.equal(during.loggedIn, true)
  const redeemed = user({ plan: 'pro', ai_unlimited: true })
  redeemGate.resolve(json({ ok: true, user: redeemed }))
  while (meCalls < 2) await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(order, [])
  assert.equal(events.length, 0, 'no success broadcast before revalidation completes')
  revalidateGate.resolve(json({ user: redeemed }))
  const result = await pending
  order.push('await-continued')
  assert.equal(result.plan, 'pro')
  assert.deepEqual(order, ['resolved', 'await-continued'])
  assert.equal(events.length, 0, 'success broadcast must wait until after IPC promise resolution')
  await Promise.resolve()
  assert.deepEqual(events, ['user:pro'])
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, '1')
})

test('authRedeem revalidation logout returns session_expired and emits no success state', async () => {
  let meCalls = 0, redeemSeen = false
  const redeemGate = deferred()
  const events = []
  const run = harness(entry => {
    if (entry.path === '/auth/me') {
      meCalls += 1
      return meCalls === 1 ? json({ user: user({ ai_unlimited: true }) }) : json({ detail: 'expired' }, 401)
    }
    if (entry.path === '/auth/redeem') { redeemSeen = true; return redeemGate.promise }
    return json({})
  }, () => events.push(run.controller.user ? `user:${run.controller.user.plan}` : 'none'))
  await run.controller.bootAuth()
  await run.controller.startService()
  const pending = run.controller.authRedeem('PROMO-2026')
  while (!redeemSeen) await new Promise(resolve => setTimeout(resolve, 0))
  await run.controller.authState()
  redeemGate.resolve(json({ ok: true, user: user({ plan: 'pro', ai_unlimited: true }) }))
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'session_expired')
  assert.equal(result.errorStatus, 401)
  assert.equal(run.controller.user, null)
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(events, ['none'], 'logout state may broadcast, never a success user')
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
})

test('authRedeem suppresses nested revalidation success broadcast and emits one latest state', async () => {
  let meCalls = 0, redeemSeen = false
  const redeemGate = deferred(), revalidateGate = deferred()
  const events = []
  const run = harness(entry => {
    if (entry.path === '/auth/me') {
      meCalls += 1
      return meCalls === 1 ? json({ user: user({ ai_unlimited: true }) }) : revalidateGate.promise
    }
    if (entry.path === '/auth/redeem') { redeemSeen = true; return redeemGate.promise }
    return json({})
  }, () => events.push(run.controller.user
    ? `user:${run.controller.user.plan}:${run.controller.user.ai_unlimited}`
    : 'none'))
  await run.controller.bootAuth()
  await run.controller.startService()
  const pending = run.controller.authRedeem('PROMO-2026')
  while (!redeemSeen) await new Promise(resolve => setTimeout(resolve, 0))
  await run.controller.authState()
  redeemGate.resolve(json({ ok: true, user: user({ plan: 'pro', ai_unlimited: true }) }))
  while (meCalls < 2) await new Promise(resolve => setTimeout(resolve, 0))
  revalidateGate.resolve(json({ user: user({ plan: 'pro', ai_unlimited: false }) }))
  const result = await pending
  assert.equal(result.plan, 'pro')
  assert.equal(result.ai_unlimited, false)
  assert.equal(events.length, 0, 'no broadcast before authRedeem promise resolution')
  await Promise.resolve()
  assert.deepEqual(events, ['user:pro:false'])
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
})

test('failed redeem revalidation revocation broadcast is not suppressed', async () => {
  let meCalls = 0, redeemSeen = false
  const redeemGate = deferred(), revalidateGate = deferred()
  const events = []
  const run = harness(entry => {
    if (entry.path === '/auth/me') {
      meCalls += 1
      return meCalls === 1 ? json({ user: user({ ai_unlimited: true }) }) : revalidateGate.promise
    }
    if (entry.path === '/auth/redeem') { redeemSeen = true; return redeemGate.promise }
    return json({})
  }, () => events.push(run.controller.user
    ? `user:${run.controller.user.plan}:${run.controller.user.ai_unlimited}`
    : 'none'))
  await run.controller.bootAuth()
  await run.controller.startService()
  const pending = run.controller.authRedeem('BAD-CODE')
  while (!redeemSeen) await new Promise(resolve => setTimeout(resolve, 0))
  await run.controller.authState()
  redeemGate.resolve(json({ detail: '激活码无效' }, 400))
  while (meCalls < 2) await new Promise(resolve => setTimeout(resolve, 0))
  revalidateGate.resolve(json({ user: user({ ai_unlimited: false }) }))
  await assert.rejects(pending, /激活码无效/)
  assert.equal(events.length, 1, 'failed redeem must broadcast revocation once')
  assert.deepEqual(events, ['user:free:false'])
  assert.equal(run.starts.at(-1).env.LUMINA_AI_UNLIMITED, undefined)
})
