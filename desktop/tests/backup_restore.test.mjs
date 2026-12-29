import test from 'node:test'
import assert from 'node:assert/strict'
import { applyStagedBackup, manifestFromHelper } from '../out/backupRestore.js'

const candidateId = 'restore_' + 'a'.repeat(48)
const digest = 'b'.repeat(64)
const helper = JSON.stringify({ ok: true, manifest_sha256: digest })

function harness({ failRestart = 0, failFinalize = false, failApply = false } = {}) {
  const calls = []
  let restarts = 0
  return {
    calls,
    options: {
      candidateId, userId: 'user-a', dataDir: '/data',
      stop: async () => { calls.push('stop') },
      restart: async () => {
        restarts += 1
        calls.push('restart')
        if (restarts === failRestart) throw Error('injected health failure')
      },
      run: async args => {
        calls.push(args[0])
        if (args[0] === '--apply-staged-backup' && failApply) throw Error('injected apply failure')
        if (args[0] === '--finalize-staged-backup' && failFinalize) throw Error('injected audit failure')
        return args[0] === '--apply-staged-backup' ? helper : JSON.stringify({ ok: true })
      },
    },
  }
}

test('validated backup applies, health checks and finalizes exactly once', async () => {
  const run = harness()
  const result = await applyStagedBackup(run.options)
  assert.deepEqual(result, { ok: true, manifest_sha256: digest, restarted: true })
  assert.deepEqual(run.calls, ['stop', '--apply-staged-backup', 'restart', '--finalize-staged-backup'])
})

test('injected health failure stops candidate, rolls back and restarts original data', async () => {
  const run = harness({ failRestart: 1 })
  await assert.rejects(() => applyStagedBackup(run.options), /injected health failure/)
  assert.deepEqual(run.calls, ['stop', '--apply-staged-backup', 'restart', 'stop', '--rollback-staged-backup', 'restart'])
})

test('injected post-health audit failure also rolls back', async () => {
  const run = harness({ failFinalize: true })
  await assert.rejects(() => applyStagedBackup(run.options), /injected audit failure/)
  assert.deepEqual(run.calls, ['stop', '--apply-staged-backup', 'restart', '--finalize-staged-backup',
    'stop', '--rollback-staged-backup', 'restart'])
})

test('apply validation failure restarts old sidecar without touching rollback helper', async () => {
  const run = harness({ failApply: true })
  await assert.rejects(() => applyStagedBackup(run.options), /injected apply failure/)
  assert.deepEqual(run.calls, ['stop', '--apply-staged-backup', 'restart'])
})

test('helper output requires a real manifest digest', () => {
  assert.equal(manifestFromHelper(helper), digest)
  assert.throws(() => manifestFromHelper(JSON.stringify({ ok: true, manifest_sha256: 'bad' })), /响应无效/)
})
