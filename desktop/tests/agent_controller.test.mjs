import test from 'node:test'
import assert from 'node:assert/strict'
import { AgentController } from '../out/agentController.js'
import { registerAgentIpc } from '../out/agentIpc.js'
import { agentEnvironment, agentSessionEnvironment, Sidecar } from '../out/sidecar.js'

const user = { user_id: 'test_learner_1', display_name: 'Learner', role: 'user', plan: 'free' }
const grantId = 'grant_' + 'a'.repeat(24)

function harness(overrides = {}) {
  const requests = []
  const recoveries = []
  const state = {
    user: overrides.user === undefined ? user : overrides.user,
    blocked: overrides.blocked ?? false,
    pick: overrides.pick ?? (async () => '/Users/private/我的资料'),
    origin: overrides.origin ?? 'http://127.0.0.1:4321',
    response: overrides.response ?? { status: 200, body: { grant_id: grantId, label: '我的资料' } },
    fetchImpl: overrides.fetchImpl,
  }
  const sidecar = {
    get origin() { return state.origin },
    controlToken: (uid) => (uid ? `Bearer control-${uid}` : undefined),
  }
  const controller = new AgentController({
    pickDirectory: () => state.pick(),
    sidecar: () => sidecar,
    activeUser: () => state.user,
    blocked: () => state.blocked,
    onRevokeFailure: (uid, error) => { recoveries.push({ uid, message: error.message }) },
    fetch: async (url, init = {}) => {
      requests.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : undefined })
      if (state.fetchImpl) return await state.fetchImpl(url, init, state)
      const response = typeof state.response === 'function' ? await state.response(url, init) : state.response
      return new Response(JSON.stringify(response.body ?? {}), {
        status: response.status ?? 200, headers: { 'content-type': 'application/json' },
      })
    },
  })
  return { controller, state, requests, recoveries }
}

test('agent: pickDirectory returns only grantId and label, never the raw path', async () => {
  const { controller, requests } = harness()
  const result = await controller.pickDirectory()
  assert.deepEqual(result, { grantId, label: '我的资料' })
  assert.equal(JSON.stringify(result).includes('/Users/private'), false)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'http://127.0.0.1:4321/v3/agent/grants')
  assert.equal(requests[0].init.headers.Authorization, 'Bearer control-test_learner_1')
  assert.deepEqual(requests[0].body, { path: '/Users/private/我的资料' })
  assert.deepEqual(controller.grantsSnapshot(), [{ grantId, label: '我的资料' }])
})

test('agent: directory selection requires login, unlocked app and ready sidecar', async () => {
  let picked = 0
  const locked = harness({ blocked: true, pick: async () => { picked += 1; return '/tmp/x' } })
  await assert.rejects(() => locked.controller.pickDirectory(), /强制更新/)
  assert.equal(picked, 0)
  const loggedOut = harness({ user: null })
  await assert.rejects(() => loggedOut.controller.pickDirectory(), /登录/)
  const notReady = harness({ origin: 'http://127.0.0.1:0' })
  await assert.rejects(() => notReady.controller.pickDirectory(), /本地服务/)
  const cancelled = harness({ pick: async () => null })
  assert.equal(await cancelled.controller.pickDirectory(), null)
  const badPath = harness({ pick: async () => '/tmp/a\nb' })
  await assert.rejects(() => badPath.controller.pickDirectory(), /目录无效/)
})

test('agent: forged or malformed grant responses are rejected without leaking paths', async () => {
  for (const response of [
    { status: 401, body: { detail: 'unauthorized' } },
    { status: 422, body: { detail: 'invalid_root' } },
    { status: 200, body: { grant_id: 'grant_forged', label: 'x' } },
    { status: 200, body: { grant_id: grantId, label: '/Users/private' } },
    { status: 200, body: { grant_id: grantId, label: 'ok', path: '/Users/private' } },
  ]) {
    const { controller } = harness({ response })
    await assert.rejects(() => controller.pickDirectory())
    assert.deepEqual(controller.grantsSnapshot(), [])
  }
})

