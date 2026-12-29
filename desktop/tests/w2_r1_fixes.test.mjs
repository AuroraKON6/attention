import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, defaults } from '../out/config.js'
import { DesktopController } from '../out/controller.js'
import { BackupApplyLock, applyStagedBackup } from '../out/backupRestore.js'
import { backupApplyLock } from '../out/main.js'
import { OfflineIdentityStore } from '../out/offlineIdentity.js'
import { isDisabledResponse, userFromResponse } from '../out/authClient.js'

const authOrigin = 'https://auth.example.test'
const relayOrigin = 'https://relay.example.test'
const token = 'old-token-1234567890'
const oldUser = { user_id: 'old-user', display_name: 'Old', role: 'user', plan: 'pro', ai_unlimited: true }
const prefs = (extra = {}) => apply(defaults, {
  authServerUrl: authOrigin, authToken: token, authTokenOrigin: authOrigin, ...extra,
})
const crypto = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(Buffer.from(value).toString('base64')),
  decryptString: value => Buffer.from(value.toString(), 'base64').toString(),
}
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej }); return { promise, resolve, reject } }

function harness({ initial = prefs(), identity, route }) {
  const saved = { prefs: structuredClone(initial) }, starts = [], requests = []
  const controller = new DesktopController({
    store: { load: async () => structuredClone(saved.prefs), save: async next => { saved.prefs = structuredClone(next) } },
    updater: { locking: false, state: { phase: 'idle', currentVersion: '1.2.2' },
      check: async () => ({ phase: 'idle', currentVersion: '1.2.2' }), reset: async () => {} },
    sidecar: { stop: async () => {}, start: async (preferences, authToken, user, offline) => {
      starts.push({ token: authToken, user, offline, prefs: structuredClone(preferences) })
    } },
    fetch: async (url, init) => {
      requests.push({ url: String(url), token: init?.headers?.Authorization ?? null })
      const result = await route(String(url), init)
      if (result instanceof Error) throw result
      return result
    },
    broadcast: () => {}, meta: { dataDir: '/tmp', platform: 'darwin', appVersion: '1.2.2', arch: 'arm64', packaged: false },
    offlineIdentity: identity,
  })
  return { controller, saved, starts, requests }
}

async function identityFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'attention-r1-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const identity = new OfflineIdentityStore(dir, crypto)
  let mode = 'ok'
  const online = harness({ identity, route: () => mode === 'ok' ? json({ user: oldUser }) : json({ disabled: true }) })
  await online.controller.bootAuth()
  return { identity, saved: online.saved }
}

for (const payload of ['top', 'user']) test(`HTTP 200 disabled (${payload}) revokes token, snapshot, epoch and offline entry`, async t => {
  const { identity, saved } = await identityFixture(t)
  assert.equal(isDisabledResponse(payload === 'top' ? { disabled: true } : { user: { disabled: true } }), true)
  assert.equal(userFromResponse(payload === 'top' ? { disabled: true, user: oldUser } : { user: { ...oldUser, disabled: true } }), null)
  let disabled = false
  const run = harness({ initial: saved.prefs, identity, route: () => disabled
    ? json(payload === 'top' ? { disabled: true, user: oldUser } : { user: { ...oldUser, disabled: true } })
    : json({ user: oldUser }) })
  await run.controller.bootAuth()
  const epoch = run.controller.authEpoch
  disabled = true
  const state = await run.controller.authState()
  assert.equal(state.loggedIn, false)
  assert.equal(state.canEnterOffline, false)
  assert.equal(state.offlineReason, null)
  assert.equal(run.controller.user, null)
  assert.equal(run.controller.preferences.authToken, '')
  assert.equal(run.saved.prefs.authToken, '')
  assert.ok(run.controller.authEpoch > epoch)
  assert.equal(await identity.load(authOrigin), null)
  assert.equal(run.controller.snapshotRevoked, true)
  assert.equal(run.starts.at(-1).token, undefined)
  await assert.rejects(() => run.controller.authEnterOffline(), /无法进入/)
})

