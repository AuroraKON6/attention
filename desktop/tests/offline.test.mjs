import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, defaults } from '../out/config.js'
import { DesktopController } from '../out/controller.js'
import { failureReason, OfflineIdentityStore } from '../out/offlineIdentity.js'
import { aiEnvironment, offlineEnvironment } from '../out/sidecar.js'

const origin = 'https://auth.example.test'
const oldToken = 'old-token-1234567890'
const newToken = 'new-token-1234567890'
const oldUser = { user_id: 'old-user', display_name: 'Old', role: 'user', plan: 'pro', ai_unlimited: true }
const newUser = { user_id: 'new-user', display_name: 'New', role: 'user', plan: 'free' }
const prefs = () => apply(defaults, { authServerUrl: origin, authToken: oldToken, authTokenOrigin: origin,
  relayToken: 'relay-secret', customApiKey: 'custom-secret' })
const crypto = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(Buffer.from(value).toString('base64')),
  decryptString: value => Buffer.from(value.toString(), 'base64').toString(),
}
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })

function harness({ initial = prefs(), identity, route }) {
  const saved = { prefs: structuredClone(initial) }
  const starts = []
  const controller = new DesktopController({
    store: { load: async () => structuredClone(saved.prefs), save: async next => { saved.prefs = structuredClone(next) } },
    updater: { locking: false, state: { phase: 'idle', currentVersion: '1.2.2' },
      check: async () => ({ phase: 'idle', currentVersion: '1.2.2' }), reset: async () => {} },
    sidecar: {
      stop: async () => {},
      start: async (preferences, token, user, offline) => {
        starts.push({ token, user, offline, env: offline ? offlineEnvironment('local-control') : aiEnvironment(preferences, token, user) })
      },
    },
    fetch: async () => {
      const result = await route()
      if (result instanceof Error) throw result
      return result
    },
    broadcast: () => {}, meta: { dataDir: '/tmp', platform: 'darwin', appVersion: '1.2.2', arch: 'arm64', packaged: false },
    offlineIdentity: identity,
  })
  return { controller, saved, starts }
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'attention-offline-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const identity = new OfflineIdentityStore(directory, crypto)
  const online = harness({ identity, route: () => json({ user: oldUser }) })
  await online.controller.bootAuth()
  return { identity, saved: online.saved }
}

test('cold network boot permits only explicit offline entry and strips all upstream credentials', async t => {
  const { identity, saved } = await fixture(t)
  const cold = harness({ initial: saved.prefs, identity, route: () => Error('offline') })
  await cold.controller.bootAuth()
  const eligible = await cold.controller.authState()
  assert.equal(eligible.loggedIn, false)
  assert.equal(eligible.canEnterOffline, true)
  assert.equal(eligible.offlineReason, 'network')
  const entered = await cold.controller.authEnterOffline()
  assert.equal(entered.loggedIn, true)
  assert.equal(entered.mode, 'offline')
  assert.equal(entered.user.user_id, 'old-user')
  const started = cold.starts.at(-1)
  assert.equal(started.offline, true)
  assert.equal(started.token, undefined)
  assert.equal(started.user.ai_unlimited, false)
  assert.equal(started.env.LUMINA_AI_MODE, 'local')
  for (const key of ['ATTENTION_AUTH_CENTER_URL', 'ATTENTION_AUTH_CENTER_TOKEN', 'ATTENTION_AGENT_UPSTREAM_URL',
    'ATTENTION_AGENT_UPSTREAM_TOKEN', 'ATTENTION_RELAY_TOKEN', 'DASHSCOPE_API_KEY', 'OPENAI_API_KEY', 'BAILIAN_API_KEY']) {
    assert.equal(started.env[key], '')
  }
  assert.ok(!JSON.stringify(started.env).includes(oldToken))
  assert.ok(!JSON.stringify(started.env).includes('relay-secret'))
  assert.ok(!JSON.stringify(started.env).includes('custom-secret'))
})

test('manual and foreground retry restore online identity and replace the signed snapshot', async t => {
  const { identity, saved } = await fixture(t)
  let fail = true
  const cold = harness({ initial: saved.prefs, identity, route: () => fail ? Error('offline') : json({ user: oldUser }) })
  await cold.controller.bootAuth()
  await cold.controller.authEnterOffline()
  const before = (await identity.load(origin)).snapshot_id
  fail = false
  const recovered = await cold.controller.authRetryOnline()
  assert.equal(recovered.mode, 'online')
  assert.equal(recovered.canEnterOffline, false)
  assert.equal(cold.starts.at(-1).token, oldToken)
  assert.equal(cold.starts.at(-1).offline, false)
  assert.notEqual((await identity.load(origin)).snapshot_id, before)
  const automatic = await cold.controller.authState()
  assert.equal(automatic.mode, 'online')
})

for (const status of [401, 403]) test(`${status} revokes token and snapshot with no offline entry`, async t => {
  const { identity, saved } = await fixture(t)
  let revoked = false
  const run = harness({ initial: saved.prefs, identity,
    route: () => revoked ? json({ detail: 'revoked' }, status) : json({ user: oldUser }) })
  await run.controller.bootAuth()
  revoked = true
  const state = await run.controller.authState()
  assert.equal(state.loggedIn, false)
  assert.equal(state.canEnterOffline, false)
  assert.equal(run.saved.prefs.authToken, '')
  assert.equal(await identity.load(origin), null)
  await assert.rejects(() => run.controller.authEnterOffline(), /无法进入/)
})

test('offline account switch revokes old bearer and never restores the old snapshot', async t => {
  const { identity, saved } = await fixture(t)
  let login = false
  const cold = harness({ initial: saved.prefs, identity, route: () => {
    if (!login) return Error('offline')
    return json({ token: newToken, user: newUser })
  } })
  await cold.controller.bootAuth()
  await cold.controller.authEnterOffline()
  login = true
  const result = await cold.controller.authPasswordLogin({ identifier: 'new@example.test', password: 'password' })
  assert.equal(result.loggedIn, true, result.error)
  assert.equal(result.user.user_id, 'new-user')
  assert.equal(result.mode, 'online')
  assert.equal(cold.saved.prefs.authToken, newToken)
  assert.equal((await identity.load(origin)).user_id, 'new-user')
  assert.notEqual(cold.starts.at(-1).token, oldToken)
  assert.equal(cold.starts.at(-1).token, newToken)
})

test('timeout and 5xx are eligible but other 4xx and tampered snapshots fail closed', async t => {
  assert.equal(failureReason(0, 'timeout'), 'timeout')
  assert.equal(failureReason(503), 'server_5xx')
  assert.equal(failureReason(429), null)
  const { identity, saved } = await fixture(t)
  const busy = harness({ initial: saved.prefs, identity, route: () => json({ detail: 'busy' }, 503) })
  await busy.controller.bootAuth()
  assert.equal((await busy.controller.authState()).canEnterOffline, true)
  const rejected = harness({ initial: saved.prefs, identity, route: () => json({ detail: 'bad' }, 400) })
  await rejected.controller.bootAuth()
  assert.equal((await rejected.controller.authState()).canEnterOffline, false)
  const envelope = JSON.parse(await readFile(identity.path, 'utf8'))
  envelope.hmac = envelope.hmac.slice(0, -2) + 'xx'
  await writeFile(identity.path, JSON.stringify(envelope))
  assert.equal(await identity.load(origin), null)
  assert.equal(await identity.load('https://other.example.test'), null)
})
