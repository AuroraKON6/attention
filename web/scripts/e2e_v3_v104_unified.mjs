// Real production bundle + Chrome + live backend E2E for v1.0.4 final integration:
// unified skin model, settings center appearance, 5-page scoped sci-fi backgrounds,
// glass foreground readability, cold-start isolation, account isolation + 3 screenshots.
import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v101/screenshots')
await mkdir(shots, { recursive: true })
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const SCIFI_NAMES = ['量子编码瀑', '异常终端信号', '引力透镜点阵', '引力等高线', '深空极光波',
  '幽灵光丝网络', '维度几何波', '共振谐波纹', '超维光栅阵', '星云字符场']
const ENGINE_CHUNKS = /\/assets\/(QuantumGlitch|FaultyTerminal|DotField|Topography|GradientWaves|GhostFibers|ShapeWaves|PatternWaves|MicroSlats|GradientAscii|SkinStage|SkinPicker|SettingsView|ForceUpdateGate)-/

function instrumentation() {
  window.__glCalls = 0
  window.__loseCalls = 0
  const getContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function patched(type, ...args) {
    if (typeof type === 'string' && type.toLowerCase() === 'webgl2') window.__glCalls += 1
    return getContext.call(this, type, ...args)
  }
  if (window.WebGL2RenderingContext) {
    const getExtension = WebGL2RenderingContext.prototype.getExtension
    WebGL2RenderingContext.prototype.getExtension = function patched(name) {
      const ext = getExtension.call(this, name)
      if (name === 'WEBGL_lose_context' && ext && !ext.__tracked) {
        const lose = ext.loseContext.bind(ext)
        ext.loseContext = () => { window.__loseCalls += 1; try { return lose() } catch { return undefined } }
        ext.__tracked = true
      }
      return ext
    }
  }
}

function decodePng(buffer) {
  assert.ok(buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'not a PNG')
  let pos = 8, width = 0, height = 0, colorType = 0
  const idat = []
  while (pos < buffer.length) {
    const length = buffer.readUInt32BE(pos)
    const type = buffer.toString('ascii', pos + 4, pos + 8)
    const data = buffer.subarray(pos + 8, pos + 8 + length)
    pos += 12 + length
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); colorType = data[9] }
    else if (type === 'IDAT') idat.push(data)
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
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        value = (value + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
      }
      cur[x] = value
    }
    cur.copy(out, y * stride)
    prev = cur
  }
  return { width, height, bpp, data: out }
}

function pngStats(buffer) {
  const png = decodePng(buffer)
  let sum = 0, sum2 = 0, n = 0
  const colors = new Set()
  const x0 = Math.floor(png.width * 0.84), x1 = Math.floor(png.width * 0.98)
  const y0 = Math.floor(png.height * 0.14), y1 = Math.floor(png.height * 0.92)
  for (let y = y0; y < y1; y += 4) {
    for (let x = x0; x < x1; x += 4) {
      const i = (y * png.width + x) * png.bpp
      const r = png.data[i], g = png.data[i + 1], b = png.data[i + 2]
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
      sum += l; sum2 += l * l; n += 1
      colors.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4))
    }
  }
  const mean = sum / n
  return { mean, std: Math.sqrt(Math.max(0, sum2 / n - mean * mean)), distinct: colors.size }
}

function assertNoExternal(requests, origin, label) {
  const external = requests.filter((raw) => {
    try { const url = new URL(raw); return /^https?:$/.test(url.protocol) && url.origin !== origin } catch { return false }
  })
  assert.deepEqual(external, [], `${label}: unexpected external requests`)
}

