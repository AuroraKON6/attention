// Real Vite + Headless Chrome E2E for the 10 lazily-loaded sci-fi background engines.
// Run from web/: node scripts/e2e_v3_scifi_skins.mjs
import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'

const webRoot = fileURLToPath(new URL('../', import.meta.url))
const SKINS = [
  'quantum-glitch', 'faulty-terminal', 'gravity-dots', 'gravity-contour', 'aurora-waves',
  'ghost-fibers', 'dimension-waves', 'harmonic-waves', 'hyper-slats', 'nebula-ascii',
]
const PAGE_SCOPES = { index: true, learn: false, graph: false, today: false, review: false }
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function harnessSource() {
  return `
import { createElement as h, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { SciFiBackgroundLayer } from '/src/theme/backgrounds/BackgroundLayer'
const initial = {
  skinId: 'default', theme: 'light', pageKey: 'learn', pageScopes: { index: true, learn: false, graph: false, today: false, review: false },
  overlayOpacity: undefined, reducedMotion: false, hideContent: false,
}
function Harness() {
  const [cfg, setCfg] = useState(initial)
  useEffect(() => {
    window.__scifi = {
      set: (patch) => setCfg((prev) => ({ ...prev, ...patch })),
      get: () => cfg,
    }
    window.__scifiReady = true
  }, [cfg])
  const content = cfg.hideContent ? null : h('div', {
    id: 'content', 'data-testid': 'content',
    style: { position: 'relative', zIndex: 3, padding: '18px 22px', font: '16px/1.5 ui-monospace, monospace', color: cfg.theme === 'light' ? '#2B2723' : '#F4ECE0' },
  }, '静谧原纸 · 可读性前景文字')
  return h('div', { id: 'stage', style: { position: 'fixed', inset: 0, background: cfg.theme === 'light' ? '#FAF9F5' : '#1A1917' } },
    content,
    h(SciFiBackgroundLayer, {
      skinId: cfg.skinId, theme: cfg.theme, pageKey: cfg.pageKey, pageScopes: cfg.pageScopes,
      overlayOpacity: cfg.overlayOpacity, reducedMotion: cfg.reducedMotion,
    }),
  )
}
createRoot(document.getElementById('root')).render(h(Harness))
`
}

const harnessHtml = '<!doctype html><html><head><meta charset="utf-8"><title>Scifi Skins Harness</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/__scifi_harness.js"></script></body></html>'

function harnessPlugin() {
  const id = '\0scifi-harness-entry.js'
  return {
    name: 'scifi-harness',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/__scifi_harness.html') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(harnessHtml)
          return
        }
        if (req.url === '/favicon.ico') {
          res.statusCode = 204
          res.end()
          return
        }
        next()
      })
    },
    resolveId(source) {
      if (source === '/__scifi_harness.js' || source === id) return id
      return null
    },
    load(source) {
      if (source === id) return harnessSource()
      return null
    },
  }
}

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

function regionStats(png) {
  let sum = 0
  let sum2 = 0
  let n = 0
  const colors = new Set()
  const x0 = Math.floor(png.width * 0.22)
  const x1 = Math.floor(png.width * 0.78)
  const y0 = Math.floor(png.height * 0.22)
  const y1 = Math.floor(png.height * 0.78)
  for (let y = y0; y < y1; y += 4) {
    for (let x = x0; x < x1; x += 4) {
      const i = (y * png.width + x) * png.bpp
      const r = png.data[i]
      const g = png.data[i + 1]
      const b = png.data[i + 2]
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
      sum += l
      sum2 += l * l
      n++
      colors.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4))
    }
  }
  const mean = sum / n
  const std = Math.sqrt(Math.max(0, sum2 / n - mean * mean))
  return { mean, std, distinct: colors.size }
}

function trackingInit() {
  window.__rafCalls = 0
  window.__loseCalls = 0
  window.__glContexts = 0
  const raf = window.requestAnimationFrame.bind(window)
  window.requestAnimationFrame = (callback) => {
    window.__rafCalls += 1
    return raf(callback)
  }
  const getContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function patched(type, ...args) {
    if (type === 'webgl2') window.__glContexts += 1
    return getContext.call(this, type, ...args)
  }
  if (window.WebGL2RenderingContext) {
    const getExtension = WebGL2RenderingContext.prototype.getExtension
    WebGL2RenderingContext.prototype.getExtension = function patched(name) {
      const extension = getExtension.call(this, name)
      if (name === 'WEBGL_lose_context' && extension && !extension.__tracked) {
        const lose = extension.loseContext.bind(extension)
        extension.loseContext = () => {
          window.__loseCalls += 1
          try { return lose() } catch { return undefined }
        }
        extension.__tracked = true
      }
      return extension
    }
  }
}