test('offline -> online retry restarts sidecar in online mode with online credentials', async t => {
  const { identity, saved } = await identityFixture(t)
  let online = false
  const cold = harness({ initial: saved.prefs, identity, route: () => online ? json({ user: oldUser }) : Error('offline') })
  await cold.controller.bootAuth()
  assert.equal((await cold.controller.authState()).canEnterOffline, true)
  await cold.controller.authEnterOffline()
  assert.equal(cold.starts.at(-1).offline, true)
  const remote = prefs({ relayUrl: relayOrigin, relayToken: 'relay-secret' })
  cold.saved.prefs = { ...cold.saved.prefs, relayUrl: relayOrigin, relayToken: 'relay-secret' }
  cold.controller.prefs = remote
  online = true
  const recovered = await cold.controller.authRetryOnline()
  assert.equal(recovered.mode, 'online')
  assert.equal(recovered.loggedIn, true)
  assert.equal(cold.starts.at(-1).offline, false)
  assert.equal(cold.starts.at(-1).prefs.relayUrl, relayOrigin)
  assert.equal(cold.starts.at(-1).prefs.relayToken, 'relay-secret')
  assert.equal(cold.starts.length, 2)
})

test('apply lock defers quit and blocked IPC, and quit/health failure never finalizes', async () => {
  assert.equal(backupApplyLock.busy, false)
  assert.equal(backupApplyLock.begin(), true)
  assert.equal(backupApplyLock.blockQuit(), true)
  assert.equal(backupApplyLock.end(), true)
  assert.equal(backupApplyLock.blockQuit(), false)
  const lock = new BackupApplyLock()
  lock.begin(); assert.equal(lock.blockQuit(), true); assert.equal(lock.end(), true)
  const candidateId = 'restore_' + 'a'.repeat(48), digest = 'b'.repeat(64)
  const calls = []
  const options = (extra = {}) => ({
    candidateId, userId: 'user-a', dataDir: '/data', stop: async () => { calls.push('stop') },
    restart: async () => { calls.push('restart') },
    run: async args => { calls.push(args[0]); return '{"ok":true,"manifest_sha256":"' + digest + '"}' },
    ...extra,
  })
  calls.length = 0
  await assert.rejects(() => applyStagedBackup(options({
    restart: async () => { calls.push('restart'); throw Error('quitting') },
  })), /quitting/)
  assert.deepEqual(calls, ['stop', '--apply-staged-backup', 'restart', 'stop', '--rollback-staged-backup', 'restart'])
  calls.length = 0
  await assert.rejects(() => applyStagedBackup(options({ verify: async () => { calls.push('verify'); throw Error('health failed') } })), /health failed/)
  assert.deepEqual(calls, ['stop', '--apply-staged-backup', 'restart', 'verify', 'stop', '--rollback-staged-backup', 'restart'])
  assert.ok(!calls.includes('--finalize-staged-backup'))
})

test('three concurrent authState calls share one center request; 15s cache; manual retry forces', async t => {
  const { identity, saved } = await identityFixture(t)
  const gate = deferred()
  let meCalls = 0
  const run = harness({ initial: saved.prefs, identity, route: () => {
    meCalls += 1
    if (meCalls === 1) return json({ user: oldUser })
    if (meCalls === 2) return gate.promise
    return json({ user: oldUser })
  } })
  await run.controller.bootAuth()
  assert.equal(meCalls, 1)
  const states = [run.controller.authState(), run.controller.authState(), run.controller.authState()]
  while (meCalls < 2) await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(meCalls, 2, 'concurrent authState requests coalesce')
  gate.resolve(json({ user: oldUser }))
  assert.ok((await Promise.all(states)).every(state => state.loggedIn))
  assert.equal((await run.controller.authState()).loggedIn, true)
  assert.equal(meCalls, 2, '15 second cache reuses the verified result')
  const forced = run.controller.authRetryOnline()
  while (meCalls < 3) await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal((await forced).loggedIn, true)
  assert.equal(meCalls, 3)
})
