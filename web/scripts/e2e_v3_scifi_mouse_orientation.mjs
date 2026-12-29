// Real Chrome E2E: prove pointer interaction focus follows the real mouse on all 10 sci-fi backgrounds.
// Uses the built frontend, Playwright fake clock + deterministic remounts so each stimulus is compared
// against an identical background frame; then asserts the pixel-diff energy centroid sits on the same
// side as the mouse for top/bottom and left/right targets.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const VIEWPORT = { width: 1280, height: 800 }
const POS = { top: 0.15, bottom: 0.85, left: 0.15, right: 0.85, mid: 0.5 }
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// warmup = virtual ms to finish engine intro; wait = virtual ms for the pointer response to develop.
// click mode moves the pointer in BOTH baseline and stimulus runs, then clicks only in the stimulus run,
// so the diff isolates the click response instead of global camera parallax.
const ENGINES = [
  { id: 'quantum-glitch', name: 'LetterGlitch', mode: 'move', warmup: 2400, wait: 700, constantRandom: true },
  { id: 'faulty-terminal', name: 'FaultyTerminal', mode: 'move', warmup: 2400, wait: 300, farLimit: 0.15, margin: 0.45 },
  { id: 'gravity-dots', name: 'DotField', mode: 'move', warmup: 2600, wait: 800, theme: 'dark' },
  { id: 'gravity-contour', name: 'Topography', mode: 'click', warmup: 3000, settle: 1300, wait: 100 },
  { id: 'aurora-waves', name: 'GradientWaves', mode: 'click', warmup: 2800, settle: 1500, wait: 250, topPos: 0.30 },
  { id: 'ghost-fibers', name: 'GhostFibers', mode: 'click', warmup: 2800, settle: 1300, wait: 250, floor: 64 },
  { id: 'dimension-waves', name: 'ShapeWaves', mode: 'wiggle', warmup: 2400, wait: 180 },
  { id: 'harmonic-waves', name: 'PatternWaves', mode: 'click', warmup: 2400, settle: 600, wait: 260 },
  { id: 'hyper-slats', name: 'MicroSlats', mode: 'click', warmup: 2200, settle: 500, wait: 320 },
  { id: 'nebula-ascii', name: 'GradientASCII', mode: 'click', warmup: 2800, settle: 80, wait: 320 },
]

const HIDE_UI_CSS = `
html, body { background: #FAF9F5 !important; }
body { visibility: hidden !important; }
[data-scifi-layer], [data-scifi-layer] * { visibility: visible !important; }
[data-scifi-veil] { display: none !important; }
`

function decodePng(buffer) {
  assert.ok(buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'not a PNG')
  let pos = 8
  let width = 0
  let height = 0
  let colorType = 0
  const idat = []
  while (pos < buffer.length) {
    const length = buffer.readUInt32BE(pos)
    const type = buffer.toString('ascii', pos + 4, pos + 8)
    const data = buffer.subarray(pos + 8, pos + 8 + length)
    pos += 12 + length
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      assert.equal(data[8], 8)
      colorType = data[9]
      assert.ok(colorType === 2 || colorType === 6, `unsupported PNG color type ${colorType}`)
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const raw = inflateSync(Buffer.concat(idat))
  const out = Buffer.alloc(width * height * bpp)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const cur = Buffer.alloc(stride)
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0
      const b = prev[x]
      const c = x >= bpp ? prev[x - bpp] : 0
      let value = row[x]
      if (filter === 1) value = (value + a) & 255
      else if (filter === 2) value = (value + b) & 255
      else if (filter === 3) value = (value + ((a + b) >> 1)) & 255
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        value = (value + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
      }
      cur[x] = value
    }
    cur.copy(out, y * stride)
    prev = cur
  }
  return { width, height, bpp, data: out }
}

