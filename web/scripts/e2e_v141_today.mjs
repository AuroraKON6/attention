// Attention v1.4.1 Today page: hero closure, quick actions, daily reflection
// (5 states, CAS 409, grading lock), read-only calendar stats and heatmap isolation.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const STATES = ['great', 'steady', 'calm', 'tired', 'stressed']
const LABELS = { great: '很棒', steady: '平稳', calm: '平静', tired: '疲惫', stressed: '压力' }

function prevDay(iso, delta) {
  const date = new Date(iso + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() + delta)
  return date.toISOString().slice(0, 10)
}

async function waitUntil(fn, label, timeout = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (fn()) return
    await wait(40)
  }
  throw new Error('timeout waiting for ' + label)
}

const REAL_SERVER = process.argv.includes('--real-server')

if (!REAL_SERVER) await withServer(async ({ browser, base, token, api }) => {
  const notes = []
  for (const title of ['极限定义整理', '网络分层笔记', '复盘方法清单']) {
    notes.push(await api('/v3/documents', { kind: 'note', title, markdown: '# ' + title + '\n\n今天的学习记录。' }, 'POST', 'unified'))
  }
  const realDay = await api('/v3/study/today', {}, 'POST', 'unified')
  const today = realDay.local_day
  const yesterday = prevDay(today, -1)
  const STAMP = new Date().toISOString()
  const state = {
    day: { ...realDay, reflection: null },
    history: [{ local_day: yesterday, state: 'steady', text: '昨天把复习节奏稳住了', updated_at: STAMP }],
    stats: { current_streak: 3, longest_streak: 9, total_days: 42 },
    mode: 'normal',
    posts: [],
    todayCalls: 0,
    reflectionGets: [],
  }
  const historyAll = () => [...state.history.filter((d) => d.local_day !== today), ...(state.day.reflection
    ? [{ local_day: today, ...state.day.reflection }] : [])].sort((a, b) => a.local_day.localeCompare(b.local_day))

  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN' })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const errors = []
  const consoleErrors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  await page.addInitScript(({ token }) => {
    localStorage.setItem('lumina_bearer_token', token)
    localStorage.setItem('lumina.theme', 'light')
  }, { token })

  await page.route('**/v3/study/today', async (route) => {
    state.todayCalls += 1
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(state.day) })
  })
  await page.route(/\/v3\/study\/reflection(\?.*)?$/, async (route) => {
    const request = route.request()
    if (request.method() === 'GET') {
      const url = new URL(request.url())
      const from = url.searchParams.get('from') ?? ''
      const to = url.searchParams.get('to') ?? ''
      state.reflectionGets.push({ from, to, tz: url.searchParams.get('tz') })
      const days = historyAll().filter((day) => day.local_day >= from && day.local_day <= to)
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ tz: state.day.tz, today, days, stats: state.stats }),
      })
      return
    }
    if (request.method() === 'POST') {
      const body = request.postDataJSON()
      state.posts.push(body)
      if (state.mode === 'conflict' || body.base_rev !== state.day.rev) {
        await route.fulfill({ status: 409, contentType: 'application/json',
          body: JSON.stringify({ detail: 'revision_conflict', rev: state.day.rev }) })
        return
      }
      const reflection = { state: body.state, text: String(body.text).trim(), updated_at: new Date().toISOString() }
      state.day = { ...state.day, rev: state.day.rev + 1, reflection }
      state.history = [...state.history.filter((d) => d.local_day !== today), { local_day: today, ...reflection }]
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(state.day) })
      return
    }
    await route.continue()
  })

  await page.goto(base + '/#/today', { waitUntil: 'networkidle' })
  await page.locator('[data-today-hero]').waitFor()
  await page.locator('[data-reflection-card]').waitFor()
  await page.locator('[data-reflection-calendar]').waitFor()
  await page.locator('.activity-heatmap[data-ready="true"]').waitFor()
  const heatBefore = await page.locator(`.hm-cell[data-date="${today}"]`).evaluate((el) => ({
    level: el.dataset.level, count: el.dataset.count, bg: getComputedStyle(el).backgroundColor,
  }))
  const activityBefore = await (await fetch(base + '/v3/study/activity', {
    headers: { Authorization: 'Bearer ' + token },
  })).json()
  const activityToday = activityBefore.days.find((day) => day.date === today)
  assert.equal(heatBefore.level, String(activityToday?.level ?? 0), 'heatmap level only from /v3/study/activity')
  assert.equal(heatBefore.count, String(activityToday?.count ?? 0), 'heatmap count only from /v3/study/activity')

  // ---------- 1. Hero priority, quick actions, no pre-filled reflection ----------
  assert.equal(await page.locator('[data-today-hero]').getAttribute('data-primary-action'), 'notes')
  const quickTitles = await page.locator('[data-quick-note]').allInnerTexts()
  assert.equal(quickTitles.length, 3)
  assert.deepEqual(new Set(quickTitles.map((s) => s.trim())), new Set(notes.map((n) => n.title)))
  assert.equal(await page.locator('[data-quick-action="review"]').count(), 1)
  assert.equal(await page.locator('[data-quick-action="reflection"]').count(), 1)
  const input = page.locator('[data-reflection-text]')
  assert.equal(await input.inputValue(), '')
  assert.equal(await input.getAttribute('maxlength'), '280')
  assert.equal((await page.locator('[data-reflection-count]').innerText()).trim(), '0/280')
  assert.equal(await page.locator('[data-reflection-save]').isDisabled(), true)
  for (const id of STATES) {
    assert.equal(await page.locator(`[data-reflection-state="${id}"]`).count(), 1)
    assert.equal((await page.locator(`[data-reflection-state="${id}"]`).innerText()).trim(), LABELS[id])
  }
  await page.locator('[data-quick-action="reflection"]').click()
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-reflection-text'))
  console.log('PASS hero notes priority, 3 quick notes, quick actions focus reflection, empty reflection input')

  // ---------- 2. Counter, validation, trim and all five states persist with rev sync ----------
  await input.fill('a'.repeat(280))
  assert.equal((await page.locator('[data-reflection-count]').innerText()).trim(), '280/280')
  await input.fill('   ')
  assert.equal(await page.locator('[data-reflection-save]').isDisabled(), true)
  await input.fill('')
  let expectedRev = state.day.rev
  for (const [index, id] of STATES.entries()) {
    const draft = index === 0 ? '  今天把极限的定义真正理顺了  ' : `今天第 ${index + 1} 档状态记录`
    const clean = draft.trim()
    await input.fill(draft)
    await page.locator(`[data-reflection-state="${id}"]`).click()
    assert.equal(await page.locator(`[data-reflection-state="${id}"]`).getAttribute('aria-pressed'), 'true')
    const response = page.waitForResponse((res) => res.url().endsWith('/v3/study/reflection') && res.request().method() === 'POST')
    await page.locator('[data-reflection-save]').click()
    assert.equal((await response).status(), 200)
    await page.locator('[data-reflection-notice]').waitFor()
    const posted = state.posts.at(-1)
    assert.deepEqual(Object.keys(posted).sort(), ['base_rev', 'local_day', 'state', 'text'])
    assert.equal(posted.local_day, today)
    assert.equal(posted.base_rev, expectedRev)
    assert.equal(posted.state, id)
    assert.equal(posted.text, clean)
    expectedRev += 1
    assert.equal(state.day.rev, expectedRev)
    assert.equal(await input.inputValue(), clean)
    assert.equal((await page.locator('[data-reflection-count]').innerText()).trim(), `${Array.from(clean).length}/280`)
    assert.equal(await page.locator(`[data-reflection-state="${id}"]`).getAttribute('aria-pressed'), 'true')
  }
  console.log('PASS 5 states saved with trimmed text, 280 counter and accept() rev sync')

  // ---------- 3. CAS 409 keeps draft and syncs the latest day ----------
  state.mode = 'conflict'
  state.day = { ...state.day, rev: state.day.rev + 4 }
  const draft = '冲突时保留的草稿'
  await input.fill(draft)
  await page.locator('[data-reflection-state="great"]').click()
  const callsBefore = state.todayCalls
  const conflictResponse = page.waitForResponse((res) => res.url().endsWith('/v3/study/reflection') && res.request().method() === 'POST')
  await page.locator('[data-reflection-save]').click()
  assert.equal((await conflictResponse).status(), 409)
  await page.locator('[data-reflection-error]').waitFor()
  await waitUntil(() => state.todayCalls > callsBefore, 'study.today after 409')
  assert.match(await page.locator('[data-reflection-error]').innerText(), /草稿/)
  assert.equal(await input.inputValue(), draft)
  assert.equal(await page.locator('[data-reflection-state="great"]').getAttribute('aria-pressed'), 'true')
  assert.equal(await page.locator('[data-reflection-save]').isDisabled(), false)
  state.mode = 'normal'
  const retryResponse = page.waitForResponse((res) => res.url().endsWith('/v3/study/reflection') && res.request().method() === 'POST')
  await page.locator('[data-reflection-save]').click()
  assert.equal((await retryResponse).status(), 200)
  await page.locator('[data-reflection-error]').waitFor({ state: 'detached' })
  assert.equal(state.posts.at(-1).base_rev, state.day.rev - 1)
  assert.equal(state.posts.at(-1).text, draft)
  console.log('PASS 409 revision conflict re-fetches day, preserves draft and retries at the latest rev')

  // ---------- 4. grading disables inputs and restores after refresh ----------
  state.day = { ...state.day, rev: state.day.rev + 1, quiz_state: 'grading' }
  await page.locator('button[aria-label="刷新今日计划"]').click()
  await page.locator('[data-reflection-locked]').waitFor()
  for (const id of STATES) assert.equal(await page.locator(`[data-reflection-state="${id}"]`).isDisabled(), true)
  assert.equal(await input.isDisabled(), true)
  assert.equal(await page.locator('[data-reflection-save]').isDisabled(), true)
  assert.match(await page.locator('[data-reflection-locked]').innerText(), /评分/)
  state.day = { ...state.day, rev: state.day.rev + 1, quiz_state: 'none' }
  await page.locator('button[aria-label="刷新今日计划"]').click()
  await page.locator('[data-reflection-locked]').waitFor({ state: 'detached' })
  assert.equal(await input.isDisabled(), false)
  assert.equal(await page.locator('[data-reflection-save]').isDisabled(), false)
  assert.equal(await input.inputValue(), draft)
  console.log('PASS grading state disables state/text/save with hint; refresh unlocks and keeps draft')

  // ---------- 5. Heatmap colors/counts stay unchanged but tooltip shows the reflection ----------
  const todayCell = page.locator(`.hm-cell[data-date="${today}"]`)
  await todayCell.waitFor()
  const legendColor = await page.locator('.hm-legend-cell[data-level="4"]').evaluate((el) => getComputedStyle(el).backgroundColor)
  await todayCell.hover()
  const tooltip = page.locator('[data-testid="heatmap-tooltip"][data-ready="true"]')
  await tooltip.waitFor()
  const reflRow = tooltip.locator('[data-heatmap-reflection]')
  await reflRow.waitFor()
  const reflText = await reflRow.innerText()
  assert.match(reflText, /很棒/)
  assert.ok(reflText.includes(draft))
  const afterColor = await todayCell.evaluate((el) => ({
    level: el.dataset.level, count: el.dataset.count, bg: getComputedStyle(el).backgroundColor,
  }))
  assert.deepEqual(afterColor, heatBefore, 'reflection must not change heatmap level/count/color')
  const activityAfter = await (await fetch(base + '/v3/study/activity', {
    headers: { Authorization: 'Bearer ' + token },
  })).json()
  const activityAfterToday = activityAfter.days.find((day) => day.date === today)
  assert.equal(activityAfterToday?.count ?? 0, activityToday?.count ?? 0)
  assert.equal(activityAfterToday?.level ?? 0, activityToday?.level ?? 0)
  assert.equal(await page.locator('.hm-legend-cell[data-level="4"]').evaluate((el) => getComputedStyle(el).backgroundColor), legendColor)
  await page.mouse.move(4, 4)
  console.log('PASS heatmap level/count/color stay tied to /v3/study/activity while tooltip appends reflection')

  // ---------- 6. Calendar stats + read-only history detail ----------
  assert.equal((await page.locator('[data-reflection-streak]').innerText()).trim(), '3')
  assert.equal((await page.locator('[data-reflection-longest]').innerText()).trim(), '9')
  assert.equal((await page.locator('[data-reflection-total]').innerText()).trim(), '42')
  assert.equal(await page.locator('.rcal-week').count(), 7)
  await waitUntil(() => state.reflectionGets.some((item) => item.from === `${today.slice(0, 4)}-01-01` &&
    item.to === `${today.slice(0, 4)}-12-31` && item.tz === state.day.tz), 'reflection GET range/tz')
  assert.ok(state.reflectionGets.length > 0, 'reflection GET carries year range and tz')
  const cell = page.locator(`.rcal-cell[data-date="${today}"]`)
  await page.waitForFunction((date) => document.querySelector(`.rcal-cell[data-date="${date}"]`)?.dataset.state === 'great', today)
  assert.equal(await cell.getAttribute('data-state'), 'great')
  await cell.click()
  const detail = page.locator(`[data-reflection-detail="${today}"]`)
  await detail.waitFor()
  const detailText = await detail.innerText()
  assert.match(detailText, /很棒/)
  assert.ok(detailText.includes(draft))
  const tomorrow = prevDay(today, 1)
  if (tomorrow.slice(0, 7) === today.slice(0, 7)) {
    assert.equal(await page.locator(`.rcal-cell[data-date="${tomorrow}"]`).isDisabled(), true)
  }
  console.log('PASS reflection calendar shows stats 3/9/42, history state detail and disables future days')

  // ---------- 7. Quick action navigation ----------
  await page.locator('[data-quick-action="review"]').click()
  await page.waitForFunction(() => location.hash.startsWith('#/review'))
  await page.locator('.review-page').waitFor()
  await page.evaluate(() => { location.hash = '/today' })
  await page.locator('[data-quick-note]').first().waitFor()
  await page.locator('[data-quick-note]').first().click()
  await page.waitForFunction(() => location.hash.startsWith('#/learn?doc='))
  console.log('PASS quick actions navigate to review and recent note')

  assert.deepEqual(errors, [], 'pageerror: ' + errors.join(' | '))
  const unexpectedConsole = consoleErrors.filter((text) => !/status of 409|409 \(Conflict\)/.test(text))
  assert.deepEqual(unexpectedConsole, [], 'console error: ' + unexpectedConsole.join(' | '))
  await context.close()
  console.log('PASS V141_TODAY_E2E_OK with 0 pageerror and 0 unexpected console errors')
}, undefined, { localOnly: true })