async function openPage(browser, base, extraInit = null) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: 'zh-CN' })
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  const errors = []
  const consoleErrors = []
  const requests = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  page.on('request', (request) => { requests.push(new URL(request.url()).pathname) })
  await page.addInitScript(trackingInit)
  if (extraInit) await page.addInitScript(extraInit)
  await page.goto(base + '/__scifi_harness.html', { waitUntil: 'networkidle' })
  await page.waitForFunction(() => window.__scifiReady === true)
  return { context, page, errors, consoleErrors, requests }
}

function requestedSkins(requests) {
  const found = new Set()
  for (const path of requests) {
    const match = /\/src\/theme\/backgrounds\/([^/]+)\//.exec(path)
    if (match && SKINS.includes(match[1])) found.add(match[1])
  }
  return found
}

const setCfg = (page, patch) => page.evaluate((value) => window.__scifi.set(value), patch)
const waitReady = (page, skin, theme) => page.waitForFunction(({ skin, theme }) => {
  const layer = document.querySelector(`[data-scifi-layer][data-scifi-skin="${skin}"][data-scifi-theme="${theme}"]`)
  if (!layer) return false
  const root = layer.querySelector('.scifi-bg-root')
  if (!root || root.dataset.fallback !== 'false') return false
  const canvas = layer.querySelector('canvas')
  return !!canvas && canvas.width > 0 && canvas.height > 0
}, { skin, theme }, { timeout: 25000 })

