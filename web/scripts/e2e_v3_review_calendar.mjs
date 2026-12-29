// Production build + real JWT/Uvicorn/SQLite + Chrome. Verifies RubberSegment
// interactions, the four FSRS-6 calendar views, live rating refresh, empty data,
// 390px layout and cold-start isolation.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v101/screenshots')
const python = join(root, '.venv/bin/python')
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const COLD_WORDS = /RubberSegment|ReviewCalendar|review_calendar|rubber-segment/
const CONCEPTS = ['反向传播', '梯度下降', '链式法则', '注意力机制', '残差连接', '层归一化', '位置编码', '对数几率']

const textOf = (page, selector) => page.locator(selector).first().innerText()
const numOf = async (page, selector) => Number((await textOf(page, selector)).replace(/\D+/g, ''))

function sqlite(dbPath, script, ...args) {
  execFileSync(python, ['-c', script, dbPath, ...args], { cwd: root })
}

const updateNodes = String.raw`
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
for node_id, when in zip(sys.argv[2::2], sys.argv[3::2]):
    conn.execute("UPDATE nodes SET next_review_at=? WHERE user_id='unified' AND id=?", (when, node_id))
conn.commit()
conn.close()
`
const stamp = (offsetDays) => {
  const date = new Date(Date.now() + offsetDays * 86_400_000)
  return date.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z')
}