async function openPage(browser, base, token, { theme = 'light', width = 1440, height = 900 } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, locale: 'zh-CN' })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const errors = [], consoleErrors = [], requests = [], loaded = []
  let cold = true
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  page.on('request', (request) => requests.push(new URL(request.url()).pathname))
  page.on('response', async (res) => {
    const path = new URL(res.url()).pathname
    if (!/\.(js|css)$/.test(path)) return
    let body = ''
    try { body = await res.text() } catch { /* body unavailable */ }
    loaded.push({ path, body, cold })
  })
  await page.addInitScript(instrumentation)
  await page.addInitScript(({ token, theme }) => {
    if (!localStorage.getItem('lumina.theme')) localStorage.setItem('lumina.theme', theme)
    if (!localStorage.getItem('lumina_bearer_token')) localStorage.setItem('lumina_bearer_token', token)
  }, { token, theme })
  return { context, page, errors, consoleErrors, requests, loaded, markWarm: () => { cold = false } }
}

async function openSettings(page) {
  await page.locator('[data-tools-trigger]:visible').first().click()
  await page.locator('.tools-menu').waitFor()
  await page.locator('.tools-menu [data-open-settings]').click()
  await page.locator('.settings-center').waitFor()
  await page.waitForFunction(() => location.hash === '#/settings')
}

async function settingsNav(page, id) {
  await page.locator(`.sc-sidebar [data-settings-nav="${id}"]`).click()
  await page.locator(`[data-settings-section="${id}"]`).waitFor()
}

async function backToApp(page) {
  await page.locator('[data-back-to-app]').click()
  await page.locator('.settings-center').waitFor({ state: 'detached' })
}

async function go(page, hash, ready) {
  await page.evaluate((value) => { location.hash = value }, hash)
  await page.locator(ready).first().waitFor()
}

async function waitScifi(page, skinId, theme = 'light') {
  await page.waitForFunction(({ skinId, theme }) => {
    const layer = document.querySelector(`[data-scifi-layer][data-scifi-skin="${skinId}"][data-scifi-theme="${theme}"]`)
    const rootEl = layer?.querySelector('.scifi-bg-root')
    const canvas = layer?.querySelector('canvas')
    return document.documentElement.dataset.skinBg === 'true' && !!layer && !!rootEl &&
      (rootEl.dataset.fallback === 'true' || (canvas && canvas.width > 0 && canvas.height > 0))
  }, { skinId, theme }, { timeout: 25000 })
}

async function assertGlass(page, selector, label, { minAlpha = 0.3, maxAlpha = 0.62 } = {}) {
  const info = await page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return null
    const style = getComputedStyle(el)
    return { bg: style.backgroundColor, backdrop: style.backdropFilter || style.webkitBackdropFilter, color: style.color }
  }, selector)
  assert.ok(info, `${label} missing`)
  const alphaMatch = info.bg.match(/rgba?\([^)]*,\s*([0-9.]+)\)$/) || info.bg.match(/\/\s*([0-9.]+)\)$/)
  const alpha = alphaMatch ? Number(alphaMatch[1]) : 1
  assert.match(info.bg, /rgba\(.*0\.\d+\)|color\(srgb.*\/\s*0\.\d+\)/, `${label} must be translucent glass: ${info.bg}`)
  assert.ok(alpha >= minAlpha && alpha <= maxAlpha, `${label} glass alpha ${alpha} must stay in [${minAlpha}, ${maxAlpha}]: ${info.bg}`)
  assert.match(info.backdrop, /blur\(14px\)/, `${label} must blur 14px: ${info.backdrop}`)
  assert.match(info.backdrop, /saturate\((?:1\.35|135%)\)/, `${label} must boost saturation: ${info.backdrop}`)
  return { ...info, alpha }
}

