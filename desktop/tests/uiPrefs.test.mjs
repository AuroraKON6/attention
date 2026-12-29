import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_UI_PREFS_BYTES, UiPrefsStore, loadUiPrefs, saveUiPrefs } from '../out/uiPrefs.js'

test('uiPrefs round-trips per-user data across restarts with 0600 atomic writes and rejects bad input', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'attention-uiprefs-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const first = new UiPrefsStore(dir)
  const alice = {
    version: 1,
    skin: { skinId: 'gravity-dots', overlay: 0.5, customImage: 'data:image/png;base64,AAAA' },
    settings: { plugins: { obsidian: false, orb3d: true }, skinScopes: { index: true, learn: true } },
    onboarding: { visited: ['graph', 'today'] },
  }
  assert.deepEqual(await first.save('alice', alice), undefined)
  await first.save('bob', { version: 1, settings: { defaultSpace: 'review' } })
  assert.deepEqual(await first.load('alice'), alice)
  assert.deepEqual(await first.load('bob'), { version: 1, settings: { defaultSpace: 'review' } })
  assert.equal(await first.load('carol'), null)

  const restarted = new UiPrefsStore(dir)
  assert.deepEqual(await restarted.load('alice'), alice)
  assert.deepEqual(await loadUiPrefs(dir, 'bob'), { version: 1, settings: { defaultSpace: 'review' } })
  const file = join(dir, 'ui-prefs.json')
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.deepEqual(await readdir(dir), ['ui-prefs.json'])

  for (const bad of ['', '../escape', 'bad id', 'a/b', 'x'.repeat(129), null, 42]) {
    await assert.rejects(() => restarted.load(bad), /用户标识无效/)
    await assert.rejects(() => restarted.save(bad, { ok: true }), /用户标识无效/)
  }
  await assert.rejects(() => saveUiPrefs(dir, 'alice', { blob: 'x'.repeat(MAX_UI_PREFS_BYTES + 1) }), /3 MB/)
  await assert.rejects(() => saveUiPrefs(dir, 'alice', undefined), /界面偏好数据无效/)
  assert.deepEqual(await loadUiPrefs(dir, 'alice'), alice)
})
