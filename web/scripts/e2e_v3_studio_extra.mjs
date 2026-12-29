// Parallel jobs, drafts and background-audio checks for the production Studio build.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'

const shots = join(root, '.orch/runs/run-lumina-v3-studio/screenshots')

async function until(pred, label) {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > 8000) throw new Error(label)
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
}

function sweep(errors, mark) {
  const kept = errors.slice(mark).filter((item) => !/502/.test(Array.isArray(item) ? item.join(' ') : String(item)))
  errors.length = mark
  errors.push(...kept)
}

export async function proveQueue({ page, errors }) {
  await page.setViewportSize({ width: 1440, height: 900 })
  const accepted = []
  const works = new Map()
  const handler = async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (req.method() === 'POST' && path === '/v3/studio/jobs') {
      const body = req.postDataJSON()
      if (body.mode === 'draft') return route.continue()
      const id = 'parallel-' + body.studio_kind
      const now = new Date().toISOString()
      const work = { id, studio_kind: body.studio_kind, title: '并行 ' + body.studio_kind, mode: 'model',
        source_count: body.source_refs.length, created_at: now, summary: '', source_refs: body.source_refs,
        schema_version: 1, status: 'running', rev: 1, updated_at: now, estimated_calls: 1, actual_calls: 0,
        error: null, content: null, config_json: body.options, outline_json: null }
      accepted.push(body.studio_kind)
      works.set(id, work)
      return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(work) })
    }
    const match = path.match(/^\/v3\/studio\/works\/(parallel-[^/]+)$/)
    if (req.method() === 'GET' && match && works.has(match[1])) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(works.get(match[1])) })
    }
    return route.continue()
  }
  const mark = errors.length
  await page.route(/\/v3\/studio\/(jobs|works\/parallel-)/, handler)
  const tile = (name) => page.locator('.studio-grid').getByRole('button', { name, exact: true })
  async function open(name) {
    await tile(name).click()
    const modal = page.locator('.sc-dialog')
    await modal.waitFor()
    const draft = modal.getByRole('button', { name: '稍后生成', exact: true })
    if (await draft.isDisabled()) {
      await modal.locator('.sc-select-pill').click()
      await modal.locator('.sc-source-row input').first().check()
      await modal.getByRole('button', { name: '关闭来源选择', exact: true }).click()
    }
    return modal
  }
  try {
    const draft = await open('报告')
    await draft.getByRole('button', { name: '稍后生成', exact: true }).click()
    await draft.waitFor({ state: 'hidden' })
    await page.locator('.studio-hist-list [data-status="draft"]').first().waitFor()
    for (const [name, kind] of [['报告', 'report'], ['思维导图', 'mindmap'], ['测验', 'quiz']]) {
      const modal = await open(name)
      await modal.getByRole('button', { name: '立即生成', exact: true }).click()
      await modal.waitFor({ state: 'hidden' })
      await page.locator('.studio-sheet').waitFor()
      await until(() => accepted.includes(kind), 'parallel accept ' + kind)
      await page.keyboard.press('Escape')
      await page.locator('.studio-sheet').waitFor({ state: 'hidden' })
    }
    assert.deepEqual(accepted, ['report', 'mindmap', 'quiz'])
    assert.equal(await page.locator('.studio-queue').count(), 0)
    assert.ok([...works.values()].every((work) => work.status === 'running'))
    console.log('PASS studio parallel jobs, draft creation and running status')
  } finally {
    await page.unroute(/\/v3\/studio\/(jobs|works\/parallel-)/, handler)
    sweep(errors, mark)
  }
}

export async function proveAudio({ page, note, audioTitle }) {
  await page.setViewportSize({ width: 1440, height: 900 })
  const play = page.getByRole('button', { name: '播放 ' + audioTitle, exact: true })
  await play.click()
  await page.locator('.mini-audio').waitFor()
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio')
    if (!audio) return false
    audio.playbackRate = 0.1
    return !audio.paused && audio.currentTime > 0.05
  })
  assert.equal(await page.evaluate(() => document.querySelectorAll('audio').length), 1)
  const started = await page.evaluate(() => document.querySelector('audio').currentTime)
  await page.getByRole('button', { name: '工作台 · 阅读与笔记', exact: true }).click()
  await page.locator('.library').waitFor()
  await page.locator('.library').getByRole('button', { name: note, exact: true }).click()
  await page.locator('.cm-content').waitFor()
  await page.locator('.mini-audio').waitFor()
  const later = await page.evaluate(() => {
    const audio = document.querySelector('audio')
    return { time: audio.currentTime, paused: audio.paused, ended: audio.ended }
  })
  assert.ok(later.time > started || later.ended || !later.paused, 'background ' + started + ' -> ' + later.time)
  const leak = await page.evaluate(() => {
    const width = document.documentElement.clientWidth
    return [...document.querySelectorAll('body *')].filter((el) => {
      if (el.closest('.audio-park,.cm-scroller,.note-scroll')) return false
      const rect = el.getBoundingClientRect()
      if (rect.width < 8 || rect.height < 8) return false
      return rect.right > width + 2 || rect.left < -2
    }).slice(0, 6).map((el) => String(el.className).slice(0, 80))
  })
  assert.deepEqual(leak, [], 'audio bar overflow ' + leak.join(','))
  await page.locator('.toast').waitFor({ state: 'hidden' })
  await page.screenshot({ path: join(shots, 'studio-bg-audio.jpg'), type: 'jpeg', quality: 95, animations: 'disabled' })
  const before = await page.evaluate(() => document.querySelector('audio').currentTime)
  await page.getByRole('button', { name: '打开文稿', exact: true }).click()
  await page.locator('.studio-sheet[data-kind="audio"]').waitFor()
  const sync = await page.evaluate(() => {
    const playing = [...document.querySelectorAll('audio')].filter((audio) => !audio.paused)
    const range = document.querySelector('.studio-sheet .studio-range')
    return { n: playing.length, time: playing[0] ? playing[0].currentTime : 0, range: range ? Number(range.value) : -1 }
  })
  assert.equal(sync.n, 1, 'single audio')
  assert.ok(Math.abs(sync.time - sync.range) < 1.5, JSON.stringify(sync))
  assert.ok(sync.time + 0.05 >= before)
  await page.keyboard.press('Escape')
  await page.locator('.studio-sheet').waitFor({ state: 'hidden' })
  await page.waitForFunction((t) => {
    const audio = document.querySelector('audio')
    return audio && !audio.paused && audio.currentTime > t
  }, before)
  await page.evaluate(() => {
    const orig = URL.revokeObjectURL.bind(URL)
    window.__revoked = []
    URL.revokeObjectURL = (url) => { window.__revoked.push(String(url)); return orig(url) }
  })
  await page.getByRole('button', { name: '停止并关闭', exact: true }).click()
  await page.locator('.mini-audio').waitFor({ state: 'hidden' })
  const stopped = await page.evaluate(() => ({
    paused: ![...document.querySelectorAll('audio')].some((audio) => !audio.paused),
    revoked: window.__revoked.length,
  }))
  assert.equal(stopped.paused, true)
  assert.ok(stopped.revoked >= 1, 'blob revoked')
  const toggle = page.getByRole('button', { name: 'Studio 创作台', exact: true })
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
  await page.locator('.studio-dock').waitFor()
  console.log('PASS background audio, mini bar, transcript sync')
}
