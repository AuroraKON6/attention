// v1.3.0 reader windowing benchmark: runtime-generated docs on real Chrome, no committed binaries.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { chromium } from 'playwright-core'
import { webDir, watch } from './e2e_v12_cold.mjs'

const argv = process.argv.slice(2)
const arg = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback }
const scenarioArg = arg('--scenario', 'all')
const runs = Math.max(1, Number(arg('--runs', '3')) || 3)
const outputPath = arg('--output', '')
const distDir = arg('--dist', join(webDir, 'dist'))
const assertLimits = !argv.includes('--no-assert')
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.mp4': 'video/mp4', '.wasm': 'application/wasm', '.woff2': 'font/woff2' }
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#e7ecef"/><circle cx="320" cy="180" r="90" fill="#6c8cff" opacity=".7"/><text x="320" y="330" text-anchor="middle" font-size="22" fill="#223">bench figure</text></svg>'
const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
async function launchBenchChrome() {
  const options = { headless: true, args: ['--enable-unsafe-swiftshader', '--force-color-profile=srgb', '--js-flags=--expose-gc', '--enable-precise-memory-info', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] }
  return existsSync(CHROME) ? chromium.launch({ ...options, executablePath: CHROME }) : chromium.launch({ ...options, channel: 'chrome' })
}

function send(res, status, body, headers = {}) {
  if (body === undefined || body === null || Buffer.isBuffer(body) || typeof body === 'string') { res.writeHead(status, headers); res.end(body ?? undefined); return }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(body))
}
async function rawBody(req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks) }

function generateScenarios() {
  const article = Array.from({ length: 1000 }, (_, i) => ({
    node_id: 'a' + i, ordinal: i, kind: i % 20 === 0 ? 'heading' : 'paragraph', level: i % 20 === 0 ? 2 : undefined,
    body: i % 20 === 0 ? `第 ${i} 节 · 长文窗口化基准` : `第 ${i} 段正文：仅挂载视口附近的页面，滚动保持稳定与可读。`,
    locator: { type: 'article', block_id: `ab_${i}` },
  }))
  const ppt = []
  for (let page = 1; page <= 300; page++) {
    for (let k = 0; k < 3; k++) {
      const i = ppt.length
      ppt.push({ node_id: 'p' + i, ordinal: i, kind: k === 0 ? 'heading' : 'paragraph', level: k === 0 ? 2 : undefined, page,
        body: k === 0 ? `幻灯片 ${page} 标题` : `幻灯片 ${page} 要点 ${k}`, locator: { type: 'article', block_id: `pb_${i}`, page } })
    }
  }
  const images = Array.from({ length: 100 }, (_, i) => ({
    node_id: 'im' + i, ordinal: i, kind: 'image', image_id: 'img_' + i, alt: `图片 ${i}`, body: `图片 ${i}`,
    locator: { type: 'article', block_id: `ib_${i}` },
  }))
  const mk = (source_id, title, origin, units) => ({ source_id, title, origin, units, reader_rev: 1, resume: null, snapshot_hash: 'bench_' + source_id })
  return new Map([
    ['src_article1000', mk('src_article1000', '1000 段正文基准', 'imported', article)],
    ['src_ppt300', mk('src_ppt300', '300 页 PPT 基准', 'pptx', ppt)],
    ['src_images100', mk('src_images100', '100 张图片基准', 'image', images)],
  ])
}
function detailOf(src) {
  return { source_id: src.source_id, kind: 'article', title: src.title, url: null, origin: src.origin, ownership: 'private', compiled: true,
    unit_count: src.units.length, snapshot_hash: src.snapshot_hash, reader_rev: src.reader_rev, resume: src.resume,
    capabilities: { text_layer: true, timeline: false, seek: false, attach_image: true } }
}
function summaryOf(src) {
  return { source_id: src.source_id, kind: 'article', title: src.title, url: null, origin: src.origin, compiled: true, unit_count: src.units.length, ownership: 'private' }
}
function pageUnits(units, query) {
  let rows = [...units].sort((a, b) => a.ordinal - b.ordinal || a.node_id.localeCompare(b.node_id))
  if (query.around) {
    const index = rows.findIndex((unit) => unit.node_id === query.around)
    if (index < 0) return null
    rows = rows.slice(Math.max(0, index - Math.floor((Number(query.limit) || 100) / 2)))
  }
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50))
  if (query.cursor) { const after = JSON.parse(Buffer.from(query.cursor, 'base64url').toString()); rows = rows.filter((unit) => unit.ordinal > after[0] || (unit.ordinal === after[0] && unit.node_id > after[1])) }
  const items = rows.slice(0, limit); const last = items[items.length - 1]
  return { items, next_cursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.ordinal, last.node_id])).toString('base64url') : null }
}