test('agent: revokeAll cancels grants with control token and clears local state', async () => {
  const { controller, requests } = harness()
  await controller.pickDirectory()
  requests.length = 0
  await controller.revokeAll()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'http://127.0.0.1:4321/v3/agent/grants/revoke')
  assert.equal(requests[0].init.headers.Authorization, 'Bearer control-test_learner_1')
  assert.deepEqual(controller.grantsSnapshot(), [])
  await controller.revokeAll()
  assert.equal(requests.length, 2)
  const loggedOut = harness({ user: null })
  await loggedOut.controller.revokeAll()
  assert.equal(loggedOut.requests.length, 0)
})

test('agent: revokeAll rejects network failures and invalidates the old session', async () => {
  const { controller, recoveries } = harness({ fetchImpl: async (url) => {
    if (String(url).endsWith('/revoke')) throw new Error('offline')
    return new Response(JSON.stringify({ grant_id: grantId, label: '资料' }), { status: 200 })
  } })
  await controller.pickDirectory()
  await assert.rejects(() => controller.revokeAll(user.user_id), /撤权请求失败/)
  assert.deepEqual(controller.grantsSnapshot(), [])
  assert.equal(recoveries.length, 1)
  assert.equal(recoveries[0].uid, user.user_id)
})

test('agent: revokeAll rejects HTTP 500 and invalidates the old session', async () => {
  const { controller, recoveries } = harness({ response: { status: 500, body: { detail: 'boom' } } })
  await assert.rejects(() => controller.revokeAll(user.user_id), /HTTP 500/)
  assert.deepEqual(controller.grantsSnapshot(), [])
  assert.equal(recoveries.length, 1)
})