function analyzeDiff(before, after, target, floor = 8) {
  const { width, height, bpp } = before
  assert.equal(after.width, width)
  assert.equal(after.height, height)
  let total = 0
  let sx = 0
  let sy = 0
  let top = 0
  let bottom = 0
  let left = 0
  let right = 0
  let far = 0
  let changed = 0
  const midX = width / 2
  const midY = height / 2
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * bpp
      const d = Math.abs(before.data[i] - after.data[i]) +
        Math.abs(before.data[i + 1] - after.data[i + 1]) +
        Math.abs(before.data[i + 2] - after.data[i + 2])
      if (d < floor) continue
      total += d
      sx += d * x
      sy += d * y
      changed += 1
      if (y < midY) top += d
      else bottom += d
      if (x < midX) left += d
      else right += d
      // Far band on the side opposite the pointer must stay still (proves background cancellation).
      if (target.label === 'top' && y > height * 0.75) far += d
      if (target.label === 'bottom' && y < height * 0.25) far += d
      if (target.label === 'left' && x > width * 0.75) far += d
      if (target.label === 'right' && x < width * 0.25) far += d
    }
  }
  assert.ok(total > 0, 'pointer stimulus produced no visible canvas change')
  return {
    total,
    changed,
    cx: sx / total / width,
    cy: sy / total / height,
    topShare: top / total,
    bottomShare: bottom / total,
    leftShare: left / total,
    rightShare: right / total,
    farShare: far / total,
  }
}

function seededRandomInit() {
  // Deterministic RNG: resets at every animation frame with a frame-derived seed so a pointer
  // response that consumes extra random numbers inside its frame cannot shift the background's
  // ambient animation stream in later frames.
  let base = 0x9e3779b9
  let frame = 0
  let state = base
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
  window.__randomMode = 'stream'
  Math.random = () => (window.__randomMode === 'constant' ? 0.5 : next())
  const original = window.requestAnimationFrame.bind(window)
  window.requestAnimationFrame = (callback) => original((timestamp) => {
    frame += 1
    state = (Math.imul(base ^ (frame * 0x9e3779b1), 2654435761) + 0x85ebca6b) >>> 0
    callback(timestamp)
  })
  window.__resetRandom = () => {
    base = 0x9e3779b9
    frame = 0
    state = base
  }
}

async function waitForMount(page, skinId, present) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const ok = await page.evaluate(({ id, want }) => {
      const layer = document.querySelector(`[data-scifi-layer][data-scifi-skin="${id}"]`)
      if (!want) return !document.querySelector('[data-scifi-layer]')
      const bg = layer?.querySelector('.scifi-bg-root')
      const canvas = layer?.querySelector('canvas')
      return !!layer && !!bg && bg.dataset.fallback === 'false' && !!canvas && canvas.width > 0
    }, { id: skinId, want: present })
    if (ok) return
    await wait(25)
  }
  throw new Error(`skin ${skinId} ${present ? 'mount' : 'unmount'} timeout`)
}

async function setSkin(page, skinId, theme) {
  await page.evaluate(({ id, theme }) => {
    localStorage.setItem('lumina.theme', theme)
    localStorage.setItem('attention_skin_v1:unified', JSON.stringify({ skinId: id, overlay: 0, blur: 0 }))
    localStorage.setItem('attention.settings.v1:unified', JSON.stringify({
      skinScopes: { index: true, learn: false, graph: false, today: false, review: false },
    }))
    window.dispatchEvent(new CustomEvent('attention:skin-changed'))
  }, { id: skinId, theme })
}

async function screenshotPixels(page) {
  return decodePng(await page.screenshot({ type: 'png' }))
}

