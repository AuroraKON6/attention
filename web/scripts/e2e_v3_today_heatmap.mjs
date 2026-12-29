// Production build + Chrome + isolated JWT/Uvicorn + real SQLite rows.
// Verifies the yearly study activity heatmap at the bottom of #/today.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v101/screenshots')
const PYTHON = join(root, '.venv/bin/python')
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

function addDays(iso, delta) {
  const date = new Date(iso + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() + delta)
  return date.toISOString().slice(0, 10)
}

function dateLabel(iso) {
  const date = new Date(iso + 'T00:00:00Z')
  return `${date.getUTCFullYear()}年${date.getUTCMonth() + 1}月${date.getUTCDate()}日 周${WEEKDAYS[date.getUTCDay()]}`
}

const SEED = String.raw`
import json, sqlite3, sys
from datetime import datetime, timezone, timedelta
db, uid, today, raw, note_title = sys.argv[1:6]
offsets = [int(x) for x in json.loads(raw)]
conn = sqlite3.connect(db, timeout=15)
conn.execute("PRAGMA foreign_keys=ON")
now = datetime.now(timezone.utc)
stamp = now.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
conn.execute("INSERT OR IGNORE INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES (?,?,?,?,?,?)",
             ("e2e-src", "article", "热力图测试资料", "provided", "[]", uid))
conn.execute("INSERT OR IGNORE INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at)"
             " VALUES (?,?,?,?,?,?,?)", ("e2e-node", uid, "e2e-src", 1, "e2e", "热力图测试节点", stamp))
conn.execute("UPDATE study_days SET checked_at=? WHERE user_id=? AND local_day=?", (stamp, uid, today))
for i in range(2):
    conn.execute("INSERT INTO review_logs(id,user_id,node_id,mode,rating,reviewed_at) VALUES (?,?,?,?,?,?)",
                 (f"e2e-rl-today-{i}", uid, "e2e-node", "note", 3, stamp))
conn.execute("INSERT INTO annotations(id,user_id,node_id,anchor_json,quote,comment_text,client_id,created_at)"
             " VALUES (?,?,?,?,?,?,?,?)",
             ("e2e-ann-today", uid, "e2e-node", "{}", "摘录", "", "e2e-client-today", stamp))
for offset in offsets:
    day = (datetime.fromisoformat(today) - timedelta(days=offset)).date().isoformat()
    focus = 3600 if offset % 4 == 0 else 900
    checked_at = f"{day}T04:00:00.000000Z" if offset % 3 == 0 else None
    conn.execute("INSERT INTO study_days(user_id,local_day,tz,mode,items_json,focus_sec,checked_at)"
                 " VALUES (?,?,?,?,?,?,?)", (uid, day, "Asia/Shanghai", "gentle", "[]", focus, checked_at))
    for j in range(offset % 3):
        conn.execute("INSERT INTO review_logs(id,user_id,node_id,mode,rating,reviewed_at) VALUES (?,?,?,?,?,?)",
                     (f"e2e-rl-{offset}-{j}", uid, "e2e-node", "note", 3, f"{day}T04:00:00.000000Z"))
    if offset % 5 == 0:
        conn.execute("INSERT INTO documents(id,user_id,kind,title,name_key,updated_at) VALUES (?,?,?,?,?,?)",
                     (f"e2e-doc-{offset}", uid, "note", f"笔记 {day}", f"笔记 {day}", f"{day}T04:00:00.000000Z"))
    if offset % 7 == 0:
        conn.execute("INSERT INTO annotations(id,user_id,node_id,anchor_json,quote,comment_text,client_id,created_at)"
                     " VALUES (?,?,?,?,?,?,?,?)",
                     (f"e2e-ann-{offset}", uid, "e2e-node", "{}", "摘录", "", f"e2e-client-{offset}",
                      f"{day}T05:00:00.000000Z"))
conn.commit()
print("seeded", len(offsets))
`

function seedHistory(dbPath, uid, today, offsets, label) {
  return execFileSync(PYTHON, ['-c', SEED, dbPath, uid, today, JSON.stringify(offsets), label], {
    cwd: root, encoding: 'utf8',
  }).trim()
}