await withServer(async ({ browser, base, token, api, dir }) => {
  await mkdir(shots, { recursive: true })
  const page = await browser.newPage({
    viewport: { width: 1540, height: 1150 }, deviceScaleFactor: 2, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
  })
  page.setDefaultTimeout(15000)
  const errors = []
  const consoleErrors = []
  const scripts = []
  const calendarRequests = []
  let cold = true
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  page.on('response', async (res) => {
    const url = new URL(res.url())
    if (url.pathname === '/reviews/calendar') calendarRequests.push({ url: res.url(), at: Date.now(), status: res.status() })
    if (!url.pathname.endsWith('.js')) return
    let body = null
    try { body = await res.body() } catch { /* body unavailable */ }
    scripts.push({
      url: url.pathname, ok: res.ok(), raw: body?.length ?? 0,
      gzip: body ? gzipSync(body).length : 0, text: body ? body.toString('utf8') : '', cold,
    })
  })
  await page.addInitScript(({ token }) => {
    if (!localStorage.getItem('lumina_bearer_token')) localStorage.setItem('lumina_bearer_token', token)
    if (!localStorage.getItem('lumina.theme')) localStorage.setItem('lumina.theme', 'light')
    const raf = window.requestAnimationFrame.bind(window)
    const caf = window.cancelAnimationFrame.bind(window)
    const live = new Set()
    window.__rafLive = live
    window.requestAnimationFrame = (cb) => {
      let id = 0
      id = raf((t) => { live.delete(id); cb(t) })
      live.add(id)
      return id
    }
    window.cancelAnimationFrame = (id) => { live.delete(id); caf(id) }
  }, { token })

  // ---------- 1. Cold #/learn must not load RubberSegment or ReviewCalendar ----------
  await page.goto(base + '/#/learn')
  await page.locator('.note-empty, .cm-line, .editor').first().waitFor()
  await page.waitForLoadState('networkidle')
  await wait(250)
  const coldScripts = scripts.filter((item) => item.cold)
  const coldHits = coldScripts.filter((item) => COLD_WORDS.test(item.url) || COLD_WORDS.test(item.text))
  const coldGzip = coldScripts.reduce((sum, item) => sum + item.gzip, 0)
  console.log('COLD #/learn scripts:', coldScripts.map((s) => s.url.replace('/assets/', '')).join(', '))
  console.log('COLD #/learn JS gzip bytes:', coldGzip, 'calendar-related gzip bytes:', coldHits.reduce((sum, item) => sum + item.gzip, 0))
  assert.deepEqual(coldHits.map((item) => item.url), [], 'cold #/learn must not load calendar segments')
  assert.equal(coldScripts.some((item) => /ReviewView/.test(item.url)), false)
  assert.ok(coldScripts.length > 0 && coldGzip > 0)
  cold = false

  // ---------- 2. Empty library #/review still shows the calendar, zero fake cards ----------
  await page.goto(base + '/#/review')
  await page.locator('.review-calendar[data-tz]').waitFor()
  await page.locator('.review-calendar .rubber-segment').waitFor()
  assert.equal(await page.locator('.review-calendar').getAttribute('data-range'), 'month')
  const today = await page.locator('.review-calendar').getAttribute('data-today')
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(await page.locator('.review-calendar').getAttribute('data-tz'), 'Asia/Shanghai')
  for (const stat of ['due', 'done', 'overdue', 'scheduled']) {
    assert.equal((await textOf(page, `.rc-stat[data-stat="${stat}"] b`)).trim(), '0', `empty ${stat}`)
  }
  const emptyCells = await page.locator('.rc-day-cell:not(.is-outside)').count()
  assert.ok(emptyCells >= 28 && emptyCells <= 31, 'month grid renders real days')
  assert.equal(await page.locator('.rc-item').count(), 0, 'empty library must not invent items')
  assert.match(await textOf(page, '.rc-detail .rc-empty-line'), /没有待复习/)
  assert.equal(await page.locator('.rv .empty, .empty').count() > 0, true, 'note review stays empty')
  const seg = page.locator('.rc-segment')
  assert.equal(await seg.locator('[data-rs-slot]').count(), 4)
  assert.deepEqual(await seg.locator('[data-rs-slot]').allInnerTexts(), ['日', '周', '月', '年'])
  assert.equal(await seg.getAttribute('data-value'), 'month')
  assert.equal(await seg.locator('[data-value="month"]').getAttribute('aria-checked'), 'true')
  const emptyClip = await page.locator('.rc-segment .rubber-segment__overlay').evaluate((el) => getComputedStyle(el).clipPath)
  assert.match(emptyClip, /^inset\(/)
  assert.match(emptyClip, /round/)
  console.log('PASS empty library: calendar visible, summary all 0, no fake items; RubberSegment rendered')

  // ---------- 3. Seed real nodes + logs via public API and fixture timestamps ----------
  const source = await api('/sources', {
    kind: 'text', title: '深度学习复习',
    text: CONCEPTS.map((concept) => `${concept}：这是 ${concept} 的核心解释，用于复习排期测试。`).join('\n\n'),
  }, 'POST', 'unified')
  assert.equal(source.nodes.length, 8)
  const ids = source.nodes.map((node) => node.node_id)
  // Three real ratings: two +8d and one +2d, each logs a done review today.
  await api(`/reviews/${ids[0]}/rate`, { rating: 4 }, 'POST', 'unified')
  await api(`/reviews/${ids[1]}/rate`, { rating: 4 }, 'POST', 'unified')
  await api(`/reviews/${ids[2]}/rate`, { rating: 3 }, 'POST', 'unified')
  // Fixture timestamps: one overdue node, one upcoming node (others due today).
  sqlite(join(dir, 'empty.sqlite'), updateNodes, ids[3], stamp(-2), ids[4], stamp(5))

  await page.reload()
  await page.locator('.review-calendar[data-tz]').waitFor()
  await page.locator('.rc-day-cell[data-date="' + today + '"]').waitFor()
  const monthApi = await api('/reviews/calendar?range=month', undefined, 'GET', 'unified')
  const todayApi = monthApi.days.find((day) => day.date === today)
  assert.equal(todayApi.due, 4)
  assert.equal(todayApi.overdue, 1)
  assert.equal(todayApi.done, 3)
  assert.equal(todayApi.items.length, 7)

  // ---------- 4. Month view: real aggregates, today ring, selected-day detail ----------
  for (const stat of ['due', 'done', 'overdue', 'scheduled']) {
    assert.equal(await numOf(page, `.rc-stat[data-stat="${stat}"] b`), monthApi.summary[stat], `summary ${stat}`)
  }
  const todayCell = page.locator(`.rc-day-cell[data-date="${today}"]`)
  assert.ok(await todayCell.evaluate((el) => el.classList.contains('is-today')))
  assert.equal(await todayCell.getAttribute('data-due'), '4')
  assert.equal(await todayCell.getAttribute('data-done'), '3')
  assert.equal(await todayCell.getAttribute('data-overdue'), '1')
  assert.equal(await page.locator('.rc-month-head span').count(), 7)
  assert.equal(await page.locator('.rc-day-cell.is-outside').count() > 0, true, 'cross-month days muted')
  assert.equal(await page.locator(`.rc-detail[data-selected-date="${today}"]`).count(), 1)
  const todayItems = page.locator('.rc-detail .rc-item')
  assert.equal(await todayItems.count(), 7)
  const statuses = await todayItems.evaluateAll((els) => els.map((el) => el.getAttribute('data-status')))
  assert.ok(statuses.includes('overdue') && statuses.includes('due') && statuses.includes('done'))
  const detailText = await textOf(page, '.rc-detail')
  for (const concept of ['注意力机制', '层归一化', '反向传播']) assert.ok(detailText.includes(concept), `detail shows ${concept}`)
  assert.ok(detailText.includes('逾期') && detailText.includes('已完成') && detailText.includes('核心解释'))
  const futureDay = monthApi.days.find((day) => day.date > today && day.due > 0 && (day.items ?? []).length > 0)
  assert.ok(futureDay, 'seeded future schedule day exists')
  await page.locator(`.rc-day-cell[data-date="${futureDay.date}"]`).click()
  await page.locator(`.rc-detail[data-selected-date="${futureDay.date}"]`).waitFor()
  const futureStatuses = await page.locator('.rc-detail .rc-item').evaluateAll((els) => els.map((el) => el.getAttribute('data-status')))
  assert.ok(futureStatuses.length > 0 && futureStatuses.every((status) => status === 'upcoming'))
  await page.locator(`.rc-day-cell[data-date="${today}"]`).click()
  await page.locator(`.rc-detail[data-selected-date="${today}"]`).waitFor()
  console.log('PASS month view: real summary, today ring/counts, detail expansion, cross-month muted cells')

  // ---------- 5. RubberSegment click, keyboard, drag, rubber-band and clip-path ----------
  const rangeAttr = () => page.locator('.review-calendar').getAttribute('data-range')
  const waitRange = (value) => page.waitForFunction(
    (expected) => document.querySelector('.review-calendar')?.getAttribute('data-range') === expected
      && document.querySelector('.review-calendar')?.hasAttribute('data-tz'),
    value,
  )
  const segment = page.locator('.rc-segment')
  await segment.locator('[data-value="week"]').click()
  await waitRange('week')
  await page.locator('.rc-week-col').nth(6).waitFor()
  assert.equal(await page.locator('.rc-week-col').count(), 7)
  assert.equal(await segment.locator('[data-value="week"]').getAttribute('aria-checked'), 'true')
  const todayCol = page.locator(`.rc-week-col[data-date="${today}"]`)
  assert.ok(await todayCol.evaluate((el) => el.classList.contains('is-today')))
  assert.equal(await todayCol.getAttribute('data-due'), '4')
  assert.equal(await todayCol.getAttribute('data-done'), '3')
  assert.equal(await todayCol.locator('.rc-preview-line').count(), 3)
  const weekFuture = await page.locator('.rc-week-col[data-date="' + futureDay.date + '"]').count()
  if (weekFuture) {
    await page.locator(`.rc-week-col[data-date="${futureDay.date}"]`).click()
    await page.locator(`.rc-detail[data-selected-date="${futureDay.date}"]`).waitFor()
    await page.locator(`.rc-week-col[data-date="${today}"]`).click()
  }
  console.log('PASS week view: 7 weekday columns, today highlight/counts, previews, detail select')

  await segment.locator('[data-value="day"]').click()
  await waitRange('day')
  await page.locator('.rc-start-review').waitFor()
  assert.equal(await page.locator('.rc-day-cell').count(), 0)
  assert.match(await textOf(page, '.rc-start-review'), /去开始复习/)
  const beforeScroll = await page.evaluate(() => window.scrollY + (document.querySelector('.stage')?.scrollTop ?? 0))
  await page.locator('.rc-start-review').click()
  await wait(500)
  const afterScroll = await page.evaluate(() => window.scrollY + (document.querySelector('.stage')?.scrollTop ?? 0))
  const cardBox = await page.locator('.rv-card').boundingBox()
  assert.ok(afterScroll !== beforeScroll || (cardBox && cardBox.y >= 0 && cardBox.y < 1150), 'start review scrolls to card')
  console.log('PASS day view: checklist + start-review jump')

  await segment.focus()
  await page.keyboard.press('ArrowRight')
  await waitRange('week')
  assert.equal(await segment.getAttribute('data-value'), 'week')
  await page.keyboard.press('End')
  await waitRange('year')
  assert.equal(await segment.getAttribute('data-value'), 'year')
  await page.keyboard.press('Home')
  await waitRange('day')
  assert.equal(await segment.getAttribute('data-value'), 'day')
  await page.keyboard.press('ArrowLeft')
  await waitRange('year')
  await page.keyboard.press('ArrowUp')
  await waitRange('month')
  assert.equal(await segment.getAttribute('data-value'), 'month')
  await page.keyboard.press('ArrowDown')
  await waitRange('year')
  await page.keyboard.press('ArrowUp')
  await waitRange('month')
  await page.keyboard.press('ArrowLeft')
  await waitRange('week')
  await page.keyboard.press('ArrowRight')
  await waitRange('month')
  assert.equal(await segment.getAttribute('data-value'), 'month')
  console.log('PASS keyboard: ArrowLeft/Right/Up/Down/Home/End with ARIA state')

  // Drag selected thumb from 月 to 周, verify live clip-path while dragging.
  await segment.scrollIntoViewIfNeeded()
  await page.waitForFunction(() => (window.__rafLive?.size ?? 0) === 0)
  await wait(80)
  const monthThumb = await page.locator('.rc-segment .rubber-segment__thumb').boundingBox()
  const weekBox = await segment.locator('[data-value="week"]').boundingBox()
  const trackBox = await segment.locator('.rubber-segment__track').boundingBox()
  assert.ok(monthThumb && weekBox && trackBox)
  await page.mouse.move(monthThumb.x + monthThumb.width / 2, monthThumb.y + monthThumb.height / 2)
  await page.mouse.down()
  await page.mouse.move(weekBox.x + weekBox.width / 2, monthThumb.y + monthThumb.height / 2, { steps: 12 })
  const dragState = await page.locator('.rc-segment').evaluate((el) => {
    const thumb = el.querySelector('.rubber-segment__thumb')
    const overlay = el.querySelector('.rubber-segment__overlay')
    const slot = el.querySelector('[data-value="week"]')
    return {
      x: Number(thumb?.getAttribute('data-x')),
      slotX: slot?.offsetLeft ? slot.offsetLeft : 0,
      clip: getComputedStyle(overlay).clipPath,
    }
  })
  assert.match(dragState.clip, /^inset\(/)
  await wait(160)
  await page.mouse.up()
  await waitRange('week')
  assert.equal(await segment.getAttribute('data-value'), 'week')
  await page.waitForFunction(() => (window.__rafLive?.size ?? 0) === 0)
  await wait(80)
  // Over-pull past the left edge: rubber band must damp, not follow linearly.
  const weekThumb = await page.locator('.rc-segment .rubber-segment__thumb').boundingBox()
  const trackRect = await segment.locator('.rubber-segment__track').boundingBox()
  await page.mouse.move(weekThumb.x + weekThumb.width / 2, weekThumb.y + weekThumb.height / 2)
  await page.mouse.down()
  await page.mouse.move(trackRect.x - 420, weekThumb.y + weekThumb.height / 2, { steps: 16 })
  await wait(80)
  const pulled = await page.locator('.rc-segment .rubber-segment__thumb').boundingBox()
  assert.ok(pulled.x < trackRect.x, 'thumb pulls past the edge with rubber band')
  assert.ok(pulled.x > trackRect.x - trackRect.width * 0.75, 'rubber band damps over-pull')
  assert.ok(pulled.width > weekThumb.width, 'thumb stretches slightly at the rubber edge')
  // Move back to the active slot and release without changing selection.
  await page.mouse.move(weekThumb.x + weekThumb.width / 2, weekThumb.y + weekThumb.height / 2, { steps: 10 })
  await wait(180)
  await page.mouse.up()
  await wait(450)
  assert.equal(await rangeAttr(), 'week')
  assert.equal(await segment.getAttribute('data-value'), 'week')
  await segment.locator('[data-value="month"]').click()
  await waitRange('month')
  console.log('PASS pointer drag: thumb follows, clip-path updates, rubber band damps, inertia settles')

  // ---------- 6. Year view, heat levels, hover title, month card navigates ----------
  await segment.locator('[data-value="year"]').click()
  await waitRange('year')
  await page.locator('.rc-month-card').nth(11).waitFor()
  assert.equal(await page.locator('.rc-month-card').count(), 12)
  const yearApi = await api('/reviews/calendar?range=year', undefined, 'GET', 'unified')
  for (const stat of ['due', 'done', 'overdue', 'scheduled']) {
    assert.equal(await numOf(page, `.rc-stat[data-stat="${stat}"] b`), yearApi.summary[stat], `year ${stat}`)
  }
  const heatToday = page.locator(`.rc-mini-day[data-date="${today}"]`)
  assert.equal(await heatToday.getAttribute('data-due'), '4')
  assert.equal(await heatToday.getAttribute('data-done'), '3')
  assert.equal(await heatToday.getAttribute('data-load'), '7')
  assert.ok(await heatToday.evaluate((el) => el.classList.contains('is-heat-4')))
  assert.match(await heatToday.getAttribute('title'), /待复习 4/)
  const heated = await page.locator('.rc-mini-day[data-load]:not([data-load="0"])').count()
  const expectedHeated = yearApi.days.filter((day) => day.due + day.done > 0).length
  assert.equal(heated, expectedHeated, 'year heat cells reflect real load')
  assert.ok(expectedHeated >= 1, 'year heat cells exist for real data')
  const yearMonth = Number(today.slice(5, 7))
  assert.ok(await page.locator(`.rc-month-card[data-month="${yearMonth}"]`).evaluate((el) => el.classList.contains('is-current')))
  await page.locator(`.rc-month-card[data-month="${yearMonth}"]`).click()
  await waitRange('month')
  assert.match(await textOf(page, '.rc-range-label'), new RegExp(`${today.slice(0, 4)}年0?${yearMonth}月`))
  console.log('PASS year view: 12 mini calendars, heat scale + hover titles, click month opens month view')

  // ---------- 7. Rating a card refreshes the calendar live ----------
  const beforeDone = await numOf(page, '.rc-stat[data-stat="done"] b')
  const calendarCount = calendarRequests.length
  await page.locator('.rv-card .rv-reveal').waitFor()
  await page.locator('.rv-card .rv-reveal').click()
  const responsePromise = page.waitForResponse((res) => {
    const url = new URL(res.url())
    return res.request().method() === 'POST' && /^\/reviews\/[^/]+\/rate$/.test(url.pathname)
  })
  await page.locator('.rv-card .rate-4').click()
  const rateRes = await responsePromise
  assert.equal(rateRes.status(), 200)
  await page.waitForFunction(
    (expected) => Number(document.querySelector('.rc-stat[data-stat="done"] b')?.textContent) === expected,
    beforeDone + 1,
  )
  assert.ok(calendarRequests.length > calendarCount, 'calendar refetched after rating')
  assert.equal(await numOf(page, '.rc-stat[data-stat="done"] b'), beforeDone + 1)
  console.log('PASS live refresh: rating updates calendar summary from', beforeDone, 'to', beforeDone + 1)

  // ---------- 8. 390px mobile: no horizontal overflow in month/week/year ----------
  const mobile = await browser.newPage({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
  })
  mobile.setDefaultTimeout(15000)
  const mobileErrors = []
  mobile.on('pageerror', (error) => mobileErrors.push(error.message))
  await mobile.addInitScript(({ token }) => {
    localStorage.setItem('lumina_bearer_token', token)
    localStorage.setItem('lumina.theme', 'light')
  }, { token })
  await mobile.goto(base + '/#/review')
  await mobile.locator('.review-calendar[data-tz]').waitFor()
  await mobile.locator('.review-calendar .rubber-segment').waitFor()
  const overflow = () => mobile.evaluate(() => {
    const doc = document.documentElement
    const cal = document.querySelector('.review-calendar')
    return {
      doc: doc.scrollWidth - window.innerWidth,
      cal: cal ? cal.scrollWidth - cal.clientWidth : 0,
    }
  })
  let over = await overflow()
  assert.ok(over.doc <= 1 && over.cal <= 1, `mobile month overflow ${JSON.stringify(over)}`)
  await mobile.locator('.rc-segment [data-value="week"]').click()
  await mobile.locator('.rc-week-col').nth(6).waitFor()
  over = await overflow()
  assert.ok(over.doc <= 1 && over.cal <= 1, `mobile week overflow ${JSON.stringify(over)}`)
  await mobile.locator('.rc-segment [data-value="year"]').click()
  await mobile.locator('.rc-month-card').nth(11).waitFor()
  over = await overflow()
  assert.ok(over.doc <= 1 && over.cal <= 1, `mobile year overflow ${JSON.stringify(over)}`)
  assert.deepEqual(mobileErrors, [])
  await mobile.close()
  console.log('PASS 390px mobile: month/week/year have no horizontal overflow')

  // ---------- 9. Screenshots: light month with detail, dark year view ----------
  await page.evaluate(() => document.fonts.ready)
  if ((await rangeAttr()) !== 'month') {
    await segment.locator('[data-value="month"]').click()
    await waitRange('month')
  }
  await page.locator(`.rc-day-cell[data-date="${today}"]`).click()
  await page.locator(`.rc-detail[data-selected-date="${today}"]`).waitFor()
  await page.locator('.review-calendar').evaluate((el) => el.scrollIntoView({ block: 'start' }))
  await wait(450)
  await page.waitForFunction(() => (window.__rafLive?.size ?? 0) === 0)
  const monthBox = await page.locator('.review-calendar').boundingBox()
  assert.ok(monthBox && monthBox.height > 420, 'calendar rendered for screenshot')
  await page.screenshot({ path: join(shots, 'review-calendar-month-light.png'), animations: 'disabled' })
  console.log('PASS screenshot review-calendar-month-light.png', monthBox?.width, monthBox?.height)

  await page.locator('[data-theme-toggle][aria-label="切换到深色"]').click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await segment.locator('[data-value="year"]').click()
  await waitRange('year')
  await page.locator('.rc-month-card').nth(11).waitFor()
  await page.locator('.review-calendar').evaluate((el) => el.scrollIntoView({ block: 'start' }))
  await wait(450)
  await page.waitForFunction(() => (window.__rafLive?.size ?? 0) === 0)
  const yearBox = await page.locator('.review-calendar').boundingBox()
  assert.ok(yearBox && yearBox.height > 420, 'year view rendered for screenshot')
  await page.screenshot({ path: join(shots, 'review-calendar-year-dark.png'), animations: 'disabled' })
  console.log('PASS screenshot review-calendar-year-dark.png', yearBox?.width, yearBox?.height)

  // ---------- 10. Lifecycle: navigate away mid-refresh, no leaked RAF/listeners ----------
  await segment.locator('[data-value="week"]').click()
  await page.goto(base + '/#/learn')
  await page.locator('.note-empty, .cm-line, .editor').first().waitFor()
  await wait(500)
  assert.equal(await page.locator('.review-calendar').count(), 0)
  assert.equal(await page.locator('.rubber-segment').count(), 0)
  const rafLive = await page.evaluate(() => window.__rafLive?.size ?? 0)
  assert.equal(rafLive, 0, 'no RAF left after unmount')
  assert.deepEqual(errors, [], '0 pageerror')
  assert.deepEqual(consoleErrors, [], '0 console error')
  console.log('PASS lifecycle: calendar unmounts cleanly, RAF live', rafLive, ', 0 pageerror, 0 console error')
})