async function captureDeterministic(page, engine, target, stimulus) {
  const theme = engine.theme || 'light'
  await setSkin(page, 'default', theme)
  await waitForMount(page, 'default', false)
  await page.mouse.move(1, 1)
  await page.evaluate((constant) => {
    if (window.__resetRandom) window.__resetRandom()
    window.__randomMode = constant ? 'constant' : 'stream'
  }, Boolean(engine.constantRandom))
  await setSkin(page, engine.id, theme)
  await waitForMount(page, engine.id, true)
  await page.clock.runFor(engine.warmup)
  const x = target.x
  const y = target.y
  if (engine.mode === 'click') {
    await page.mouse.move(x, y)
    await page.clock.runFor(engine.settle)
    if (stimulus) {
      await page.mouse.down()
      await page.mouse.up()
    }
    await page.clock.runFor(engine.wait)
  } else if (engine.mode === 'move') {
    if (stimulus) await page.mouse.move(x, y)
    await page.clock.runFor(engine.wait)
  } else {
    if (stimulus) {
      await page.mouse.move(x, y)
      for (let step = 1; step <= 4; step++) {
        await page.mouse.move(x + (step % 2 ? 14 : -14), y + (step % 3 ? 10 : -10))
      }
    }
    await page.clock.runFor(engine.wait)
  }
  return screenshotPixels(page)
}

const HEATMAP_SHOTS = join(root, '.orch/runs/run-attention-v106-bg-mouse/screenshots')
const PYTHON = join(root, '.venv/bin/python')
const SEED = String.raw`
import json, sqlite3, sys
from datetime import date, timedelta
db, uid, today, offsets_raw, year = sys.argv[1:6]
start = date.fromisoformat(today)
conn = sqlite3.connect(db, timeout=15)
conn.execute("PRAGMA foreign_keys=ON")
for offset in json.loads(offsets_raw):
    day = (start - timedelta(days=offset)).isoformat()
    if not day.startswith(year):
        continue
    focus = (3600, 900, 1800, 2700, 3600)[offset % 5]
    checked = f"{day}T04:00:00.000000Z" if offset % 3 == 0 else None
    conn.execute("INSERT INTO study_days(user_id,local_day,tz,mode,items_json,focus_sec,checked_at)"
                 " VALUES (?,?,?,?,?,?,?)", (uid, day, "Asia/Shanghai", "gentle", "[]", focus, checked))
conn.commit()
`

function addDays(iso, delta) {
  const date = new Date(iso + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() + delta)
  return date.toISOString().slice(0, 10)
}

async function measureHeatmap(page) {
  return page.evaluate(() => {
    const heat = document.querySelector('.activity-heatmap')
    const months = [...document.querySelectorAll('.hm-months span')]
    const weekdays = [...document.querySelectorAll('.hm-weekdays span')]
    const cells = [...document.querySelectorAll('.hm-cell')]
    const scroll = document.querySelector('.hm-scroll')
    const heatBox = heat.getBoundingClientRect()
    const rect = (el) => {
      const box = el.getBoundingClientRect()
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height, cx: (box.left + box.right) / 2, cy: (box.top + box.bottom) / 2 }
    }
    const colOf = (el) => Number(getComputedStyle(el).gridColumnStart)
    const rowOf = (el) => Number(getComputedStyle(el).gridRowStart)
    const firstInCol = (col) => cells.filter((cell) => colOf(cell) === col).sort((a, b) => rowOf(a) - rowOf(b))[0]
    const firstInRow = (row) => cells.filter((cell) => rowOf(cell) === row).sort((a, b) => colOf(a) - colOf(b))[0]
    const jan = months.find((el) => el.textContent === '1月')
    const dec = months.find((el) => el.textContent === '12月')
    const legend = document.querySelector('.hm-legend').getBoundingClientRect()
    const cellBoxes = cells.map(rect)
    const pageEl = document.querySelector('.study-page')
    return {
      year: heat.dataset.year,
      total: document.querySelector('[data-testid="heatmap-total"]')?.textContent,
      cells: cells.length,
      nonzero: cells.filter((cell) => cell.dataset.count !== '0').length,
      pads: document.querySelectorAll('.hm-pad').length,
      monthCount: months.length,
      months: months.map((el) => el.textContent),
      weekdays: weekdays.map((el) => ({ text: el.textContent, row: rowOf(el), box: rect(el) })),
      weekdayRows: weekdays.map((el) => [el.textContent, rowOf(el), firstInRow(rowOf(el)) ? rowOf(firstInRow(rowOf(el))) : null]),
      weekdayCenters: weekdays.map((el) => ({ text: el.textContent, diff: Math.abs(rect(el).cy - rect(firstInRow(rowOf(el))).cy) })),
      jan: { labelLeft: rect(jan).left, cellLeft: rect(firstInCol(colOf(jan))).left, label: rect(jan), cell: rect(firstInCol(colOf(jan))) },
      dec: { labelLeft: rect(dec).left, cellLeft: rect(firstInCol(colOf(dec))).left, label: rect(dec), cell: rect(firstInCol(colOf(dec))) },
      squareDeviation: Math.max(...cellBoxes.map((box) => Math.abs(box.width - box.height))),
      gridLeft: Math.min(...cellBoxes.map((box) => box.left)),
      gridRight: Math.max(...cellBoxes.map((box) => box.right)),
      legendRight: legend.right,
      heatLeft: heatBox.left,
      heatRight: heatBox.right,
      scroll: { sw: scroll.scrollWidth, cw: scroll.clientWidth, overflowX: getComputedStyle(scroll).overflowX },
      doc: { sw: document.documentElement.scrollWidth, body: document.body.scrollWidth, iw: innerWidth },
      page: { sw: pageEl.scrollWidth, cw: pageEl.clientWidth },
    }
  })
}