function openTracker(page, state) {
  page.on('pageerror', (error) => state.errors.push(error.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') state.consoleErrors.push(msg.text())
  })
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname === '/v3/study/activity') state.activity.push(url)
  })
  page.on('response', async (response) => {
    const url = new URL(response.url())
    if (url.pathname.endsWith('.css')) {
      state.styles.push({ url: url.pathname, cold: state.cold })
      return
    }
    if (!url.pathname.endsWith('.js')) return
    let body = null
    try {
      body = await response.body()
    } catch {
      /* body unavailable */
    }
    state.scripts.push({
      url: url.pathname,
      raw: body?.length ?? 0,
      gzip: body ? gzipSync(body).length : 0,
      text: body ? body.toString('utf8') : '',
      cold: state.cold,
    })
  })
}

async function newPage(browser, token, { width = 1540, height = 960, theme = 'light' } = {}) {
  const state = { errors: [], consoleErrors: [], scripts: [], styles: [], activity: [], cold: false }
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 2, locale: 'zh-CN',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  openTracker(page, state)
  await page.addInitScript(({ token, theme }) => {
    if (!localStorage.getItem('lumina_bearer_token')) localStorage.setItem('lumina_bearer_token', token)
    if (!localStorage.getItem('lumina.theme')) localStorage.setItem('lumina.theme', theme)
  }, { token, theme })
  return { context, page, state }
}

async function ready(page) {
  await page.locator('.activity-heatmap[data-ready="true"]').waitFor()
}

async function text(page, selector) {
  return (await page.locator(selector).innerText()).trim()
}

async function tooltipInfo(page) {
  return page.locator('[data-testid="heatmap-tooltip"][data-ready="true"]').evaluate((tip) => {
    const box = tip.getBoundingClientRect()
    const cell = document.querySelector('.hm-cell[data-active="true"]')
    const cellBox = cell?.getBoundingClientRect()
    return {
      text: tip.innerText,
      placement: tip.dataset.placement,
      box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height },
      cell: cellBox && { left: cellBox.left, top: cellBox.top, right: cellBox.right, bottom: cellBox.bottom },
      vw: innerWidth, vh: innerHeight,
    }
  })
}

function assertInsideViewport(info, label) {
  const { box, vw, vh } = info
  assert.ok(box.left >= 0 && box.right <= vw, `${label}: tooltip horizontal bounds ${JSON.stringify(box)} vw=${vw}`)
  assert.ok(box.top >= 0 && box.bottom <= vh, `${label}: tooltip vertical bounds ${JSON.stringify(box)} vh=${vh}`)
}

function assertBreakdown(text, day) {
  if (day.focus_min > 0) assert.ok(text.includes(`专注 ${day.focus_min} 分钟`), text)
  if (day.reviews > 0) assert.ok(text.includes(`复习 ${day.reviews} 次`), text)
  if (day.notes > 0) assert.ok(text.includes(`笔记 ${day.notes} 篇`), text)
  if (day.annotations > 0) assert.ok(text.includes(`标注 ${day.annotations} 条`), text)
  if (day.checked_in) assert.ok(text.includes('已完成打卡'), text)
}