async function startBenchServer() {
  const sources = generateScenarios()
  const state = { ink: new Map(), annotations: [], resumeCalls: 0, unitCalls: [] }
  state.reset = () => { state.ink.clear(); state.annotations.length = 0; state.resumeCalls = 0; state.unitCalls.length = 0; for (const src of sources.values()) { src.reader_rev = 1; src.resume = null } }
  async function api(req, res, url, method) {
    const path = decodeURIComponent(url.pathname), query = Object.fromEntries(url.searchParams.entries())
    if (method === 'GET' && path === '/me') return send(res, 200, { user_id: 'bench_user', email: 'bench@example.com', display_name: 'Bench', plan: 'pro', plan_until: null, quota_month: '2026-12', voice_limit_sec: 3600, voice_used_sec: 0, ai_unlimited: false, ai_used: 0, ai_limit: 100, ai_day: '2026-12-25', storage_bytes: 5000, storage_limit_bytes: 1073741824, avatar: { vrm_url: '', voice_id: '', persona: { name: '小禾', style: '温暖清晰' } } })
    if (method === 'GET' && path === '/v3/entitlements') return send(res, 200, { plan: 'pro', plan_until: null, storage_bytes: 5000, storage_limit_bytes: 1073741824, ai_used: 0, ai_limit: 100, ai_day: '2026-12-25', ai_unlimited: false, features: { multiple_sources: true, deep_model: true } })
    if (method === 'GET' && (path === '/v3/ai/capabilities' || path === '/v3/studio/capabilities')) return send(res, 200, { configured: false, provider: 'local', chat_model: null, vision_enabled: false, tts_enabled: false, embedding_enabled: false })
    if (method === 'GET' && path === '/v3/sources') return send(res, 200, { items: [...sources.values()].map(summaryOf), next_cursor: null })
    const unitsMatch = path.match(/^\/v3\/sources\/([^/]+)\/units$/)
    if (method === 'GET' && unitsMatch) {
      const src = sources.get(unitsMatch[1]); if (!src) return send(res, 404, { detail: 'source_not_found' })
      state.unitCalls.push({ id: src.source_id, ...query })
      const page = pageUnits(src.units, query); return page ? send(res, 200, page) : send(res, 404, { detail: 'node_not_found' })
    }
    const imageMatch = path.match(/^\/v3\/sources\/([^/]+)\/images\/([^/]+)$/)
    if (method === 'GET' && imageMatch) return send(res, 200, SVG, { 'Content-Type': 'image/svg+xml' })
    const inkMatch = path.match(/^\/v3\/sources\/([^/]+)\/ink\/(\d+)$/)
    if (inkMatch) {
      const key = inkMatch[1] + ':' + inkMatch[2], page = Number(inkMatch[2])
      if (method === 'GET') return send(res, 200, { reader_rev: 1, page, client_id: null, strokes: state.ink.get(key) ?? [] })
      const body = JSON.parse((await rawBody(req)).toString() || '{}'); state.ink.set(key, body.strokes ?? [])
      return send(res, 200, { reader_rev: 2, page, client_id: body.client_id ?? null, strokes: body.strokes ?? [] })
    }
    const resumeMatch = path.match(/^\/v3\/sources\/([^/]+)\/resume$/)
    if (method === 'PATCH' && resumeMatch) {
      const src = sources.get(resumeMatch[1]); const body = JSON.parse((await rawBody(req)).toString() || '{}')
      state.resumeCalls++; src.reader_rev += 1; src.resume = { node_id: body.node_id, locator: body.locator }
      return send(res, 200, { reader_rev: src.reader_rev, resume: src.resume })
    }
    const srcMatch = path.match(/^\/v3\/sources\/([^/]+)$/)
    if (method === 'GET' && srcMatch) { const src = sources.get(srcMatch[1]); return src ? send(res, 200, detailOf(src)) : send(res, 404, { detail: 'source_not_found' }) }
    if (method === 'GET' && path === '/v3/annotations') return send(res, 200, { items: state.annotations, next_cursor: null })
    if (method === 'POST' && path === '/v3/annotations') {
      const body = JSON.parse((await rawBody(req)).toString() || '{}')
      const item = { ...body, id: 'ann_' + (state.annotations.length + 1), markdown: `> ${body.quote ?? ''}` }
      state.annotations.push(item); return send(res, 201, item)
    }
    if (method === 'GET' && path === '/v3/documents') return send(res, 200, { items: [], next_cursor: null })
    if (method === 'GET' && (path === '/v3/tags' || path === '/v3/documents/suggest')) return send(res, 200, { items: [], next_cursor: null })
    return send(res, 404, { detail: 'not_found' })
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1'), path = decodeURIComponent(url.pathname)
      if (path === '/me' || path.startsWith('/v3/') || path.startsWith('/reviews/')) return await api(req, res, url, req.method || 'GET')
      const rel = path === '/' || path === '/index.html' ? 'index.html' : path.replace(/^\/+/, '')
      if (rel.includes('..')) return send(res, 403, 'forbidden', { 'Content-Type': 'text/plain' })
      const file = join(distDir, rel)
      if (!existsSync(file)) return extname(rel) ? send(res, 404, 'not_found', { 'Content-Type': 'text/plain' }) : send(res, 200, readFileSync(join(distDir, 'index.html')), { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' })
      return send(res, 200, readFileSync(file), { 'Content-Type': MIME[extname(rel).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' })
    } catch (err) { send(res, 500, { detail: String(err?.message || err) }) }
  })
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen) })
  return { base: `http://127.0.0.1:${server.address().port}`, state, sources, close: () => new Promise((resolveClose) => server.close(resolveClose)) }
}