function assertHeatmapMetrics(info, { label, mobile }) {
  assert.equal(info.year, '2026', `${label}: expected 2026 heatmap, got ${info.year}`)
  assert.equal(info.cells, 365, `${label}: 2026 heatmap must render 365 cells`)
  assert.equal(info.monthCount, 12, `${label}: 12 month labels`)
  assert.deepEqual(info.months, ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'])
  assert.deepEqual(info.weekdays.map((day) => day.row), [2, 4, 6], `${label}: weekday labels sit on grid rows 1/3/5`)
  assert.ok(Number(info.total) > 0 && info.nonzero > 0, `${label}: seeded activity should light cells`)
  assert.ok(info.pads >= 6, `${label}: leading/trailing transparent placeholder cells exist`)
  const monthGap = (item) => Math.abs(item.labelLeft - item.cellLeft)
  assert.ok(monthGap(info.jan) <= 1.5, `${label}: 1月 label left ${info.jan.labelLeft} vs col ${info.jan.cellLeft}`)
  assert.ok(monthGap(info.dec) <= 1.5, `${label}: 12月 label left ${info.dec.labelLeft} vs col ${info.dec.cellLeft}`)
  for (const day of info.weekdayCenters) {
    assert.ok(day.diff <= 1.5, `${label}: weekday ${day.text} vertical center off by ${day.diff}`)
  }
  assert.ok(info.squareDeviation <= 1, `${label}: cells must be square, deviation ${info.squareDeviation}`)
  if (mobile) {
    assert.ok(info.doc.sw <= info.doc.iw && info.doc.body <= info.doc.iw, `${label}: page must not overflow horizontally`)
    assert.ok(info.page.sw <= info.page.cw, `${label}: study page must not overflow horizontally`)
    assert.ok(info.heatLeft >= 0 && info.heatRight <= info.doc.iw, `${label}: heatmap card fits viewport`)
    assert.equal(info.scroll.overflowX, 'auto', `${label}: heatmap scrolls internally`)
    assert.ok(info.scroll.sw > info.scroll.cw, `${label}: calendar overflows its own scroll container`)
  } else {
    const edgeGap = Math.abs(info.legendRight - info.gridRight)
    assert.ok(edgeGap <= 4, `${label}: heatmap right edge ${info.gridRight} vs legend ${info.legendRight} diff ${edgeGap}`)
    assert.ok(info.gridRight > info.legendRight - 8, `${label}: no large right-side void`)
  }
}

async function verifyHeatmap(browser, base, token, dir) {
  await mkdir(HEATMAP_SHOTS, { recursive: true })
  const apiRes = await fetch(base + '/v3/study/activity', { headers: { Authorization: 'Bearer ' + token } })
  assert.ok(apiRes.ok, 'activity probe failed')
  const initial = await apiRes.json()
  const today = initial.today
  const year = String(initial.year)
  assert.equal(year, '2026', 'expected current year 2026 for heatmap alignment evidence')
  const offsets = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 18, 21, 25, 30, 36, 42, 50, 60, 70, 80, 95, 110, 125, 140, 160, 180, 200, 220, 240, 260, 280, 300]
    .filter((offset) => addDays(today, -offset).slice(0, 4) === year)
  execFileSync(PYTHON, ['-c', SEED, join(dir, 'empty.sqlite'), 'unified', today, JSON.stringify(offsets), year], {
    cwd: root, encoding: 'utf8',
  })
  for (const run of [
    { label: 'heatmap desktop light 1440x900', theme: 'light', width: 1440, height: 900, shot: true },
    { label: 'heatmap desktop dark 1440x900', theme: 'dark', width: 1440, height: 900, shot: true },
    { label: 'heatmap mobile light 390x844', theme: 'light', width: 390, height: 844, shot: false },
  ]) {
    const context = await browser.newContext({
      viewport: { width: run.width, height: run.height }, deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: run.theme,
    })
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()) })
    await page.addInitScript(({ token, theme }) => {
      localStorage.setItem('lumina_bearer_token', token)
      localStorage.setItem('lumina.theme', theme)
    }, { token, theme: run.theme })
    await page.goto(base + '/#/today')
    await page.locator('.activity-heatmap[data-ready="true"]').waitFor()
    await page.waitForFunction(() => {
      const total = document.querySelector('[data-testid="heatmap-total"]')?.textContent
      return Boolean(total) && total !== '—'
    })
    await page.evaluate(() => document.fonts.ready)
    await wait(150)
    const info = await measureHeatmap(page)
    assertHeatmapMetrics(info, { label: run.label, mobile: run.width < 768 })
    if (run.shot) {
      await page.locator('.activity-heatmap').scrollIntoViewIfNeeded()
      await page.mouse.move(4, 4)
      await wait(80)
      const file = join(HEATMAP_SHOTS, `heatmap-aligned-${run.theme}.png`)
      await page.locator('.activity-heatmap').screenshot({ path: file, animations: 'disabled' })
      console.log(`SHOT ${run.label}: ${file}`)
    }
    assert.deepEqual(errors, [], `${run.label} errors: ${errors.join(' | ')}`)
    console.log(`PASS ${run.label} ` + JSON.stringify({
      total: info.total, nonzero: info.nonzero, pads: info.pads,
      janGap: Number(Math.abs(info.jan.labelLeft - info.jan.cellLeft).toFixed(2)),
      decGap: Number(Math.abs(info.dec.labelLeft - info.dec.cellLeft).toFixed(2)),
      weekdayGaps: info.weekdayCenters.map((day) => Number(day.diff.toFixed(2))),
      edgeGap: Number(Math.abs(info.legendRight - info.gridRight).toFixed(2)),
      squareDeviation: Number(info.squareDeviation.toFixed(2)),
      scroll: info.scroll, doc: info.doc,
    }))
    await context.close()
  }
}