if (REAL_SERVER) await withServer(async ({ browser, base, token, api, dir }) => {
  const dbPath = join(dir, 'empty.sqlite')
  const py = script => execFileSync(join(root, '.venv/bin/python'), ['-c', script, dbPath], { cwd: root, encoding: 'utf8' })
  const notes = []
  for (const title of ['极限定义整理', '网络分层笔记', '复盘方法清单']) {
    notes.push(await api('/v3/documents', { kind: 'note', title, markdown: '# ' + title + '\n\n今天的学习记录。' }, 'POST', 'unified'))
  }
  const day = await api('/v3/study/today', {}, 'POST', 'unified')
  const today = day.local_day
  const yesterday = prevDay(today, -1)
  const year = today.slice(0, 4)
  py(`import json, sqlite3, sys
conn = sqlite3.connect(sys.argv[1], timeout=15)
items = [{"kind": "reflection", "state": "steady", "text": "昨天把复习节奏稳住了", "updated_at": ${JSON.stringify(yesterday + 'T04:00:00.000000Z')}}]
conn.execute("INSERT OR REPLACE INTO study_days(user_id,local_day,tz,mode,items_json,focus_sec,quiz_json,checked_at,rev) VALUES (?,?,?,?,?,?,?,?,?)",
             ('unified', ${JSON.stringify(yesterday)}, ${JSON.stringify(day.tz)}, 'free', json.dumps(items, ensure_ascii=False), 0, '{}', None, 1))
conn.commit()`)
  let expectedRev = day.rev
  assert.equal(day.checked_at, null)
  assert.equal(day.reflection, null)

  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN' })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const errors = []
  const consoleErrors = []
  const reflectionGets = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname === '/v3/study/reflection' && request.method() === 'GET') {
      reflectionGets.push({ from: url.searchParams.get('from'), to: url.searchParams.get('to'), tz: url.searchParams.get('tz') })
    }
  })
  await page.addInitScript(({ token }) => {
    localStorage.setItem('lumina_bearer_token', token)
    localStorage.setItem('lumina.theme', 'light')
  }, { token })
  const authHeaders = { Authorization: 'Bearer ' + token }
  const getJson = async (path) => (await fetch(base + path, { headers: authHeaders })).json()

  await page.goto(base + '/#/today', { waitUntil: 'networkidle' })
  await page.locator('[data-today-hero]').waitFor()
  await page.locator('[data-reflection-card]').waitFor()
  await page.locator('[data-reflection-calendar]').waitFor()
  await page.locator('.activity-heatmap[data-ready="true"]').waitFor()
  await page.waitForFunction(() => document.querySelector('[data-reflection-total]')?.textContent === '1')

  // ---------- 1. Real baseline: checked_at null, seeded history stats, heatmap from activity only ----------
  const activityBefore = await getJson('/v3/study/activity')
  const activityToday = activityBefore.days.find((item) => item.date === today)
  const heatBefore = await page.locator(`.hm-cell[data-date="${today}"]`).evaluate((el) => ({
    level: el.dataset.level, count: el.dataset.count, bg: getComputedStyle(el).backgroundColor,
  }))
  assert.equal(heatBefore.level, String(activityToday?.level ?? 0))
  assert.equal(heatBefore.count, String(activityToday?.count ?? 0))
  assert.equal(await page.locator('.hm-cell').count(), 365)
  const historyBefore = await getJson(`/v3/study/reflection?from=${year}-01-01&to=${year}-12-31&tz=${encodeURIComponent(day.tz)}`)
  assert.deepEqual(historyBefore.stats, { current_streak: 1, longest_streak: 1, total_days: 1 })
  assert.equal(historyBefore.days.length, 1)
  assert.equal(historyBefore.days[0].local_day, yesterday)
  assert.equal(await page.locator('[data-today-hero]').getAttribute('data-primary-action'), 'notes')
  assert.equal(await page.locator('[data-quick-note]').count(), 3)
  assert.equal(await page.locator('[data-reflection-text]').inputValue(), '')
  console.log('PASS real server baseline: checked_at null, seeded reflection history/stats 1/1/1, heatmap matches activity')

  // ---------- 2. Save all five states against real SQLite and reload persistence ----------
  const input = page.locator('[data-reflection-text]')
  for (const [index, id] of STATES.entries()) {
    const draft = index === 4 ? '  真实后端保存的今日复盘  ' : `真实后端第 ${index + 1} 档状态`
    const clean = draft.trim()
    await input.fill(draft)
    await page.locator(`[data-reflection-state="${id}"]`).click()
    const responsePromise = page.waitForResponse((res) => res.url().endsWith('/v3/study/reflection') && res.request().method() === 'POST')
    await page.locator('[data-reflection-save]').click()
    const response = await responsePromise
    assert.equal(response.status(), 200)
    const posted = response.request().postDataJSON()
    assert.deepEqual(Object.keys(posted).sort(), ['base_rev', 'local_day', 'state', 'text'])
    assert.equal(posted.local_day, today)
    assert.equal(posted.base_rev, expectedRev)
    assert.equal(posted.state, id)
    assert.equal(posted.text, clean)
    const saved = await response.json()
    expectedRev += 1
    assert.equal(saved.rev, expectedRev)
    assert.equal(saved.checked_at, null)
    assert.equal(saved.reflection.state, id)
    assert.equal(saved.reflection.text, clean)
    await page.locator('[data-reflection-notice]').waitFor()
  }
  const lastState = STATES.at(-1)
  const lastText = '真实后端保存的今日复盘'
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('[data-reflection-card]').waitFor()
  await page.locator('.activity-heatmap[data-ready="true"]').waitFor()
  assert.equal(await input.inputValue(), lastText)
  assert.equal(await page.locator(`[data-reflection-state="${lastState}"]`).getAttribute('aria-pressed'), 'true')
  assert.equal((await page.locator('[data-reflection-count]').innerText()).trim(), `${Array.from(lastText).length}/280`)
  const persisted = await api('/v3/study/today', {}, 'POST', 'unified')
  assert.equal(persisted.rev, expectedRev)
  assert.equal(persisted.checked_at, null)
  assert.equal(persisted.reflection.state, lastState)
  assert.equal(persisted.reflection.text, lastText)
  console.log('PASS real server: 5 states saved with rev sync and survive reload; checked_at remains null')

  // ---------- 3. Heatmap unchanged + tooltip reflection; calendar stats/history ----------
  const todayCell = page.locator(`.hm-cell[data-date="${today}"]`)
  await todayCell.waitFor()
  await todayCell.hover()
  const tooltip = page.locator('[data-testid="heatmap-tooltip"][data-ready="true"]')
  await tooltip.waitFor()
  const reflRow = tooltip.locator('[data-heatmap-reflection]')
  await reflRow.waitFor()
  const reflText = await reflRow.innerText()
  assert.match(reflText, /压力/)
  assert.ok(reflText.includes(lastText))
  const heatAfter = await todayCell.evaluate((el) => ({
    level: el.dataset.level, count: el.dataset.count, bg: getComputedStyle(el).backgroundColor,
  }))
  assert.deepEqual(heatAfter, heatBefore, 'real reflection must not change heatmap level/count/color')
  const activityAfter = await getJson('/v3/study/activity')
  const activityAfterToday = activityAfter.days.find((item) => item.date === today)
  assert.equal(activityAfterToday?.level ?? 0, activityToday?.level ?? 0)
  assert.equal(activityAfterToday?.count ?? 0, activityToday?.count ?? 0)
  await page.mouse.move(4, 4)
  const historyAfter = await getJson(`/v3/study/reflection?from=${year}-01-01&to=${year}-12-31&tz=${encodeURIComponent(day.tz)}`)
  assert.deepEqual(historyAfter.stats, { current_streak: 2, longest_streak: 2, total_days: 2 })
  assert.deepEqual(historyAfter.days.map((item) => item.local_day).sort(), [yesterday, today].sort())
  assert.ok(reflectionGets.some((item) => item.from === `${year}-01-01` && item.to === `${year}-12-31` && item.tz === day.tz))
  await page.waitForFunction(() => document.querySelector('[data-reflection-streak]')?.textContent === '2')
  assert.equal((await page.locator('[data-reflection-longest]').innerText()).trim(), '2')
  assert.equal((await page.locator('[data-reflection-total]').innerText()).trim(), '2')
  assert.equal(await page.locator('.rcal-week').count(), 7)
  await page.waitForFunction((date) => document.querySelector(`.rcal-cell[data-date="${date}"]`)?.dataset.state === 'stressed', today)
  await page.locator(`.rcal-cell[data-date="${today}"]`).click()
  const detail = page.locator(`[data-reflection-detail="${today}"]`)
  await detail.waitFor()
  assert.match(await detail.innerText(), /压力/)
  assert.ok((await detail.innerText()).includes(lastText))
  if (yesterday.slice(0, 4) === year && yesterday.slice(0, 7) === today.slice(0, 7)) {
    assert.equal(await page.locator(`.rcal-cell[data-date="${yesterday}"]`).getAttribute('data-state'), 'steady')
  }
  const tomorrow = prevDay(today, 1)
  if (tomorrow.slice(0, 7) === today.slice(0, 7)) {
    assert.equal(await page.locator(`.rcal-cell[data-date="${tomorrow}"]`).isDisabled(), true)
  }
  console.log('PASS real server: heatmap unchanged with reflection tooltip; calendar stats 2/2/2 and history detail')

  // ---------- 4. Real base_rev conflict 409, draft kept, retry succeeds ----------
  const external = await api('/v3/study/reflection', {
    local_day: today, base_rev: expectedRev, state: 'calm', text: '外部设备更新',
  }, 'POST', 'unified')
  expectedRev += 1
  assert.equal(external.rev, expectedRev)
  assert.equal(external.reflection.state, 'calm')
  const conflictDraft = '冲突时保留的草稿'
  await input.fill(conflictDraft)
  await page.locator('[data-reflection-state="great"]').click()
  const conflictPromise = page.waitForResponse((res) => res.url().endsWith('/v3/study/reflection') && res.request().method() === 'POST')
  await page.locator('[data-reflection-save]').click()
  const conflictRes = await conflictPromise
  assert.equal(conflictRes.status(), 409)
  const conflictBody = await conflictRes.json()
  assert.equal(conflictBody.detail, 'revision_conflict')
  assert.equal(conflictBody.rev, expectedRev)
  await page.locator('[data-reflection-error]').waitFor()
  assert.match(await page.locator('[data-reflection-error]').innerText(), /草稿/)
  assert.equal(await input.inputValue(), conflictDraft)
  assert.equal(await page.locator('[data-reflection-state="great"]').getAttribute('aria-pressed'), 'true')
  const retryPromise = page.waitForResponse((res) => res.url().endsWith('/v3/study/reflection') && res.request().method() === 'POST')
  await page.locator('[data-reflection-save]').click()
  const retryRes = await retryPromise
  assert.equal(retryRes.status(), 200)
  assert.equal(retryRes.request().postDataJSON().base_rev, expectedRev)
  expectedRev += 1
  const retried = await retryRes.json()
  assert.equal(retried.rev, expectedRev)
  assert.equal(retried.reflection.state, 'great')
  assert.equal(retried.reflection.text, conflictDraft)
  assert.equal(retried.checked_at, null)
  await page.locator('[data-reflection-error]').waitFor({ state: 'detached' })
  console.log('PASS real server: 409 revision_conflict keeps draft and retries at the latest rev')

  // ---------- 5. Real strict grading 409 + UI lock ----------
  py(`import sqlite3, sys
conn = sqlite3.connect(sys.argv[1], timeout=15)
conn.execute("UPDATE study_days SET quiz_json=? WHERE user_id='unified' AND local_day=?", (sys.argv[2], sys.argv[3]))
conn.commit()`.replace('sys.argv[2]', JSON.stringify(JSON.stringify({ state: 'grading', expires_at: '2099-01-01T00:00:00.000000Z', carry: false }))).replace('sys.argv[3]', JSON.stringify(today)))
  await page.locator('button[aria-label="刷新今日计划"]').click()
  await page.locator('[data-reflection-locked]').waitFor()
  for (const id of STATES) assert.equal(await page.locator(`[data-reflection-state="${id}"]`).isDisabled(), true)
  assert.equal(await input.isDisabled(), true)
  assert.equal(await page.locator('[data-reflection-save]').isDisabled(), true)
  const gradingRes = await fetch(base + '/v3/study/reflection', {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ local_day: today, base_rev: expectedRev, state: 'calm', text: '不应写入' }),
  })
  assert.equal(gradingRes.status, 409)
  const gradingBody = await gradingRes.json()
  assert.equal(gradingBody.detail, 'grading_in_progress')
  assert.equal(gradingBody.rev, expectedRev)
  const stillStored = await api('/v3/study/today', {}, 'POST', 'unified')
  assert.equal(stillStored.checked_at, null)
  assert.equal(stillStored.reflection.state, 'great')
  assert.equal(stillStored.reflection.text, conflictDraft)
  py(`import sqlite3, sys
conn = sqlite3.connect(sys.argv[1], timeout=15)
conn.execute("UPDATE study_days SET quiz_json='{}' WHERE user_id='unified' AND local_day=?", (${JSON.stringify(today)},))
conn.commit()`)
  await page.locator('button[aria-label="刷新今日计划"]').click()
  await page.locator('[data-reflection-locked]').waitFor({ state: 'detached' })
  assert.equal(await input.isDisabled(), false)
  assert.equal(await input.inputValue(), conflictDraft)
  console.log('PASS real server: grading blocks save via real 409 grading_in_progress without mutating reflection/checked_at')

  assert.deepEqual(errors, [], 'pageerror: ' + errors.join(' | '))
  const unexpectedConsole = consoleErrors.filter((text) => !/status of 409|409 \(Conflict\)/.test(text))
  assert.deepEqual(unexpectedConsole, [], 'console error: ' + unexpectedConsole.join(' | '))
  await context.close()
  console.log('PASS V141_TODAY_REAL_SERVER_E2E_OK with 0 pageerror and 0 unexpected console errors')
}, undefined, { localOnly: true })