async function main() {
  const server = await createServer({
    root: webRoot,
    configFile: false,
    logLevel: 'error',
    plugins: [react(), harnessPlugin()],
    optimizeDeps: { include: ['react', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'ogl'] },
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
  })
  await server.listen()
  const address = server.httpServer.address()
  const base = `http://127.0.0.1:${address.port}`
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-swiftshader'] })
  console.log('Chrome', browser.version(), base)
  try {
    const main = await openPage(browser, base)
    const { page, requests, errors, consoleErrors } = main
    assert.equal(await page.evaluate(() => document.querySelectorAll('[data-scifi-layer]').length), 0)
    assert.equal(await page.evaluate(() => document.querySelectorAll('canvas').length), 0)
    assert.equal(requestedSkins(requests).size, 0, 'default cold start fetched background modules')
    const coldRaf = await page.evaluate(() => window.__rafCalls)
    await wait(450)
    assert.equal(await page.evaluate(() => window.__rafCalls), coldRaf, 'default skin spun RAF')
    console.log('PASS default cold start: zero layer DOM, zero canvas, zero background bytes, zero RAF')

    // Page-scope gate and exact lazy chunk load.
    await setCfg(page, { skinId: 'quantum-glitch', pageKey: 'learn', pageScopes: PAGE_SCOPES })
    await wait(350)
    assert.equal(await page.evaluate(() => document.querySelectorAll('[data-scifi-layer]').length), 0)
    assert.equal(requestedSkins(requests).size, 0, 'scope-gated page fetched background modules')
    const scopedRequests = requests.length
    await setCfg(page, { pageScopes: { ...PAGE_SCOPES, learn: true } })
    await waitReady(page, 'quantum-glitch', 'light')
    await wait(300)
    assert.deepEqual([...requestedSkins(requests)], ['quantum-glitch'])
    assert.equal(requests.slice(scopedRequests).some((path) => /\/backgrounds\/(faulty-terminal|gravity-|aurora-|ghost-|dimension-|harmonic-|hyper-|nebula-)/.test(path)), false)
    const layerInfo = await page.evaluate(() => {
      const layer = document.querySelector('[data-scifi-layer]')
      const veil = layer.querySelector('[data-scifi-veil]')
      const content = document.querySelector('[data-testid="content"]')
      const style = getComputedStyle(layer)
      return {
        position: style.position, zIndex: style.zIndex, pointerEvents: style.pointerEvents,
        veil: veil ? getComputedStyle(veil).backgroundColor : '', contentZ: getComputedStyle(content).zIndex,
      }
    })
    assert.equal(layerInfo.position, 'fixed')
    assert.equal(layerInfo.zIndex, '0')
    assert.equal(layerInfo.pointerEvents, 'none')
    assert.match(layerInfo.veil, /^rgba\(250, 249, 245, 0\.\d+\)$/)
    assert.equal(layerInfo.contentZ, '3')
    await setCfg(page, { overlayOpacity: 0 })
    await wait(80)
    assert.equal(await page.locator('[data-scifi-veil]').count(), 0)
    await setCfg(page, { skinId: 'default' })
    await page.waitForFunction(() => !document.querySelector('[data-scifi-layer]'))
    await wait(200)
    const afterReset = await page.evaluate(() => window.__rafCalls)
    await wait(500)
    assert.equal(await page.evaluate(() => window.__rafCalls), afterReset, 'unmounted background kept RAF alive')
    assert.equal(await page.evaluate(() => document.querySelectorAll('canvas').length), 0)
    console.log('PASS page scopegate, single lazy skin load, layer/veil styles and zero-RAF unmount')

    const themeStats = { light: [], dark: [] }
    for (const skin of SKINS) {
      for (const theme of ['light', 'dark']) {
        await setCfg(page, {
          skinId: skin, theme, pageKey: 'index', pageScopes: PAGE_SCOPES,
          hideContent: true, reducedMotion: false, overlayOpacity: 0.24,
        })
        await waitReady(page, skin, theme)
        await wait(1500)
        const stats = regionStats(decodePng(await page.screenshot({ type: 'png' })))
        themeStats[theme].push({ skin, ...stats })
        assert.ok(stats.std > 0.6 || stats.distinct > 12, `${skin}/${theme} rendered flat: ${JSON.stringify(stats)}`)
        if (theme === 'light') assert.ok(stats.mean > 135, `${skin}/light too dark: ${stats.mean.toFixed(1)}`)
        else assert.ok(stats.mean < 135, `${skin}/dark too bright: ${stats.mean.toFixed(1)}`)
        console.log(`PASS ${skin}/${theme} mean=${stats.mean.toFixed(1)} std=${stats.std.toFixed(1)} colors=${stats.distinct}`)
      }
    }
    assert.deepEqual(errors, [], `pageerror during theme matrix: ${errors.join(' | ')}`)
    assert.deepEqual(consoleErrors, [], `console.error during theme matrix: ${consoleErrors.join(' | ')}`)

    // Reduced motion: every skin must draw a static frame and stop RAF.
    for (const skin of SKINS) {
      await setCfg(page, {
        skinId: skin, theme: 'light', pageKey: 'index', pageScopes: PAGE_SCOPES,
        hideContent: true, reducedMotion: true, overlayOpacity: 0,
      })
      await waitReady(page, skin, 'light')
      await wait(500)
      const before = await page.evaluate(() => window.__rafCalls)
      await wait(600)
      const after = await page.evaluate(() => window.__rafCalls)
      assert.equal(after - before, 0, `${skin} kept spinning under reduced motion (${after - before} RAF)`)
      const a = regionStats(decodePng(await page.screenshot({ type: 'png' })))
      await wait(350)
      const b = regionStats(decodePng(await page.screenshot({ type: 'png' })))
      assert.ok(Math.abs(a.mean - b.mean) < 0.15 && Math.abs(a.std - b.std) < 0.15, `${skin} reduced-motion frame changed`)
      console.log(`PASS ${skin} reduced-motion static frame (${a.mean.toFixed(1)})`)
    }

    // IntersectionObserver, visibilitychange and OS reduced-motion live toggles.
    await setCfg(page, {
      skinId: 'aurora-waves', theme: 'dark', pageKey: 'index', pageScopes: PAGE_SCOPES,
      hideContent: true, reducedMotion: false, overlayOpacity: 0.2,
    })
    await waitReady(page, 'aurora-waves', 'dark')
    await wait(400)
    let movingA = await page.evaluate(() => window.__rafCalls)
    await wait(300)
    let movingB = await page.evaluate(() => window.__rafCalls)
    assert.ok(movingB > movingA, 'normal background is not animating')
    await page.evaluate(() => { document.getElementById('stage').style.display = 'none' })
    await wait(300)
    const hiddenStart = await page.evaluate(() => window.__rafCalls)
    await wait(500)
    assert.equal(await page.evaluate(() => window.__rafCalls), hiddenStart, 'hidden/offscreen background kept RAF alive')
    await page.evaluate(() => { document.getElementById('stage').style.display = '' })
    await wait(350)
    const shownStart = await page.evaluate(() => window.__rafCalls)
    await wait(350)
    assert.ok((await page.evaluate(() => window.__rafCalls)) > shownStart, 'visible background did not resume RAF')
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await wait(250)
    const pageHiddenStart = await page.evaluate(() => window.__rafCalls)
    await wait(450)
    assert.equal(await page.evaluate(() => window.__rafCalls), pageHiddenStart, 'document.hidden kept RAF alive')
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await wait(350)
    const pageShownStart = await page.evaluate(() => window.__rafCalls)
    await wait(350)
    assert.ok((await page.evaluate(() => window.__rafCalls)) > pageShownStart, 'document visible did not resume RAF')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await wait(450)
    const mediaStill = await page.evaluate(() => window.__rafCalls)
    await wait(450)
    assert.equal(await page.evaluate(() => window.__rafCalls), mediaStill, 'prefers-reduced-motion kept RAF alive')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await wait(450)
    const mediaResume = await page.evaluate(() => window.__rafCalls)
    await wait(300)
    assert.ok((await page.evaluate(() => window.__rafCalls)) > mediaResume, 'prefers-reduced-motion did not resume')
    console.log('PASS IntersectionObserver, visibilitychange and prefers-reduced-motion pause/resume')

    await setCfg(page, { skinId: 'default' })
    await page.waitForFunction(() => !document.querySelector('[data-scifi-layer]'))
    await wait(350)
    const finalCounts = await page.evaluate(() => ({
      layers: document.querySelectorAll('[data-scifi-layer]').length,
      canvases: document.querySelectorAll('canvas').length,
      glContexts: window.__glContexts,
      loseCalls: window.__loseCalls,
      rafCalls: window.__rafCalls,
    }))
    await wait(450)
    assert.equal(await page.evaluate(() => window.__rafCalls), finalCounts.rafCalls, 'default reset kept RAF alive')
    assert.equal(finalCounts.layers, 0)
    assert.equal(finalCounts.canvases, 0)
    assert.ok(finalCounts.loseCalls > 0, 'no WEBGL_lose_context calls observed')
    assert.deepEqual(errors, [], `pageerror: ${errors.join(' | ')}`)
    assert.deepEqual(consoleErrors, [], `console.error: ${consoleErrors.join(' | ')}`)
    console.log(`PASS teardown zero canvas/RAF, WEBGL_lose_context calls=${finalCounts.loseCalls}, glContexts=${finalCounts.glContexts}`)
    await main.context.close()

    // WebGL unavailable: every engine must fall back to its soft CSS gradient silently.
    const fallback = await openPage(browser, base, () => {
      const original = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function blocked(type, ...args) {
        if (typeof type === 'string' && type.toLowerCase().includes('webgl')) return null
        return original.call(this, type, ...args)
      }
    })
    for (const skin of SKINS) {
      await setCfg(fallback.page, {
        skinId: skin, theme: 'light', pageKey: 'index', pageScopes: PAGE_SCOPES,
        hideContent: true, reducedMotion: false, overlayOpacity: 0.2,
      })
      await fallback.page.waitForFunction((skin) => {
        const layer = document.querySelector(`[data-scifi-layer][data-scifi-skin="${skin}"]`)
        const root = layer?.querySelector('.scifi-bg-root')
        return !!root && root.dataset.fallback === 'true'
      }, skin, { timeout: 15000 })
      const fallbackInfo = await fallback.page.evaluate(() => {
        const root = document.querySelector('.scifi-bg-root')
        const canvas = root.querySelector('canvas')
        return {
          background: getComputedStyle(root).backgroundImage,
          canvasDisplay: canvas ? getComputedStyle(canvas).display : '',
        }
      })
      assert.match(fallbackInfo.background, /gradient/)
      if (fallbackInfo.canvasDisplay) assert.equal(fallbackInfo.canvasDisplay, 'none')
      await setCfg(fallback.page, { skinId: 'default' })
      await fallback.page.waitForFunction(() => !document.querySelector('[data-scifi-layer]'))
    }
    assert.deepEqual(fallback.errors, [], `pageerror without WebGL: ${fallback.errors.join(' | ')}`)
    assert.deepEqual(fallback.consoleErrors, [], `console.error without WebGL: ${fallback.consoleErrors.join(' | ')}`)
    console.log(`PASS WebGL-unavailable graceful fallback across ${SKINS.length} engines (no exception, no console.error)`)
    await fallback.context.close()
    console.log('SCIFI_SKINS_E2E_OK')
  } finally {
    await browser.close()
    await server.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