await withServer(async ({ browser, base, token, api, issue }) => {
  const origin = new URL(base).origin
  await api('/v3/documents', {
    kind: 'note', title: '光的折射', tags: ['光学'],
    markdown: '# 光的折射\n\n## 折射定律\n光从空气进入水中时传播速度改变，入射角与折射角满足折射定律。',
  }, 'POST', 'unified')
  await api('/v3/documents', {
    kind: 'note', title: '透镜成像', tags: ['光学'],
    markdown: '# 透镜成像\n\n## 成像公式\n物距、像距与焦距满足凸透镜成像公式。',
  }, 'POST', 'unified')
  await api('/v3/sources', {
    kind: 'article', title: '光学讲义',
    text: '# 光学讲义\n\n## 透镜\n凸透镜会聚光线，凹透镜发散光线。',
  }, 'POST', 'unified')

  const run = await openPage(browser, base, token, { theme: 'light' })
  const { page, requests, loaded } = run
  await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
  await page.locator('.library-v8').waitFor()

  // ---------- 1. Cold #/learn hard guard: zero scifi/settings/gate bytes, zero background canvas/WebGL ----------
  const coldFiles = loaded.filter((item) => item.cold)
  assert.ok(coldFiles.length >= 2, 'cold load should record entry JS/CSS')
  assert.deepEqual(coldFiles.filter((item) => ENGINE_CHUNKS.test(item.path) || /\/assets\/skins-/.test(item.path)), [],
    'cold #/learn fetched sci-fi/settings/gate chunks')
  const coldBody = coldFiles.map((item) => item.body).join('\n')
  assert.doesNotMatch(coldBody, /data-settings-center|data-force-update-gate|静谧原纸|SCIFI_SKINS|量子编码瀑|引力透镜点阵/)
  assert.equal(await page.evaluate(() => document.documentElement.dataset.skinBg ?? null), null)
  assert.equal(await page.locator('[data-scifi-layer], [data-custom-bg], [data-scifi-layer] canvas').count(), 0)
  assert.equal(await page.evaluate(() => window.__glCalls), 0, 'cold #/learn must not create any WebGL2 context')
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.workspace')).backgroundColor), 'rgb(255, 255, 255)')
  run.markWarm()
  console.log('PASS cold #/learn: 0 sci-fi/settings/gate chunks & bytes, 0 background canvas/WebGL, default opaque visuals')

  // ---------- 2. Settings → Appearance: 11 CSS swatch cards, 5 scope switches, custom controls + screenshot ----------
  await openSettings(page)
  await settingsNav(page, 'appearance')
  assert.equal(await page.locator('[data-skin-id]').count(), 11)
  const appearanceText = await page.locator('[data-settings-section="appearance"]').innerText()
  assert.ok(appearanceText.includes('静谧原纸'))
  for (const name of SCIFI_NAMES) assert.ok(appearanceText.includes(name), `missing sci-fi skin ${name}`)
  const swatches = await page.locator('[data-skin-swatch]').evaluateAll((els) => els.map((el) => el.getAttribute('data-skin-swatch')))
  assert.equal(swatches.length, 11)
  assert.ok(swatches.every((css) => typeof css === 'string' && css.includes('gradient')), 'cards must use pure CSS swatches')
  assert.equal(await page.locator('[data-setting-switch^="skin-scope-"]').count(), 5)
  const scopeState = await page.locator('[data-setting-switch^="skin-scope-"]').evaluateAll((els) =>
    els.map((el) => [el.getAttribute('data-setting-switch'), el.getAttribute('aria-checked')]))
  assert.deepEqual(scopeState, [
    ['skin-scope-index', 'true'], ['skin-scope-learn', 'false'], ['skin-scope-graph', 'false'],
    ['skin-scope-today', 'false'], ['skin-scope-review', 'false'],
  ])
  const scopeText = await page.locator('[data-settings-card="skin-scopes"]').innerText()
  assert.match(scopeText, /默认仅应用于全库 AI 页，其它页面保持清爽，可按需单独开启/)
  assert.equal(await page.locator('[data-skin-overlay]').count(), 1)
  assert.equal(await page.locator('[data-skin-blur]').count(), 1)
  assert.equal(await page.locator('[data-skin-upload]').count(), 1)
  assert.equal(await page.locator('[data-skin-reset]').count(), 1)

  await page.locator('[data-skin-id="gravity-dots"]').click()
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}').skinId === 'gravity-dots')
  assert.equal(await page.locator('[data-skin-id="gravity-dots"]').getAttribute('aria-pressed'), 'true')
  assert.equal(await page.locator('[data-skin-id="default"]').getAttribute('aria-pressed'), 'false')
  await page.locator('[data-settings-card="skins"]').evaluate((el) => el.scrollIntoView({ block: 'start' }))
  await page.evaluate(() => document.fonts.ready)
  await wait(220)
  await page.screenshot({ path: join(shots, 'settings-appearance-10-skins.png'), animations: 'disabled', caret: 'hide' })
  console.log('SHOT settings-appearance-10-skins:', join(shots, 'settings-appearance-10-skins.png'))
  await backToApp(page)
  await page.locator('.library-v8').waitFor()
  console.log('PASS settings appearance: 静谧原纸 + 10 CSS sci-fi cards, 5 scope switches and custom/slider controls')

  // ---------- 3. #/index with 引力透镜点阵: real WebGL canvas, transparent page, glass foreground + light shot ----------
  await go(page, '/index', '.index-page')
  await waitScifi(page, 'gravity-dots', 'light')
  await page.locator('.vibe-home .vibe-suggestions, .vibe-home .vibe-suggest-empty').first().waitFor()
  const layerInfo = await page.evaluate(() => {
    const layer = document.querySelector('[data-scifi-layer]')
    const style = getComputedStyle(layer)
    const box = layer.getBoundingClientRect()
    const rootEl = layer.querySelector('.scifi-bg-root')
    return {
      position: style.position, zIndex: style.zIndex, pointerEvents: style.pointerEvents,
      width: Math.round(box.width), height: Math.round(box.height),
      fallback: rootEl?.dataset.fallback, canvas: Boolean(layer.querySelector('canvas')),
      pageBg: getComputedStyle(document.querySelector('.index-page')).backgroundColor,
      pageImage: getComputedStyle(document.querySelector('.index-page')).backgroundImage,
      stageBg: getComputedStyle(document.querySelector('.stage')).backgroundColor,
      shellBg: getComputedStyle(document.querySelector('.shell')).backgroundColor,
    }
  })
  assert.equal(layerInfo.position, 'fixed')
  assert.equal(layerInfo.zIndex, '0')
  assert.equal(layerInfo.pointerEvents, 'none')
  assert.ok(layerInfo.width >= 1400 && layerInfo.height >= 880, `layer must cover viewport: ${JSON.stringify(layerInfo)}`)
  assert.equal(layerInfo.fallback, 'false', 'WebGL2 canvas must render, not fallback')
  assert.equal(layerInfo.canvas, true)
  assert.equal(layerInfo.pageBg, 'rgba(0, 0, 0, 0)')
  assert.equal(layerInfo.pageImage, 'none')
  assert.match(layerInfo.stageBg, /rgba\(0, 0, 0, 0\)/)
  assert.match(layerInfo.shellBg, /rgba\(0, 0, 0, 0\)/)
  const heroStyle = await assertGlass(page, '.index-hero', 'index hero', { minAlpha: 0.40, maxAlpha: 0.50 })
  assert.equal(heroStyle.color, 'rgb(38, 33, 29)')
  const lightField = await assertGlass(page, '.prompt-bar__field', 'prompt field', { minAlpha: 0.40, maxAlpha: 0.56 })
  await assertGlass(page, '.rail', 'topbar rail', { minAlpha: 0.40, maxAlpha: 0.50 })
  const lightHints = await assertGlass(page, '.index-hints', 'index hints', { minAlpha: 0.36, maxAlpha: 0.48 })
  await assertGlass(page, '.vibe-home .vibe-suggestions, .vibe-home .vibe-suggest-empty', 'suggestions card', { minAlpha: 0.40, maxAlpha: 0.50 })
  assert.ok(lightField.alpha > lightHints.alpha, 'prompt field glass must be denser than the shortcut pill')
  await page.locator('.search-input').focus()
  const focusedAlpha = await page.evaluate(() => {
    const bg = getComputedStyle(document.querySelector('.prompt-bar__field')).backgroundColor
    return Number(bg.match(/, ([0-9.]+)\)$/)?.[1] ?? 1)
  })
  assert.ok(focusedAlpha >= 0.5 && focusedAlpha <= 0.58, `focused prompt glass must lift into 0.5~0.58, got ${focusedAlpha}`)
  await page.locator('.search-input').blur()
  await wait(220)
  const titleVisible = await page.locator('.index-hero h1').innerText()
  assert.equal(titleVisible, '想学什么？')
  await page.mouse.move(1180, 420)
  await wait(900)
  await page.evaluate(() => document.fonts.ready)
  await wait(300)
  const lightShot = await page.screenshot({ path: join(shots, 'index-scifi-skin-light.png'), animations: 'disabled', caret: 'hide' })
  const lightStats = pngStats(lightShot)
  assert.ok(lightStats.std > 0.8 || lightStats.distinct > 14, `light bg canvas must be visibly drawn: ${JSON.stringify(lightStats)}`)
  console.log(`SHOT index-scifi-skin-light: ${join(shots, 'index-scifi-skin-light.png')} bg-clip mean=${lightStats.mean.toFixed(1)} std=${lightStats.std.toFixed(1)} colors=${lightStats.distinct}`)
  console.log('PASS #/index 引力透镜点阵: real WebGL canvas, transparent page, frosted glass foreground + readable title')

  // ---------- 4. Default scopes: learn/today/review/graph stay 100% clean (0 layer/canvas/WebGL/engine requests) ----------
  for (const [hash, ready, bgSelector, expectBg] of [
    ['/learn', '.library-v8', '.workspace', 'rgb(255, 255, 255)'],
    ['/today', '.study-page', '.study-page', 'rgb(250, 249, 245)'],
    ['/review', '.review-page', '.review-page', 'rgba(0, 0, 0, 0)'],
    ['/graph', '.graph-page', '.graph-page', 'rgb(250, 249, 245)'],
  ]) {
    const glBefore = await page.evaluate(() => window.__glCalls)
    const reqBefore = requests.length
    await go(page, hash, ready)
    await page.waitForFunction(() => !document.documentElement.dataset.skinBg && !document.querySelector('[data-scifi-layer]'))
    await wait(220)
    assert.equal(await page.locator('[data-scifi-layer], [data-custom-bg], [data-scifi-layer] canvas').count(), 0,
      `${hash} must not render background layer/canvas`)
    assert.equal(await page.evaluate(() => window.__glCalls), glBefore, `${hash} must not create WebGL2 contexts`)
    const newRequests = requests.slice(reqBefore)
    assert.deepEqual(newRequests.filter((path) => ENGINE_CHUNKS.test(path)), [], `${hash} fetched background chunks`)
    assert.equal(await page.evaluate((sel) => getComputedStyle(document.querySelector(sel)).backgroundColor, bgSelector), expectBg,
      `${hash} must keep original opaque surface`)
  }
  assert.ok(await page.evaluate(() => window.__loseCalls) > 0, 'leaving index must release WebGL context')
  console.log('PASS default scopes: #/learn #/today #/review #/graph → 0 background DOM/canvas/WebGL/chunks, original visuals intact')

  // ---------- 5. Enable 工作台 scope: layer mounts; disable: unmounts + releases WebGL ----------
  await openSettings(page)
  await settingsNav(page, 'appearance')
  await page.locator('[data-setting-switch="skin-scope-learn"]').click()
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').skinScopes?.learn === true)
  await backToApp(page)
  await go(page, '/learn', '.library-v8')
  await waitScifi(page, 'gravity-dots', 'light')
  assert.equal(await page.evaluate(() => document.querySelector('[data-scifi-layer]')?.getAttribute('data-scifi-page')), 'learn')
  const learnActive = await page.evaluate(() => ({
    workspaceBg: getComputedStyle(document.querySelector('.workspace')).backgroundColor,
    libraryBackdrop: getComputedStyle(document.querySelector('.library')).backdropFilter || getComputedStyle(document.querySelector('.library')).webkitBackdropFilter,
  }))
  assert.equal(learnActive.workspaceBg, 'rgba(0, 0, 0, 0)')
  assert.match(learnActive.libraryBackdrop, /blur\(/)
  const loseBefore = await page.evaluate(() => window.__loseCalls)
  await openSettings(page)
  await settingsNav(page, 'appearance')
  await page.locator('[data-setting-switch="skin-scope-learn"]').click()
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').skinScopes?.learn === false)
  await backToApp(page)
  await page.locator('.library-v8').waitFor()
  await page.waitForFunction(() => !document.documentElement.dataset.skinBg && !document.querySelector('[data-scifi-layer]'))
  await page.waitForFunction((before) => window.__loseCalls > before, loseBefore)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.workspace')).backgroundColor === 'rgb(255, 255, 255)')
  assert.equal(await page.locator('[data-scifi-layer], [data-scifi-layer] canvas').count(), 0)
  console.log('PASS 工作台 scope on → sci-fi layer + glass cards; off → unmounted, WebGL released, opaque visuals restored')

  // ---------- 6. Refresh persistence + per-account isolation ----------
  await go(page, '/index', '.index-page')
  await waitScifi(page, 'gravity-dots', 'light')
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.index-page').waitFor()
  await waitScifi(page, 'gravity-dots', 'light')
  const persisted = await page.evaluate(() => ({
    skin: JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}'),
    scopes: JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').skinScopes,
  }))
  assert.equal(persisted.skin.skinId, 'gravity-dots')
  assert.deepEqual(persisted.scopes, { index: true, learn: false, graph: false, today: false, review: false })
  console.log('PASS refresh persistence: gravity-dots + default scopes survive reload on #/index')

  const originalSkin = await page.evaluate(() => localStorage.getItem('attention_skin_v1:unified'))
  const otherToken = issue('unified-other')
  await page.evaluate((value) => localStorage.setItem('lumina_bearer_token', value), otherToken)
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.index-page').waitFor()
  await page.waitForFunction(() => !document.documentElement.dataset.skinBg && !document.querySelector('[data-scifi-layer]'))
  await wait(250)
  assert.equal(await page.locator('[data-scifi-layer], [data-scifi-layer] canvas').count(), 0)
  const otherState = await page.evaluate(() => ({
    skin: localStorage.getItem('attention_skin_v1:unified-other'),
    original: localStorage.getItem('attention_skin_v1:unified'),
    heroBackdrop: getComputedStyle(document.querySelector('.index-hero')).backdropFilter || getComputedStyle(document.querySelector('.index-hero')).webkitBackdropFilter,
    pageBg: getComputedStyle(document.querySelector('.index-page')).backgroundColor,
  }))
  assert.equal(otherState.skin, null)
  assert.equal(otherState.original, originalSkin)
  assert.equal(otherState.heroBackdrop, 'none')
  assert.notEqual(otherState.pageBg, 'rgba(0, 0, 0, 0)')
  await page.evaluate((value) => localStorage.setItem('lumina_bearer_token', value), token)
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.index-page').waitFor()
  await waitScifi(page, 'gravity-dots', 'light')
  console.log('PASS account switch isolation: other tenant defaults clean, original user skin restores on switch back')

  // ---------- 7. Dark theme + 深空极光波: live theme/skin switch, glass contrast + dark screenshot ----------
  await openSettings(page)
  await settingsNav(page, 'appearance')
  await page.getByRole('radio', { name: '深色' }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await page.locator('[data-skin-id="aurora-waves"]').click()
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}').skinId === 'aurora-waves')
  await backToApp(page)
  await page.locator('.index-page').waitFor()
  await waitScifi(page, 'aurora-waves', 'dark')
  const darkGlass = await page.evaluate(() => {
    const rail = getComputedStyle(document.querySelector('.rail'))
    const hero = getComputedStyle(document.querySelector('.index-hero'))
    const field = getComputedStyle(document.querySelector('.prompt-bar__field'))
    const page = getComputedStyle(document.querySelector('.index-page'))
    const layer = document.querySelector('[data-scifi-layer]')
    return {
      theme: document.documentElement.dataset.theme,
      skinBg: document.documentElement.dataset.skinBg,
      layerTheme: layer?.getAttribute('data-scifi-theme'),
      railBg: rail.backgroundColor, railBlur: rail.backdropFilter || rail.webkitBackdropFilter,
      heroBg: hero.backgroundColor, heroColor: hero.color, heroBlur: hero.backdropFilter || hero.webkitBackdropFilter,
      fieldBg: field.backgroundColor, fieldBlur: field.backdropFilter || field.webkitBackdropFilter,
      pageBg: page.backgroundColor,
    }
  })
  assert.equal(darkGlass.theme, 'dark')
  assert.equal(darkGlass.skinBg, 'true')
  assert.equal(darkGlass.layerTheme, 'dark')
  const darkAlpha = (bg, label) => {
    const match = bg.match(/rgba?\([^)]*,\s*([0-9.]+)\)$/)
    const alpha = match ? Number(match[1]) : 1
    assert.ok(alpha >= 0.34 && alpha <= 0.50, `${label} dark glass alpha ${alpha} must stay translucent: ${bg}`)
    return alpha
  }
  const railAlpha = darkAlpha(darkGlass.railBg, 'dark rail')
  const darkHeroAlpha = darkAlpha(darkGlass.heroBg, 'dark hero')
  const darkFieldAlpha = darkAlpha(darkGlass.fieldBg, 'dark prompt field')
  assert.ok(darkHeroAlpha >= 0.34 && darkFieldAlpha >= 0.34 && railAlpha >= 0.34)
  for (const [label, blur] of [['dark rail', darkGlass.railBlur], ['dark hero', darkGlass.heroBlur], ['dark field', darkGlass.fieldBlur]]) {
    assert.match(blur, /blur\(14px\)/, label + ' must blur 14px: ' + blur)
    assert.match(blur, /saturate\((?:1\.35|135%)\)/, label + ' must boost saturation: ' + blur)
  }
  assert.equal(darkGlass.heroColor, 'rgb(242, 237, 230)')
  assert.equal(darkGlass.pageBg, 'rgba(0, 0, 0, 0)')
  await page.mouse.move(1180, 420)
  await wait(900)
  await page.evaluate(() => document.fonts.ready)
  await wait(300)
  const darkShot = await page.screenshot({ path: join(shots, 'index-scifi-skin-dark.png'), animations: 'disabled', caret: 'hide' })
  const darkStats = pngStats(darkShot)
  assert.ok(darkStats.std > 0.7 || darkStats.distinct > 12, `dark bg canvas must be visibly drawn: ${JSON.stringify(darkStats)}`)
  console.log(`SHOT index-scifi-skin-dark: ${join(shots, 'index-scifi-skin-dark.png')} bg-clip mean=${darkStats.mean.toFixed(1)} std=${darkStats.std.toFixed(1)} colors=${darkStats.distinct}`)
  console.log('PASS dark theme 深空极光波: live theme/skin switch, translucent frosted foreground and readable light text')

  assert.deepEqual(run.errors, [], 'pageerror: ' + run.errors.join(' | '))
  assert.deepEqual(run.consoleErrors, [], 'console.error: ' + run.consoleErrors.join(' | '))
  assertNoExternal(requests.map((path) => base + path), origin, 'unified')
  console.log('PASS 0 pageerror / 0 console error / 0 external requests')
  await run.context.close()

  // ---------- 8. Custom image CSS injection rejection ----------
  const inject = await openPage(browser, base, token, { theme: 'light' })
  await inject.page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
  await inject.page.evaluate(() => {
    localStorage.setItem('attention_skin_v1:unified', JSON.stringify({
      skinId: 'custom', overlay: 0.4, blur: 2,
      customImage: 'data:image/png;base64,AAAA"); background: url("https://evil.example/x);',
    }))
    localStorage.setItem('attention.settings.v1:unified', JSON.stringify({
      skinScopes: { index: true, learn: true, graph: false, today: false, review: false },
    }))
  })
  await go(inject.page, '/index', '.index-page')
  await wait(320)
  const injected = await inject.page.evaluate(() => ({
    custom: document.querySelectorAll('[data-custom-bg], .custom-bg-image').length,
    skinBg: document.documentElement.dataset.skinBg ?? null,
    rootSkin: document.documentElement.dataset.skin ?? null,
    evil: [...document.querySelectorAll('*')].some((el) => /evil\.example/.test(getComputedStyle(el).backgroundImage)),
  }))
  assert.equal(injected.custom, 0, 'illegal custom image data URL must not render')
  assert.equal(injected.skinBg, null)
  assert.equal(injected.rootSkin, null)
  assert.equal(injected.evil, false, 'CSS injection payload must never reach computed styles')
  assert.deepEqual(inject.errors, [])
  assert.deepEqual(inject.consoleErrors, [])
  await inject.context.close()
  console.log('PASS custom image data URL rejects quotes/parens/semicolon CSS injection payloads')

  // ---------- 9. Settings plugin switches intercept real business features ----------
  const plug = await openPage(browser, base, token, { theme: 'light' })
  const pp = plug.page
  await pp.goto(base + '/#/learn', { waitUntil: 'networkidle' })
  await pp.locator('.library-v8').waitFor()
  await openSettings(pp)
  await settingsNav(pp, 'plugins')
  await pp.locator('[data-setting-switch="plugin-switch-vibe"]').click()
  await pp.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').plugins?.vibe === false)
  await pp.locator('[data-setting-switch="plugin-switch-obsidian"]').click()
  await pp.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').plugins?.obsidian === false)
  await pp.locator('[data-setting-switch="plugin-switch-fsrs"]').click()
  await pp.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').plugins?.fsrs === false)
  await settingsNav(pp, 'library-settings')
  const obsidianText = await pp.locator('[data-obsidian-disabled]').innerText()
  assert.match(obsidianText, /已在「设置 → 插件」中关闭/)
  assert.equal(await pp.locator('[data-obsidian-export]').count(), 0, 'plugin-off must hide Obsidian export')
  assert.equal(await pp.locator('[data-obsidian-file]').count(), 0, 'plugin-off must hide Obsidian import input')
  assert.equal(await pp.locator('[data-obsidian-preview]').count(), 0, 'plugin-off must hide Obsidian preview')
  await pp.locator('[data-open-plugins]').click()
  await pp.locator('[data-settings-section="plugins"]').waitFor()
  await pp.evaluate(() => { location.hash = '/index' })
  await pp.locator('.index-page').waitFor()
  const vibeStart = plug.requests.length
  assert.equal(await pp.locator('.vibe-home').count(), 0, 'Vibe home panels stay unmounted while plugin is off')
  await pp.locator('.search-input').fill('光学')
  await pp.locator('.prompt-bar__send').click()
  await pp.locator('.index-ai').waitFor()
  await pp.locator('[data-vibe-off]').waitFor()
  await wait(220)
  assert.deepEqual(plug.requests.slice(vibeStart).filter((path) => path.startsWith('/v3/vibe')), [],
    'vibe plugin off must not start Vibe topics/suggestions')
  await pp.evaluate(() => { location.hash = '/review' })
  await pp.locator('.review-page').waitFor()
  const paused = pp.locator('[data-fsrs-paused]')
  await paused.waitFor()
  assert.match(await paused.innerText(), /FSRS-6 复习模块已在插件设置中暂停/)
  await pp.locator('[data-enable-fsrs]').click()
  await pp.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').plugins?.fsrs === true)
  await paused.waitFor({ state: 'detached' })
  assert.deepEqual(plug.errors, [])
  assert.deepEqual(plug.consoleErrors, [])
  await plug.context.close()
  console.log('PASS plugin switches intercept Vibe, Obsidian import/export and FSRS review with one-click re-enable')
  console.log('V104_UNIFIED_E2E_OK')
}, undefined, { localOnly: true })