const SCENARIOS = {
  article1000: { sourceId: 'src_article1000', node: 'a850', block: 'ab_850', text: '第 850 段正文', quote: true },
  ppt300: { sourceId: 'src_ppt300', node: 'p447', block: 'pb_447', text: '幻灯片 150', quote: true },
  images100: { sourceId: 'src_images100', node: 'im80', block: 'ib_80', text: '图片 80', quote: false },
}
const media = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const half = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[half] : +((sorted[half - 1] + sorted[half]) / 2).toFixed(2)
}

async function runOnce(browser, base, name, config) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
  await context.addInitScript((token) => {
    localStorage.setItem('lumina_bearer_token', token); localStorage.setItem('lumina.theme', 'light')
    window.__benchStart = performance.now()
  }, 'bench-token')
  const page = await context.newPage(); page.setDefaultTimeout(30000)
  const app = watch(page); const cdp = await context.newCDPSession(page); await cdp.send('Network.enable')
  let requests = 0, bytes = 0
  cdp.on('Network.requestWillBeSent', () => { requests++ })
  cdp.on('Network.loadingFinished', (event) => { bytes += event.encodedDataLength })
  const started = Date.now()
  await page.goto(base + '/#/learn?source=' + config.sourceId, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => { const block = document.querySelector('.reader-article [data-block]'); return Boolean(block && (block.textContent || '').trim()) })
  const firstTextMs = await page.evaluate(() => Math.round(performance.now() - window.__benchStart))
  const firstScreenRequests = requests, firstScreenBytes = bytes
  await page.getByRole('button', { name: '画笔标注', exact: true }).click()
  await page.locator('.ink-toolbar').waitFor()
  await page.waitForFunction(() => Boolean([...document.querySelectorAll('.article-page .ink-canvas')].find((el) => el.getAttribute('data-ink-loaded') === 'true')))
  const box = await page.evaluate(() => {
    const pane = document.querySelector('.pane-scroll').getBoundingClientRect()
    for (const canvas of document.querySelectorAll('.article-page .ink-canvas')) {
      if (canvas.getAttribute('data-ink-loaded') !== 'true') continue
      const rect = canvas.getBoundingClientRect()
      const top = Math.max(rect.top, pane.top + 24, 80), bottom = Math.min(rect.bottom, pane.bottom - 24, innerHeight - 80)
      if (bottom > top + 40 && rect.width > 40) return { x: rect.left, y: top, width: rect.width, height: bottom - top }
    }
    return null
  })
  assert.ok(box && box.width > 20 && box.height > 20, 'visible ink canvas')
  const inkResponse = page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname.includes('/ink/'))
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.25); await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.55, { steps: 5 }); await page.mouse.up()
  const inkSaved = await (await inkResponse).json()
  const inkPassed = Array.isArray(inkSaved.strokes) && inkSaved.strokes.length >= 1
  await page.getByRole('button', { name: '退出画笔', exact: true }).click()
  const scroll = await page.evaluate(async () => {
    const root = document.querySelector('.pane-scroll')
    const total = Math.max(0, root.scrollHeight - root.clientHeight)
    const deltas = []; let last = performance.now(), running = true
    const sample = () => ({ pages: document.querySelectorAll('.article-page').length, canvases: document.querySelectorAll('.ink-canvas').length })
    let maxPages = sample().pages, maxCanvases = sample().canvases
    const tick = (now) => { deltas.push(now - last); last = now; if (running) requestAnimationFrame(tick) }
    requestAnimationFrame(tick)
    const start = performance.now(), duration = 1600
    await new Promise((resolveScroll) => {
      const step = (now) => {
        const progress = Math.min(1, (now - start) / duration)
        root.scrollTop = total * progress
        const current = sample(); maxPages = Math.max(maxPages, current.pages); maxCanvases = Math.max(maxCanvases, current.canvases)
        if (progress < 1) requestAnimationFrame(step); else resolveScroll()
      }
      requestAnimationFrame(step)
    })
    running = false
    await new Promise((resolveWait) => setTimeout(resolveWait, 350))
    const settled = sample(); deltas.sort((a, b) => a - b)
    const pick = (q) => deltas.length ? deltas[Math.min(deltas.length - 1, Math.max(0, Math.ceil(deltas.length * q) - 1))] : 0
    return { frameP50: +pick(0.5).toFixed(2), frameP95: +pick(0.95).toFixed(2), frameMax: +(deltas[deltas.length - 1] ?? 0).toFixed(2), frames: deltas.length,
      maxPages, maxInkCanvases: maxCanvases, steadyPages: settled.pages, steadyInkCanvases: settled.canvases }
  })
  // Anchor jump, quote/image selection, ink stroke against a fresh page load.
  await page.goto(base + '/#/learn?source=' + config.sourceId + '&node=' + config.node, { waitUntil: 'domcontentloaded' })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(({ block }) => {
    const el = document.querySelector(`[data-block="${block}"]`)
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return rect.bottom > 0 && rect.top < innerHeight
  }, { block: config.block })
  const anchorPassed = await page.locator(`[data-block="${config.block}"]`).isVisible()
  let quotePassed = false
  if (config.quote) {
    await page.evaluate(({ block }) => {
      const el = document.querySelector(`[data-block="${block}"]`); const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()
      window.getSelection().setBaseAndExtent(node, 0, node, 4)
    }, { block: config.block })
    await page.locator('.reader-selection').waitFor()
    quotePassed = ((await page.locator('.reader-selection .excerpt-line').innerText()) || '').trim().length > 0
    await page.keyboard.press('Escape'); await page.locator('.reader-selection').waitFor({ state: 'detached' })
  } else {
    await page.locator(`[data-block="${config.block}"] img`).first().waitFor()
    await page.locator(`[data-block="${config.block}"]`).getByRole('button', { name: '问 AI', exact: true }).click()
    await page.locator('.reader-selection').filter({ hasText: '本地预览 · 确认后才上传裁图' }).waitFor()
    quotePassed = true
    await page.locator('.reader-selection').getByRole('button', { name: '取消摘录', exact: true }).click()
  }
  await page.evaluate(() => { if (window.gc) { window.gc(); window.gc() } }); await wait(60)
  const heapBytes = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : null))
  const totalMs = Date.now() - started
  const errors = app.pageErrors.length + app.consoleErrors.length
  await context.close()
  return { ...scroll, firstTextMs, firstScreenRequests, firstScreenBytes, heapBytes, totalMs, errors,
    assertions: { anchor: anchorPassed, quote: quotePassed, ink: inkPassed }, pageErrors: app.pageErrors.slice(), consoleErrors: app.consoleErrors.slice() }
}