await withServer(async ({ browser, base, token, issue, api, dir }) => {
  await mkdir(shots, { recursive: true })
  // ---------- 1. Cold #/learn: no TodayView / heatmap chunk ----------
  const { page, state } = await newPage(browser, token)
  state.cold = true
  await page.goto(base + '/#/learn')
  await page.locator('.note-empty, .cm-line, .editor').first().waitFor()
  await page.waitForLoadState('networkidle')
  await wait(200)
  const coldScripts = state.scripts.filter((s) => s.cold)
  const coldGzip = coldScripts.reduce((sum, s) => sum + s.gzip, 0)
  const heatUrl = /TodayView-|ActivityHeatmap/
  const heatWords = /ActivityHeatmap|activity-heatmap|hm-cell|年度学习热力图|hm-tooltip/
  const hot = coldScripts.filter((s) => heatUrl.test(s.url) || heatWords.test(s.text))
  console.log('COLD #/learn scripts:', coldScripts.map((s) => s.url.replace('/assets/', '')).join(', '))
  console.log('COLD #/learn JS gzip bytes:', coldGzip, 'heatmap-related gzip bytes:',
    hot.reduce((sum, s) => sum + s.gzip, 0))
  assert.deepEqual(hot.map((s) => s.url), [], 'cold #/learn must not fetch heatmap code')
  const coldStyles = state.styles.filter((s) => s.cold)
  assert.equal(coldStyles.some((s) => /TodayView/.test(s.url)), false, 'cold #/learn must not fetch TodayView css')
  console.log('COLD #/learn CSS:', coldStyles.map((s) => s.url.replace('/assets/', '')).join(', ') || '(none)')
  assert.ok(coldScripts.length > 0 && coldGzip > 0)
  state.cold = false

  // ---------- 2. Empty account: honest zero, no fabricated activity ----------
  await page.goto(base + '/#/today')
  await ready(page)
  const emptyApi = await (await fetch(base + '/v3/study/activity', {
    headers: { Authorization: 'Bearer ' + token },
  })).json()
  assert.equal(emptyApi.total, 0)
  assert.equal(emptyApi.active_days, 0)
  assert.equal(emptyApi.focus_minutes, 0)
  assert.equal(emptyApi.current_streak, 0)
  assert.equal(emptyApi.longest_streak, 0)
  assert.deepEqual(emptyApi.days, [])
  assert.equal(await text(page, '[data-testid="heatmap-total"]'), '0')
  assert.equal(await text(page, '.hm-pill[data-pill="active"] b'), '0')
  assert.equal(await text(page, '.hm-pill[data-pill="focus"] b'), '0')
  assert.equal(await text(page, '.hm-pill[data-pill="streak"] b'), '0')
  assert.ok((await text(page, '.hm-hint')).includes('完成专注、复习或写下笔记后，这里会逐日点亮你的学习轨迹'))
  const emptyDom = await page.evaluate(() => ({
    cells: document.querySelectorAll('.hm-cell').length,
    active: document.querySelectorAll('.hm-cell:not([data-level="0"])').length,
    nonzero: document.querySelectorAll('.hm-cell:not([data-count="0"])').length,
    todayLevel: document.querySelector('.hm-cell[data-today="true"]')?.dataset.level,
    todayDate: document.querySelector('.hm-cell[data-today="true"]')?.dataset.date,
  }))
  assert.equal(emptyDom.cells, 365)
  assert.equal(emptyDom.active, 0)
  assert.equal(emptyDom.nonzero, 0)
  assert.equal(emptyDom.todayLevel, '0')
  assert.equal(emptyDom.todayDate, emptyApi.today)
  console.log('EMPTY heatmap: total=0 active=0 cells=365 today=' + emptyDom.todayDate)

  // ---------- 3. Seed real rows: focus via API, note via API, reviews/annotation/check-in ----------
  const today = emptyApi.today
  const year = emptyApi.year
  const dbPath = join(dir, 'empty.sqlite')
  const day = await api('/v3/study/today', {}, 'POST', 'unified')
  assert.equal(day.local_day, today)
  const started = await api('/v3/study/focus', { local_day: day.local_day, base_rev: day.rev, action: 'start' },
    'POST', 'unified')
  execFileSync(PYTHON, ['-c', String.raw`
import sqlite3, sys
from datetime import datetime, timezone, timedelta
conn = sqlite3.connect(sys.argv[1], timeout=15)
started = (datetime.now(timezone.utc) - timedelta(seconds=3000)).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
conn.execute("UPDATE study_days SET focus_started_at=? WHERE user_id=? AND local_day=?", (started, sys.argv[2], sys.argv[3]))
conn.commit()
`, dbPath, 'unified', today])
  const stopped = await api('/v3/study/focus', {
    local_day: day.local_day, base_rev: started.rev, action: 'stop',
  }, 'POST', 'unified')
  assert.ok(stopped.focus_sec >= 3000 && stopped.focus_sec < 3030, 'focus seconds ' + stopped.focus_sec)
  await api('/v3/documents', { kind: 'note', title: '热力图学习笔记', markdown: '# 热力图\n记录真实学习。' },
    'POST', 'unified')

  const allOffsets = [1, 2, 3, 5, 6, 9, 10, 11, 12, 17, 18, 24, 25, 30, 45, 60, 90, 120]
  const offsets = allOffsets.filter((offset) => addDays(today, -offset).slice(0, 4) === String(year))
  console.log('SEED history:', seedHistory(dbPath, 'unified', today, offsets, '热力图学习笔记'))
  let expectedTotal = 8
  let expectedActive = 1
  let expectedFocus = 50
  for (const offset of offsets) {
    const focus = offset % 4 === 0 ? 3600 : 900
    expectedTotal += Math.max(1, Math.floor(focus / 900)) + (offset % 3 === 0 ? 1 : 0) +
      (offset % 3) + (offset % 5 === 0 ? 1 : 0) + (offset % 7 === 0 ? 1 : 0)
    expectedActive += 1
    expectedFocus += Math.round(focus / 60)
  }
  const seededApi = await (await fetch(base + '/v3/study/activity', {
    headers: { Authorization: 'Bearer ' + token },
  })).json()
  assert.equal(seededApi.year, year)
  assert.equal(seededApi.total, expectedTotal, 'total real aggregation ' + JSON.stringify(seededApi.days.slice(-2)))
  assert.equal(seededApi.active_days, expectedActive)
  assert.equal(seededApi.focus_minutes, expectedFocus)
  assert.equal(seededApi.current_streak, 4)
  const todayApi = seededApi.days.find((d) => d.date === today)
  assert.deepEqual(todayApi, {
    date: today, count: 8, level: 3, focus_min: 50, reviews: 2, notes: 1, annotations: 1, checked_in: true,
  })
  console.log('SEEDED API:', JSON.stringify({
    total: seededApi.total, active_days: seededApi.active_days, focus_minutes: seededApi.focus_minutes,
    current_streak: seededApi.current_streak, today: todayApi,
  }))

  // ---------- 4. Reload #/today and verify DOM matches real aggregates ----------
  state.activity.length = 0
  await page.reload()
  await ready(page)
  assert.equal(await text(page, '[data-testid="heatmap-total"]'), String(expectedTotal))
  assert.equal(await text(page, '.hm-pill[data-pill="active"] b'), String(expectedActive))
  assert.equal(await text(page, '.hm-pill[data-pill="focus"] b'), String(expectedFocus))
  assert.equal(await text(page, '.hm-pill[data-pill="streak"] b'), String(seededApi.current_streak))
  assert.equal(await page.locator('.hm-hint').count(), 0)
  const dom = await page.evaluate(() => {
    const heat = document.querySelector('.activity-heatmap')
    const grid = document.querySelector('.study-grid')
    const wrap = document.querySelector('.study-wrap')
    const cells = [...document.querySelectorAll('.hm-cell')]
    return {
      cells: cells.length,
      active: cells.filter((c) => c.dataset.level !== '0').length,
      nonzero: cells.filter((c) => c.dataset.count !== '0').length,
      sum: cells.reduce((n, c) => n + Number(c.dataset.count), 0),
      months: [...document.querySelectorAll('.hm-months span')].map((el) => el.textContent),
      weekdays: [...document.querySelectorAll('.hm-weekdays span')].map((el) => el.textContent),
      legend: [...document.querySelectorAll('.hm-legend-cell')].map((el) => el.dataset.level),
      inWrap: wrap.contains(heat) && grid.compareDocumentPosition(heat) & Node.DOCUMENT_POSITION_FOLLOWING,
      gridBottom: grid.getBoundingClientRect().bottom,
      heatTop: heat.getBoundingClientRect().top,
      todayCell: document.querySelector('.hm-cell[data-today="true"]')?.dataset,
      level4: getComputedStyle(document.querySelector('.hm-legend-cell[data-level="4"]')).backgroundColor,
    }
  })
  assert.equal(dom.cells, 365)
  assert.equal(dom.active, expectedActive)
  assert.equal(dom.nonzero, expectedActive)
  assert.equal(dom.sum, expectedTotal)
  assert.deepEqual(dom.months, ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'])
  assert.deepEqual(dom.weekdays, ['一', '三', '五'])
  assert.deepEqual(dom.legend, ['0', '1', '2', '3', '4'])
  assert.ok(dom.inWrap, 'heatmap must be after .study-grid inside .study-wrap')
  assert.ok(dom.heatTop >= dom.gridBottom, 'heatmap must sit below the main study grid')
  assert.equal(dom.todayCell.date, today)
  assert.equal(dom.todayCell.count, '8')
  assert.equal(dom.level4, 'rgb(201, 100, 66)', 'light clay accent level 4')
  assert.ok(state.activity.some((u) => u.searchParams.get('year') === String(year) &&
    u.searchParams.get('tz') === 'Asia/Shanghai'), 'activity request carries year and tz')
  console.log('DOM heatmap: total=' + expectedTotal + ' activeDays=' + expectedActive +
    ' focusMinutes=' + expectedFocus + ' cells=' + dom.cells + ' level4=' + dom.level4)

  // ---------- 5. Hover + keyboard tooltip, flip and edge clamping ----------
  await page.locator('.study-page').evaluate((el) => { el.scrollTop = el.scrollHeight })
  const todayCell = page.locator(`.hm-cell[data-date="${today}"]`)
  await todayCell.hover()
  const tipLocator = page.locator('[data-testid="heatmap-tooltip"][data-ready="true"]')
  await tipLocator.waitFor()
  let tip = await tooltipInfo(page)
  assert.ok(tip.text.includes(dateLabel(today)), tip.text)
  assert.ok(tip.text.includes('8 次学习活动'), tip.text)
  assertBreakdown(tip.text, todayApi)
  assertInsideViewport(tip, 'hover today tooltip')
  assert.ok(tip.placement === 'top' ? tip.box.bottom <= tip.cell.top + 1 : tip.box.top >= tip.cell.bottom - 1,
    'tooltip placement vs cell ' + tip.placement)
  console.log('TOOLTIP hover today:', JSON.stringify(tip.text.replace(/\n/g, ' | ')), tip.placement)

  const yesterday = addDays(today, -1)
  const yesterdayApi = seededApi.days.find((d) => d.date === yesterday)
  const yesterdayCell = page.locator(`.hm-cell[data-date="${yesterday}"]`)
  await yesterdayCell.focus()
  await page.waitForFunction((label) => document.querySelector('.hm-tooltip-date')?.textContent === label,
    dateLabel(yesterday))
  await tipLocator.waitFor()
  tip = await tooltipInfo(page)
  assert.ok(tip.text.includes(`${yesterdayApi.count} 次学习活动`), tip.text)
  assertBreakdown(tip.text, yesterdayApi)
  assertInsideViewport(tip, 'focus yesterday tooltip')
  console.log('TOOLTIP keyboard focus:', JSON.stringify(tip.text.replace(/\n/g, ' | ')))

  await page.keyboard.press('Tab')
  const afterTab = addDays(yesterday, 1)
  await page.waitForFunction((label) => document.querySelector('.hm-tooltip-date')?.textContent === label,
    dateLabel(afterTab))
  const activeDate = await page.evaluate(() => document.activeElement?.dataset.date)
  assert.equal(activeDate, afterTab, 'Tab moves to the next day cell')
  tip = await tooltipInfo(page)
  assert.ok(tip.text.includes(dateLabel(afterTab)), tip.text)

  // Edge clamping: first and last calendar cells stay inside the viewport.
  await page.locator('.hm-cell').first().focus()
  await page.waitForFunction((label) => document.querySelector('.hm-tooltip-date')?.textContent === label,
    dateLabel(`${year}-01-01`))
  await tipLocator.waitFor()
  tip = await tooltipInfo(page)
  assertInsideViewport(tip, 'left edge tooltip')
  assert.ok(tip.box.left >= 0 && tip.box.right <= tip.vw)
  await page.locator('.hm-cell').last().focus()
  await page.waitForFunction((label) => document.querySelector('.hm-tooltip-date')?.textContent === label,
    dateLabel(`${year}-12-31`))
  await tipLocator.waitFor()
  tip = await tooltipInfo(page)
  assertInsideViewport(tip, 'right edge tooltip')

  // Top flip: place an active first-row (Monday) cell near the viewport top; tooltip must open below.
  const flipDay = seededApi.days.find((d) => new Date(d.date + 'T00:00:00Z').getUTCDay() === 1)
  assert.ok(flipDay, 'seeded year contains a Monday activity')
  const flipDate = flipDay.date
  await page.evaluate((iso) => {
    const scroller = document.querySelector('.study-page')
    const spacer = document.createElement('div')
    spacer.id = 'e2e-scroll-spacer'
    spacer.style.height = '900px'
    scroller.appendChild(spacer)
    const cell = document.querySelector(`.hm-cell[data-date="${iso}"]`)
    cell.scrollIntoView({ block: 'start', inline: 'nearest' })
    scroller.scrollTop -= 28
  }, flipDate)
  await wait(120)
  await page.locator(`.hm-cell[data-date="${flipDate}"]`).focus()
  await page.waitForFunction((label) => document.querySelector('.hm-tooltip-date')?.textContent === label,
    dateLabel(flipDate))
  await tipLocator.waitFor()
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  tip = await tooltipInfo(page)
  assert.equal(tip.placement, 'bottom', 'tooltip flips below near the top edge')
  assert.ok(tip.box.top >= tip.cell.bottom - 1 && tip.box.bottom <= tip.vh)
  assert.ok(tip.text.includes(`${flipDay.count} 次学习活动`), tip.text)
  console.log('TOOLTIP edge/flip: left/right clamped, top-flip placement=' + tip.placement)
  await page.evaluate(() => {
    document.querySelector('#e2e-scroll-spacer')?.remove()
  })

  // ---------- 6. Light screenshot with tooltip open ----------
  await page.evaluate(() => document.fonts.ready)
  await page.locator('.study-page').evaluate((el) => { el.scrollTop = el.scrollHeight })
  await wait(160)
  await page.mouse.move(4, 4)
  await wait(40)
  await todayCell.hover()
  await tipLocator.waitFor()
  await wait(120)
  const lightShot = join(shots, 'today-heatmap-light.png')
  await page.screenshot({ path: lightShot, animations: 'disabled' })
  tip = await tooltipInfo(page)
  assertInsideViewport(tip, 'light screenshot tooltip')
  console.log('SHOT light:', lightShot, JSON.stringify(tip.box))

  // ---------- 7. Year switcher + refresh button linkage ----------
  const prevYear = year - 1
  const maxYear = year
  assert.equal(await page.getByRole('button', { name: '下一年' }).isDisabled(), true)
  const prevResponse = page.waitForResponse((res) => res.url().includes('/v3/study/activity') &&
    res.url().includes(`year=${prevYear}`))
  await page.getByRole('button', { name: '上一年' }).click()
  await prevResponse
  await ready(page)
  assert.equal(await text(page, '[data-testid="heatmap-year"]'), String(prevYear))
  assert.equal(await text(page, '[data-testid="heatmap-total"]'), '0')
  assert.equal(await page.locator('.hm-cell:not([data-level="0"])').count(), 0)
  assert.equal(await page.locator('.hm-hint').count(), 1)
  assert.equal(await page.getByRole('button', { name: '下一年' }).isDisabled(), false)
  const nextResponse = page.waitForResponse((res) => res.url().includes('/v3/study/activity') &&
    res.url().includes(`year=${maxYear}`))
  await page.getByRole('button', { name: '下一年' }).click()
  await nextResponse
  await ready(page)
  assert.equal(await text(page, '[data-testid="heatmap-year"]'), String(maxYear))
  assert.equal(await text(page, '[data-testid="heatmap-total"]'), String(expectedTotal))
  assert.equal(await page.getByRole('button', { name: '下一年' }).isDisabled(), true)

  await api('/v3/documents', { kind: 'note', title: '热力图学习笔记二', markdown: '# 第二次记录' },
    'POST', 'unified')
  const beforeRefreshRequests = state.activity.length
  await page.getByRole('button', { name: '刷新今日计划' }).click()
  const afterRefresh = expectedTotal + 1
  await page.waitForFunction((value) => document.querySelector('[data-testid="heatmap-total"]')?.textContent === String(value),
    afterRefresh)
  assert.ok(state.activity.length > beforeRefreshRequests, 'refresh button refetches activity')
  console.log('YEAR switch + refresh linkage: 2026 total ' + expectedTotal + ' -> ' + afterRefresh)

  // ---------- 8. Dark screenshot ----------
  const dark = await newPage(browser, token, { theme: 'dark' })
  await dark.page.goto(base + '/#/today')
  await ready(dark.page)
  await dark.page.evaluate(() => document.fonts.ready)
  const darkLevel4 = await dark.page.locator('.hm-legend-cell[data-level="4"]').evaluate(
    (el) => getComputedStyle(el).backgroundColor)
  assert.equal(darkLevel4, 'rgb(224, 139, 108)', 'dark coral accent level 4')
  await dark.page.locator('.study-page').evaluate((el) => { el.scrollTop = el.scrollHeight })
  await wait(160)
  await dark.page.locator(`.hm-cell[data-date="${today}"]`).hover()
  await dark.page.locator('[data-testid="heatmap-tooltip"][data-ready="true"]').waitFor()
  await wait(120)
  const darkTip = await tooltipInfo(dark.page)
  assertInsideViewport(darkTip, 'dark screenshot tooltip')
  assert.ok(darkTip.text.includes(`${todayApi.count + 1} 次学习活动`), darkTip.text)
  const darkShot = join(shots, 'today-heatmap-dark.png')
  await dark.page.screenshot({ path: darkShot, animations: 'disabled' })
  console.log('SHOT dark:', darkShot, 'level4=' + darkLevel4, JSON.stringify(darkTip.box))
  await dark.context.close()

  // ---------- 9. Account switch clears previous totals ----------
  const otherToken = issue('isolated-user')
  const otherActivity = await (await fetch(base + '/v3/study/activity', {
    headers: { Authorization: 'Bearer ' + otherToken },
  })).json()
  assert.equal(otherActivity.total, 0)
  assert.deepEqual(otherActivity.days, [])
  const requestsBeforeSwitch = state.activity.length
  await page.evaluate((value) => localStorage.setItem('lumina_bearer_token', value), otherToken)
  await page.reload()
  await ready(page)
  assert.ok(state.activity.length > requestsBeforeSwitch, 'account switch refetches activity')
  assert.equal(await text(page, '[data-testid="heatmap-total"]'), '0')
  assert.equal(await page.locator('.hm-cell:not([data-level="0"])').count(), 0)
  assert.equal(await page.locator('.hm-hint').count(), 1)
  console.log('ACCOUNT switch: isolated user shows honest 0')

  // ---------- 10. Mobile 390px: internal scroll, zero page overflow ----------
  const mobile = await newPage(browser, token, { width: 390, height: 844 })
  await mobile.page.goto(base + '/#/today')
  await ready(mobile.page)
  assert.equal(await text(mobile.page, '[data-testid="heatmap-total"]'), String(afterRefresh))
  const layout = await mobile.page.evaluate(() => {
    const doc = document.documentElement
    const pageEl = document.querySelector('.study-page')
    const heat = document.querySelector('.activity-heatmap')
    const scroll = document.querySelector('.hm-scroll')
    const head = document.querySelector('.hm-head')
    const rect = heat.getBoundingClientRect()
    return {
      innerWidth, docScroll: doc.scrollWidth, bodyScroll: document.body.scrollWidth,
      pageScroll: pageEl.scrollWidth, pageClient: pageEl.clientWidth,
      heatLeft: rect.left, heatRight: rect.right, headRight: head.getBoundingClientRect().right,
      scrollWidth: scroll.scrollWidth, scrollClient: scroll.clientWidth,
      overflowX: getComputedStyle(scroll).overflowX,
    }
  })
  console.log('MOBILE 390 layout:', JSON.stringify(layout))
  assert.ok(layout.docScroll <= layout.innerWidth && layout.bodyScroll <= layout.innerWidth,
    'document must not overflow horizontally')
  assert.ok(layout.pageScroll <= layout.pageClient, 'study page must not overflow horizontally')
  assert.ok(layout.heatLeft >= 0 && layout.heatRight <= layout.innerWidth, 'heatmap fits viewport')
  assert.ok(layout.headRight <= layout.innerWidth, 'head controls fit viewport')
  assert.equal(layout.overflowX, 'auto')
  assert.ok(layout.scrollWidth > layout.scrollClient, 'calendar scrolls inside its own container')
  const mobileToday = mobile.page.locator(`.hm-cell[data-date="${today}"]`)
  await mobileToday.scrollIntoViewIfNeeded()
  await mobileToday.focus()
  await mobile.page.locator('[data-testid="heatmap-tooltip"][data-ready="true"]').waitFor()
  const mobileTip = await tooltipInfo(mobile.page)
  assertInsideViewport(mobileTip, 'mobile tooltip')
  assert.ok(mobileTip.box.left >= 0 && mobileTip.box.right <= layout.innerWidth)
  assert.ok((await mobile.page.evaluate(() => document.documentElement.scrollWidth)) <= layout.innerWidth)
  await mobile.context.close()

  // ---------- 11. Zero console errors / page errors ----------
  for (const [label, tracked] of [['light', state], ['dark', dark.state], ['mobile', mobile.state]]) {
    assert.deepEqual(tracked.errors, [], `${label} pageerror`)
    assert.deepEqual(tracked.consoleErrors, [], `${label} console error`)
  }
  console.log('PASS 0 pageerror, 0 console error across light/dark/mobile heatmap lifecycle')
}, undefined, { localOnly: true })