test('agent: auth changes revoke active grants and stale picks are discarded', async () => {
  const { controller, requests } = harness()
  await controller.syncAuth(user)
  await controller.pickDirectory()
  assert.equal(controller.grantsSnapshot().length, 1)
  await controller.syncAuth({ ...user, user_id: 'test_learner_2' })
  assert.deepEqual(controller.grantsSnapshot(), [])
  assert.ok(requests.some((item) => item.url.endsWith('/v3/agent/grants/revoke')))

  const other = { user_id: 'test_learner_2', display_name: 'Other', role: 'user', plan: 'pro' }
  let release
  const deferred = new Promise((resolve) => { release = resolve })
  const race = harness()
  race.state.fetchImpl = async (url) => {
    if (String(url).endsWith('/v3/agent/grants')) {
      await deferred
      return new Response(JSON.stringify({ grant_id: grantId, label: '资料' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  await race.controller.syncAuth(user)
  const pending = race.controller.pickDirectory()
  await race.controller.syncAuth(other)
  release()
  await assert.rejects(() => pending, /登录状态已变更/)
  assert.deepEqual(race.controller.grantsSnapshot(), [])
})

test('agent: environment only exposes verified centre credentials and agent paths', () => {
  const env = agentEnvironment({
    origin: 'https://center.example/', authToken: 'center-jwt', controlSecret: 'local-secret',
    binPath: '/app/agent/attention-agent', rgPath: '/app/agent/rg', relayToken: 'static-relay-token',
  })
  assert.equal(env.ATTENTION_AGENT_UPSTREAM_URL, 'https://center.example')
  assert.equal(env.ATTENTION_AGENT_UPSTREAM_TOKEN, 'center-jwt')
  assert.equal(env.ATTENTION_AGENT_CONTROL_SECRET, 'local-secret')
  assert.equal(env.ATTENTION_AGENT_BIN, '/app/agent/attention-agent')
  assert.equal(env.ATTENTION_AGENT_RG, '/app/agent/rg')
  assert.equal(JSON.stringify(env).includes('static-relay-token'), false)
  assert.equal('ATTENTION_RELAY_TOKEN' in env, false)
  const noAuth = agentEnvironment({
    origin: 'https://center.example', authToken: undefined, controlSecret: 'local-secret',
    binPath: '/bin/a', relayToken: 'static-relay-token',
  })
  assert.equal('ATTENTION_AGENT_UPSTREAM_URL' in noAuth, false)
  assert.equal('ATTENTION_AGENT_UPSTREAM_TOKEN' in noAuth, false)
  assert.equal(JSON.stringify(noAuth).includes('static-relay-token'), false)
})

test('agent: BYOK custom mode never receives relay credentials', () => {
  const center = 'https://auth.center.example'
  const env = agentSessionEnvironment({
    aiMode: 'custom', relayUrl: center, authServerUrl: center, authToken: 'center-jwt', authTokenOrigin: center,
  }, 'center-jwt', { controlSecret: 'local-secret' })
  assert.equal(env.LUMINA_AI_MODE, 'custom')
  assert.equal(env.ATTENTION_AGENT_UPSTREAM_URL, '')
  assert.equal(env.ATTENTION_AGENT_UPSTREAM_TOKEN, '')
  assert.equal(env.ATTENTION_AUTH_CENTER_URL, center)
  assert.equal(env.ATTENTION_AUTH_CENTER_TOKEN, 'center-jwt')
  assert.equal('ATTENTION_RELAY_TOKEN' in env, false)
  const relay = agentSessionEnvironment({
    aiMode: 'relay', relayUrl: center, authServerUrl: center, authToken: 'center-jwt', authTokenOrigin: center,
  }, 'center-jwt', { controlSecret: 'local-secret' })
  assert.equal(relay.LUMINA_AI_MODE, 'relay')
  assert.equal(relay.ATTENTION_AGENT_UPSTREAM_TOKEN, 'center-jwt')
})

test('agent: control token is scope-isolated from the renderer bearer', () => {
  const sidecar = new Sidecar('/bin/true', '/tmp', '/tmp', () => {}, {
    agent: { bin: '/app/attention-agent', rg: '/app/rg' },
  })
  const decode = (header) => JSON.parse(Buffer.from(header.split(' ')[1].split('.')[1], 'base64url').toString())
  const control = sidecar.controlToken('test_learner_1')
  assert.ok(control.startsWith('Bearer '))
  const claims = decode(control)
  assert.equal(claims.sub, 'test_learner_1')
  assert.equal(claims.scope, 'agent_control')
  assert.ok(claims.exp > Math.floor(Date.now() / 1000))
  const bearer = sidecar.bearer('test_learner_1')
  assert.equal(decode(bearer).scope, undefined)
  assert.equal(sidecar.controlToken('../evil'), undefined)
  assert.equal(sidecar.controlToken(''), undefined)
  assert.equal(sidecar.controlToken(undefined), undefined)
})

test('agent: IPC registers only the directory picker and revoke handlers', async () => {
  const registered = new Map()
  const handle = (name, fn) => registered.set(name, fn)
  let revoked = 0
  let picked = 0
  const fake = {
    pickDirectory: async () => { picked += 1; return { grantId, label: '资料' } },
    revokeAll: async () => { revoked += 1 },
  }
  registerAgentIpc(handle, fake)
  assert.deepEqual([...registered.keys()].sort(), ['agentPickDirectory', 'agentRevoke'])
  assert.deepEqual(await registered.get('agentPickDirectory')(), { grantId, label: '资料' })
  await registered.get('agentRevoke')()
  assert.equal(picked, 1)
  assert.equal(revoked, 1)
})

test('agent: session env only passes the centre token when its origin matches the agent target', () => {
  const center = 'https://auth.center.example'
  const thirdParty = 'https://relay.thirdparty.example'
  const mismatched = agentSessionEnvironment({
    relayUrl: thirdParty, authServerUrl: center, authToken: 'center-jwt', authTokenOrigin: center,
    relayToken: 'static-relay-token',
  }, 'center-jwt', { controlSecret: 'local-secret' })
  assert.equal(mismatched.ATTENTION_AGENT_UPSTREAM_URL, '')
  assert.equal(mismatched.ATTENTION_AGENT_UPSTREAM_TOKEN, '')
  assert.equal(mismatched.ATTENTION_AUTH_CENTER_URL, center)
  assert.equal(mismatched.ATTENTION_AUTH_CENTER_TOKEN, 'center-jwt')
  assert.equal('ATTENTION_RELAY_TOKEN' in mismatched, false)
  assert.equal(JSON.stringify(mismatched).includes('static-relay-token'), false)
  const mismatchedMissingOrigin = agentSessionEnvironment({
    relayUrl: thirdParty, authServerUrl: center, authToken: 'center-jwt',
    relayToken: 'static-relay-token',
  }, 'center-jwt', { controlSecret: 'local-secret' })
  assert.equal(mismatchedMissingOrigin.ATTENTION_AGENT_UPSTREAM_TOKEN, '')
  const matched = agentSessionEnvironment({
    relayUrl: center, authServerUrl: center, authToken: 'center-jwt', authTokenOrigin: center,
    relayToken: 'static-relay-token',
  }, 'center-jwt', { controlSecret: 'local-secret', binPath: '/app/agent', rgPath: '/app/rg' })
  assert.equal(matched.ATTENTION_AGENT_UPSTREAM_URL, center)
  assert.equal(matched.ATTENTION_AGENT_UPSTREAM_TOKEN, 'center-jwt')
  assert.equal(matched.ATTENTION_AGENT_CONTROL_SECRET, 'local-secret')
  assert.equal(JSON.stringify(matched).includes('static-relay-token'), false)
  const noSession = agentSessionEnvironment({
    relayUrl: center, authServerUrl: center, authToken: '', authTokenOrigin: center,
    relayToken: 'static-relay-token',
  }, undefined, { controlSecret: 'local-secret' })
  assert.equal(noSession.ATTENTION_AGENT_UPSTREAM_TOKEN, '')
  assert.equal(JSON.stringify(noSession).includes('static-relay-token'), false)
})

test('agent: logout revokes the prior user grant even after activeUser is cleared', async () => {
  const { controller, state, requests } = harness()
  await controller.syncAuth(user)
  await controller.pickDirectory()
  assert.equal(controller.grantsSnapshot().length, 1)
  state.user = null
  await controller.syncAuth(null)
  const revokes = requests.filter((item) => item.url.endsWith('/v3/agent/grants/revoke'))
  assert.equal(revokes.length, 1)
  assert.equal(revokes[0].init.headers.Authorization, 'Bearer control-test_learner_1')
  assert.deepEqual(controller.grantsSnapshot(), [])
})

test('agent: A to B switch revokes only A grants and keeps B usable', async () => {
  const other = { user_id: 'test_learner_2', display_name: 'Other', role: 'user', plan: 'pro' }
  const { controller, state, requests } = harness()
  await controller.syncAuth(user)
  await controller.pickDirectory()
  requests.length = 0
  state.user = other
  await controller.syncAuth(other)
  const revokes = requests.filter((item) => item.url.endsWith('/v3/agent/grants/revoke'))
  assert.equal(revokes.length, 1)
  assert.equal(revokes[0].init.headers.Authorization, 'Bearer control-test_learner_1')
  assert.equal(requests.some((item) => item.url.endsWith('/v3/agent/grants/revoke') &&
    item.init.headers.Authorization === 'Bearer control-test_learner_2'), false)
  assert.deepEqual(controller.grantsSnapshot(), [])
  const bGrant = await controller.pickDirectory()
  assert.deepEqual(bGrant, { grantId, label: '我的资料' })
  const created = requests.filter((item) => item.url.endsWith('/v3/agent/grants'))
  assert.equal(created.at(-1).init.headers.Authorization, 'Bearer control-test_learner_2')
  assert.deepEqual(controller.grantsSnapshot(), [{ grantId, label: '我的资料' }])
})