async function main() {
  const names = scenarioArg === 'all' ? Object.keys(SCENARIOS) : [scenarioArg]
  for (const name of names) assert.ok(SCENARIOS[name], 'unknown scenario: ' + name)
  const server = await startBenchServer(), browser = await launchBenchChrome()
  const result = { generatedAt: new Date().toISOString(), chrome: browser.version(), dist: distDir, runs, scenarios: {}, assertions: { passed: true, failures: [] } }
  try {
    for (const name of names) {
      const config = SCENARIOS[name], samples = []
      for (let i = 0; i < runs; i++) { server.state.reset(); samples.push(await runOnce(browser, server.base, name, config)) }
      const metric = (key) => media(samples.map((sample) => sample[key]))
      const median = { firstTextMs: metric('firstTextMs'), frameP50: metric('frameP50'), frameP95: metric('frameP95'), frameMax: metric('frameMax'),
        firstScreenRequests: metric('firstScreenRequests'), firstScreenBytes: metric('firstScreenBytes'), heapBytes: samples.every((s) => s.heapBytes == null) ? null : metric('heapBytes'),
        steadyPages: metric('steadyPages'), maxPages: metric('maxPages'), steadyInkCanvases: metric('steadyInkCanvases'), maxInkCanvases: metric('maxInkCanvases'), totalMs: metric('totalMs'), errors: metric('errors') }
      const functional = samples.every((sample) => sample.assertions.anchor && sample.assertions.quote && sample.assertions.ink)
      result.scenarios[name] = { median, functional, runs: samples }
      const fail = (message) => { result.assertions.passed = false; result.assertions.failures.push(`${name}: ${message}`) }
      if (median.steadyPages > 5) fail('steady mounted pages ' + median.steadyPages + ' > 5')
      if (Math.max(...samples.map((s) => s.maxPages)) > 7) fail('transient mounted pages > 7')
      if (median.steadyInkCanvases > 5) fail('steady InkCanvas ' + median.steadyInkCanvases + ' > 5')
      if (median.frameP95 > 50) fail('p95 frame ' + median.frameP95 + 'ms > 50ms')
      if (!functional) fail('anchor/quote/ink assertions failed')
      if (samples.some((s) => s.errors > 0)) fail('browser errors: ' + samples.map((s) => s.errors).join(','))
      console.log(`BENCH ${name}: median firstText=${median.firstTextMs}ms p95=${median.frameP95}ms steadyPages=${median.steadyPages} maxPages=${median.maxPages} canvases=${median.steadyInkCanvases} errors=${median.errors} functional=${functional}`)
    }
  } finally { await browser.close(); await server.close() }
  if (outputPath) { const { writeFileSync } = await import('node:fs'); writeFileSync(outputPath, JSON.stringify(result, null, 2)) }
  if (assertLimits && !result.assertions.passed) { console.error('BENCH FAILED: ' + result.assertions.failures.join('; ')); process.exitCode = 1 }
  else console.log('BENCH ' + (result.assertions.passed ? 'PASS' : 'MEASURED') + (outputPath ? ' -> ' + outputPath : ''))
}
await main()