async function main() {
  await withServer(async ({ browser, base, token, dir }) => {
    const context = await browser.newContext({
      viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: 'light',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    const pageErrors = []
    const consoleErrors = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
    await page.addInitScript((value) => {
      if (!localStorage.getItem('lumina_bearer_token')) localStorage.setItem('lumina_bearer_token', value)
      localStorage.setItem('lumina.theme', 'light')
      localStorage.setItem('attention_skin_v1:unified', JSON.stringify({ skinId: 'default', overlay: 0, blur: 0 }))
      localStorage.setItem('attention.settings.v1:unified', JSON.stringify({
        skinScopes: { index: true, learn: false, graph: false, today: false, review: false },
      }))
    }, token)
    await page.addInitScript(seededRandomInit)
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
    await page.goto(base + '/#/index', { waitUntil: 'networkidle' })
    await page.waitForFunction(() => Boolean(document.querySelector('#root')))

    // Preload every lazy engine chunk with the real clock so paused-clock remounts are synchronous.
    for (const engine of ENGINES) {
      await setSkin(page, engine.id, engine.theme || 'light')
      await waitForMount(page, engine.id, true)
      await wait(120)
      await setSkin(page, 'default', engine.theme || 'light')
      await waitForMount(page, 'default', false)
    }
    await page.clock.pauseAt(new Date('2026-01-01T00:10:00Z'))
    await page.addStyleTag({ content: HIDE_UI_CSS })

    const W = VIEWPORT.width
    const H = VIEWPORT.height
    const report = []
    for (const engine of ENGINES) {
      const targets = [
        { label: 'top', x: W * POS.mid, y: H * (engine.topPos || POS.top) },
        { label: 'bottom', x: W * POS.mid, y: H * POS.bottom },
        { label: 'left', x: W * POS.left, y: H * POS.mid },
        { label: 'right', x: W * POS.right, y: H * POS.mid },
      ]
      const results = {}
      for (const target of targets) {
        const before = await captureDeterministic(page, engine, target, false)
        const after = await captureDeterministic(page, engine, target, true)
        const metrics = analyzeDiff(before, after, target, engine.floor || 8)
        results[target.label] = metrics
        console.log(`METRIC ${engine.name} ${target.label} ` + JSON.stringify({
          cx: Number(metrics.cx.toFixed(3)), cy: Number(metrics.cy.toFixed(3)),
          top: Number(metrics.topShare.toFixed(3)), bottom: Number(metrics.bottomShare.toFixed(3)),
          left: Number(metrics.leftShare.toFixed(3)), right: Number(metrics.rightShare.toFixed(3)),
          far: Number(metrics.farShare.toFixed(3)), pixels: metrics.changed,
        }))
      }
      const margin = engine.margin || 0.42
      const farLimit = engine.farLimit || 0.08
      assert.ok(results.top.cy < margin, `${engine.name}: top response centroid y=${results.top.cy.toFixed(3)} not in top region`)
      assert.ok(results.top.topShare > results.top.bottomShare, `${engine.name}: top response must favor top half`)
      assert.ok(results.bottom.cy > 1 - margin, `${engine.name}: bottom response centroid y=${results.bottom.cy.toFixed(3)} not in bottom region`)
      assert.ok(results.bottom.bottomShare > results.bottom.topShare, `${engine.name}: bottom response must favor bottom half`)
      assert.ok(results.left.cx < margin, `${engine.name}: left response centroid x=${results.left.cx.toFixed(3)} not in left region`)
      assert.ok(results.left.leftShare > results.left.rightShare, `${engine.name}: left response must favor left half`)
      assert.ok(results.right.cx > 1 - margin, `${engine.name}: right response centroid x=${results.right.cx.toFixed(3)} not in right region`)
      assert.ok(results.right.rightShare > results.right.leftShare, `${engine.name}: right response must favor right half`)
      for (const target of targets) {
        assert.ok(results[target.label].farShare < farLimit,
          `${engine.name} ${target.label}: far band moved (${results[target.label].farShare.toFixed(3)}), beyond engine limit ${farLimit}`)
      }
      report.push({ id: engine.id, name: engine.name, mode: engine.mode, results })
      console.log(`PASS ${engine.name} (${engine.id}) pointer orientation follows mouse on both axes`)
    }
    assert.deepEqual(pageErrors, [], `pageerror: ${pageErrors.join(' | ')}`)
    assert.deepEqual(consoleErrors, [], `console.error: ${consoleErrors.join(' | ')}`)
    console.log('SCIFI_MOUSE_ORIENTATION_REPORT ' + JSON.stringify(report))
    await context.close()
    await verifyHeatmap(browser, base, token, dir)
    console.log('SCIFI_MOUSE_ORIENTATION_E2E_OK')
  }, null, { localOnly: true })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
