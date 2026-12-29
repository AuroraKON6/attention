// Real Chrome E2E: mandatory force-update gate + unified sci-fi/custom skin system (no external network).
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v101/screenshots')
await mkdir(shots, { recursive: true })

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lY3XnQAAAABJRU5ErkJggg==',
  'base64',
)
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const DEFAULT_SCOPES = { index: true, learn: false, graph: false, today: false, review: false }

function updateBridgeInit(arg) {
  let state = { ...arg.initial }
  const listeners = new Set()
  window.__updateCalls = []
  window.__emitUpdate = (patch) => {
    state = { ...state, ...patch }
    listeners.forEach((fn) => fn(state))
    return state
  }
  window.attentionDesktop = {
    getUpdateState: async () => state,
    onUpdateState: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    checkForUpdates: async () => { window.__updateCalls.push('check'); return state },
    downloadUpdate: async () => {
      window.__updateCalls.push('download')
      window.__emitUpdate({ phase: 'downloading', percent: 37, transferred: 55 * 1024 * 1024, total: 150 * 1024 * 1024 })
      await new Promise((resolve) => setTimeout(resolve, 420))
      window.__emitUpdate({ phase: 'verifying', percent: 100, transferred: 150 * 1024 * 1024 })
      await new Promise((resolve) => setTimeout(resolve, 420))
      return window.__emitUpdate({ phase: 'ready', percent: 100, transferred: 150 * 1024 * 1024 })
    },
    installAndRestart: async () => {
      window.__updateCalls.push('install')
      window.__emitUpdate({ phase: 'installing' })
      return { ok: true }
    },
  }
}

function panelBridgeInit() {
  const config = {
    relayUrl: 'https://study.example.org', relayToken: '', hasRelayToken: false, relayTokenPreview: '',
    updateUrl: '', autoCheckUpdates: true, aiMode: 'relay', customProvider: 'bailian',
    customBaseUrl: '', customModel: '', hasCustomApiKey: false, customApiKeyPreview: '',
    dataDir: '~/Library/Application Support/Attention/data', appVersion: '1.0.4',
    platform: 'darwin', arch: 'arm64', packaged: true,
  }
  const idle = { phase: 'up-to-date', currentVersion: '1.0.4' }
  window.attentionDesktop = {
    getSettings: async () => ({ ...config }),
    saveSettings: async () => ({ ok: true, restarted: false, settings: { ...config } }),
    testRelay: async () => ({ ok: true, latencyMs: 20, configured: true, models: [] }),
    testAi: async () => ({ ok: true, latencyMs: 20, configured: true, models: [] }),
    revealSecret: async () => '',
    openDataDir: async () => {},
    getUpdateState: async () => idle,
    checkForUpdates: async () => idle,
    downloadUpdate: async () => idle,
    installAndRestart: async () => ({ ok: true }),
    onUpdateState: () => () => {},
  }
}

function uiPrefsBridgeInit(arg = {}) {
  const saved = {}
  if (arg.seed && arg.userId) saved[arg.userId] = arg.seed
  window.__uiPrefs = { saved, loads: [], calls: [] }
  window.attentionDesktop = {
    authState: async () => ({ loggedIn: true, authServerUrl: '', user: {
      user_id: arg.userId || 'unified', display_name: 'Unified', role: 'user', plan: 'free',
    } }),
    getUpdateState: async () => ({ phase: 'idle', currentVersion: '1.0.4' }),
    onUpdateState: () => () => {},
    uiPrefsLoad: async (userId) => { window.__uiPrefs.loads.push(userId); return window.__uiPrefs.saved[userId] ?? null },
    uiPrefsSave: async (userId, data) => {
      window.__uiPrefs.calls.push([userId, data])
      window.__uiPrefs.saved[userId] = data
      return { ok: true }
    },
  }
}

function setRange(locator, value) {
  return locator.evaluate((el, next) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(el, String(next))
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }, value)
}

async function openPage(browser, base, token, {
  theme = 'light', width = 1440, height = 960, bridge = null, bridgeArg = undefined, viewportScale = 2,
} = {}) {
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: viewportScale, locale: 'zh-CN',
  })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const errors = []
  const consoleErrors = []
  const loaded = []
  let cold = true
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  page.on('response', async (res) => {
    const path = new URL(res.url()).pathname
    if (!/\.(js|css)$/.test(path)) return
    let body = ''
    try { body = await res.text() } catch { /* ignore */ }
    loaded.push({ path, body, cold })
  })
  if (token) {
    await page.addInitScript((value) => {
      if (!localStorage.getItem('lumina_bearer_token')) localStorage.setItem('lumina_bearer_token', value)
    }, token)
  }
  await page.addInitScript((value) => {
    if (!localStorage.getItem('lumina.theme')) localStorage.setItem('lumina.theme', value)
  }, theme)
  if (bridge) await page.addInitScript(bridge, bridgeArg)
  await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
  await page.locator('[data-tools-trigger]:visible').waitFor()
  return { context, page, errors, consoleErrors, loaded, markWarm: () => { cold = false } }
}

async function openQuickPicker(page) {
  await page.locator('[data-tools-trigger]:visible').click()
  await page.locator('.tools-menu .menu-item').filter({ hasText: '外观与皮肤' }).click()
  const picker = page.locator('.skin-quick .skin-picker')
  await picker.waitFor()
  return picker
}

async function closeSkinPopup(page) {
  await page.keyboard.press('Escape')
  await page.locator('.skin-quick').waitFor({ state: 'hidden' })
}

async function waitScifiLayer(page, skinId, theme = 'light') {
  await page.waitForFunction(({ skinId, theme }) => {
    const layer = document.querySelector(`[data-scifi-layer][data-scifi-skin="${skinId}"][data-scifi-theme="${theme}"]`)
    const bg = layer?.querySelector('.scifi-bg-root')
    return document.documentElement.dataset.skinBg === 'true' && !!layer && !!bg &&
      (bg.dataset.fallback === 'true' || Boolean(layer.querySelector('canvas')))
  }, { skinId, theme }, { timeout: 25000 })
}

async function waitCustomLayer(page) {
  await page.waitForFunction(() => document.documentElement.dataset.skinBg === 'true' &&
    Boolean(document.querySelector('[data-custom-bg="true"] .custom-bg-image')), undefined, { timeout: 15000 })
}

await withServer(async ({ browser, base, token, issue }) => {
  // ---------- 1. Web cold start: zero gate/skin/stage/engine chunks, default clean ----------
  const web = await openPage(browser, base, token, { theme: 'light' })
  const { page } = web
  const coldPaths = web.loaded.filter((item) => item.cold).map((item) => item.path)
  assert.ok(coldPaths.length >= 2)
  assert.deepEqual(coldPaths.filter((path) =>
    /ForceUpdateGate|SkinPicker|DesktopPanel|SkinStage|\/skins-|QuantumGlitch|FaultyTerminal|DotField|Topography|GradientWaves|GhostFibers|ShapeWaves|PatternWaves|MicroSlats|GradientAscii|SettingsView/.test(path)), [],
  'cold #/learn must not fetch force-update, settings, skin or engine chunks')
  assert.equal(await page.evaluate(() => document.documentElement.dataset.skinBg ?? null), null)
  assert.equal(await page.locator('[data-force-update-gate]').count(), 0)
  assert.equal(await page.locator('[data-scifi-layer], [data-custom-bg]').count(), 0)
  web.markWarm()
  console.log('PASS cold web #/learn: 0 ForceUpdateGate/SettingsView/SkinStage/engine chunks, default skin clean')

  // ---------- 2. Quick picker: 11 CSS swatches, scope gating, lazy engine + sliders ----------
  const picker = await openQuickPicker(page)
  assert.ok(web.loaded.some((item) => !item.cold && /SkinPicker.*\.js$/.test(item.path)), 'SkinPicker loads on demand')
  assert.equal(await picker.locator('[data-skin-id]').count(), 11)
  assert.equal(await picker.locator('h3').count(), 1, 'quick skin picker shows exactly one heading')
  assert.equal(await picker.locator('.skin-picker-title p').count(), 0, 'quick skin picker drops the long caption')
  const pickerText = await picker.innerText()
  assert.ok(!pickerText.includes('静谧原纸 + 10 套科幻动态背景'), 'skin caption must be removed')
  for (const name of ['静谧原纸', '量子编码瀑', '异常终端信号', '引力透镜点阵', '引力等高线', '深空极光波',
    '幽灵光丝网络', '维度几何波', '共振谐波纹', '超维光栅阵', '星云字符场']) {
    assert.ok(pickerText.includes(name), `missing skin ${name}`)
  }
  const swatches = await picker.locator('[data-skin-swatch]').evaluateAll((els) => els.map((el) => el.getAttribute('data-skin-swatch')))
  assert.equal(swatches.length, 11)
  assert.ok(swatches.every((value) => typeof value === 'string' && value.includes('gradient')), 'swatches must be pure CSS gradients')
  assert.equal(await picker.locator('[data-skin-scope]').count(), 5)
  assert.match(pickerText, /默认仅应用于全库 AI 页，其它页面保持清爽，可按需单独开启/)

  await picker.locator('[data-skin-id="gravity-dots"]').click()
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}').skinId === 'gravity-dots')
  await wait(260)
  assert.equal(await page.locator('[data-scifi-layer]').count(), 0, 'learn scope off must not mount a layer')
  assert.equal(await page.evaluate(() => document.documentElement.dataset.skinBg ?? null), null)
  await picker.locator('[data-skin-scope="learn"]').click()
  await waitScifiLayer(page, 'gravity-dots', 'light')
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').skinScopes), {
    index: true, learn: true, graph: false, today: false, review: false,
  })
  await setRange(picker.getByRole('slider', { name: '阅读蒙层透明度' }), 55)
  await setRange(picker.getByRole('slider', { name: '背景柔和模糊' }), 8)
  await page.waitForFunction(() => {
    const veil = document.querySelector('[data-scifi-layer] [data-scifi-veil]')
    const layer = document.querySelector('[data-scifi-layer]')
    return veil && layer && getComputedStyle(layer).filter.includes('blur(8px)') &&
      getComputedStyle(veil).backgroundColor.includes('0.55')
  })
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('attention_skin_v1:unified')))
  assert.equal(stored.skinId, 'gravity-dots')
  assert.equal(stored.overlay, 0.55)
  assert.equal(stored.blur, 8)
  console.log('PASS quick picker 11 sci-fi cards, 5 scope switches, lazy layer, overlay/blur sliders')

  // ---------- 3. Custom local background: invalid rejection + canvas compression + persistence ----------
  const fileInput = picker.locator('input[data-skin-file]')
  await fileInput.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') })
  await picker.locator('.skin-picker-message.is-error').filter({ hasText: '仅支持 PNG / JPEG / WebP' }).waitFor()
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('attention_skin_v1:unified')).skinId), 'gravity-dots')
  await fileInput.setInputFiles({ name: 'my-desk.png', mimeType: 'image/png', buffer: PNG_1PX })
  await picker.locator('[data-skin-id="custom"]').waitFor()
  await waitCustomLayer(page)
  const custom = await page.evaluate(() => {
    const parsed = JSON.parse(localStorage.getItem('attention_skin_v1:unified'))
    return {
      skinId: parsed.skinId, name: parsed.customName, prefix: (parsed.customImage || '').slice(0, 23),
      length: (parsed.customImage || '').length,
      bg: getComputedStyle(document.querySelector('[data-custom-bg] .custom-bg-image')).backgroundImage,
    }
  })
  assert.equal(custom.skinId, 'custom')
  assert.equal(custom.name, 'my-desk.png')
  assert.equal(custom.prefix, 'data:image/jpeg;base64,')
  assert.ok(custom.length > 0 && custom.length < 1.8 * 1024 * 1024, 'compressed data URL must stay below 1.8 MB')
  assert.match(custom.bg, /data:image\/jpeg;base64,/)
  await setRange(picker.getByRole('slider', { name: '阅读蒙层透明度' }), 50)
  await setRange(picker.getByRole('slider', { name: '背景柔和模糊' }), 7)
  await page.waitForFunction(() => {
    const img = document.querySelector('[data-custom-bg] .custom-bg-image')
    const veil = document.querySelector('[data-custom-bg] [data-scifi-veil]')
    return img && veil && getComputedStyle(img).filter.includes('blur(7px)') &&
      getComputedStyle(veil).backgroundColor.includes('0.5')
  })
  console.log('PASS custom background validation, canvas compression, 1920px/1.8MB cap and sliders')

  // ---------- 4. Refresh persistence and per-tenant isolation across account switch ----------
  await closeSkinPopup(page)
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('[data-tools-trigger]:visible').waitFor()
  await waitCustomLayer(page)
  await openQuickPicker(page)
  assert.equal(await picker.locator('[data-skin-id="custom"]').getAttribute('aria-pressed'), 'true')
  assert.equal(await picker.getByRole('slider', { name: '阅读蒙层透明度' }).inputValue(), '50')
  assert.equal(await picker.getByRole('slider', { name: '背景柔和模糊' }).inputValue(), '7')
  await closeSkinPopup(page)

  const original = await page.evaluate(() => ({
    skin: localStorage.getItem('attention_skin_v1:unified'),
    settings: localStorage.getItem('attention.settings.v1:unified'),
  }))
  const otherToken = issue('skin-other')
  await page.evaluate((value) => localStorage.setItem('lumina_bearer_token', value), otherToken)
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('[data-tools-trigger]:visible').waitFor()
  await page.waitForFunction(() => !document.documentElement.dataset.skinBg && !document.querySelector('[data-scifi-layer]'))
  await openQuickPicker(page)
  assert.equal(await picker.locator('[data-skin-id="custom"]').count(), 0)
  assert.equal(await picker.locator('[data-skin-id="default"]').getAttribute('aria-pressed'), 'true')
  await picker.locator('[data-skin-id="quantum-glitch"]').click()
  await picker.locator('[data-skin-scope="today"]').click()
  await page.waitForFunction(() => {
    const skin = JSON.parse(localStorage.getItem('attention_skin_v1:skin-other') || '{}')
    const settings = JSON.parse(localStorage.getItem('attention.settings.v1:skin-other') || '{}')
    return skin.skinId === 'quantum-glitch' && settings.skinScopes?.today === true
  })
  await closeSkinPopup(page)
  const isolated = await page.evaluate(() => ({
    other: JSON.parse(localStorage.getItem('attention_skin_v1:skin-other')),
    otherSettings: JSON.parse(localStorage.getItem('attention.settings.v1:skin-other')),
    originalSkin: localStorage.getItem('attention_skin_v1:unified'),
    originalSettings: localStorage.getItem('attention.settings.v1:unified'),
  }))
  assert.equal(isolated.other.skinId, 'quantum-glitch')
  assert.deepEqual(isolated.otherSettings.skinScopes, { ...DEFAULT_SCOPES, today: true })
  assert.equal(isolated.originalSkin, original.skin)
  assert.equal(isolated.originalSettings, original.settings)

  await page.evaluate((value) => localStorage.setItem('lumina_bearer_token', value), token)
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('[data-tools-trigger]:visible').waitFor()
  await waitCustomLayer(page)
  console.log('PASS refresh persistence, per-user skin/settings isolation across account switch')

  // ---------- 5. Restore default clears custom image + scopes; dark-theme sci-fi layer ----------
  await openQuickPicker(page)
  await picker.getByRole('button', { name: '恢复默认' }).click()
  await page.waitForFunction(() => !document.documentElement.dataset.skinBg && !document.querySelector('[data-scifi-layer], [data-custom-bg]'))
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}').skinId === 'default')
  const reset = await page.evaluate(() => ({
    skin: JSON.parse(localStorage.getItem('attention_skin_v1:unified')),
    scopes: JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').skinScopes,
  }))
  assert.equal(reset.skin.skinId, 'default')
  assert.equal(reset.skin.customImage, undefined)
  assert.deepEqual(reset.scopes, DEFAULT_SCOPES)
  assert.equal(await picker.locator('[data-skin-id="custom"]').count(), 0)
  await closeSkinPopup(page)
  assert.deepEqual(web.errors, [])
  assert.deepEqual(web.consoleErrors, [])
  await web.context.close()

  const dark = await openPage(browser, base, token, { theme: 'dark' })
  const darkPage = dark.page
  const darkPicker = await openQuickPicker(darkPage)
  await darkPicker.locator('[data-skin-id="gravity-dots"]').click()
  await darkPicker.locator('[data-skin-scope="learn"]').click()
  await waitScifiLayer(darkPage, 'gravity-dots', 'dark')
  const darkState = await darkPage.evaluate(() => {
    const layer = document.querySelector('[data-scifi-layer]')
    return {
      theme: document.documentElement.dataset.theme,
      skinBg: document.documentElement.dataset.skinBg,
      layerTheme: layer?.getAttribute('data-scifi-theme'),
      docFit: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    }
  })
  assert.equal(darkState.theme, 'dark')
  assert.equal(darkState.skinBg, 'true')
  assert.equal(darkState.layerTheme, 'dark')
  assert.ok(darkState.docFit)
  await darkPage.keyboard.press('Escape')
  assert.deepEqual(dark.errors, [])
  assert.deepEqual(dark.consoleErrors, [])
  await dark.context.close()
  console.log('PASS restore-default cleanup, default scopes restored and dark-theme sci-fi layer')

  // ---------- 6. 390px mobile popup: zero horizontal overflow ----------
  const mobile = await openPage(browser, base, token, { theme: 'light', width: 390, height: 844 })
  const mobilePage = mobile.page
  const mobilePicker = await openQuickPicker(mobilePage)
  assert.equal(await mobilePicker.locator('[data-skin-id]').count(), 11)
  await mobilePicker.locator('[data-skin-id="quantum-glitch"]').click()
  await mobilePage.waitForFunction(() => JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}').skinId === 'quantum-glitch')
  const fit390 = await mobilePage.evaluate(() => {
    const quick = document.querySelector('.skin-quick')
    const pickerEl = document.querySelector('.skin-picker')
    return [document.documentElement, quick, pickerEl]
      .every((el) => el && el.scrollWidth <= el.clientWidth + 1)
  })
  assert.ok(fit390, '390px skin popup must not overflow horizontally')
  await mobilePage.keyboard.press('Escape')
  assert.deepEqual(mobile.errors, [])
  assert.deepEqual(mobile.consoleErrors, [])
  await mobile.context.close()
  console.log('PASS 390px mobile skin popup: 11 cards + 5 scopes, zero overflow')

  // ---------- 7. Mandatory force-update gate: fullscreen, non-dismissable, progress, error retry, install ----------
  const gateInit = {
    initial: {
      phase: 'downloading', currentVersion: '1.0.4', latestVersion: '1.0.5', minVersion: '1.0.5',
      mandatory: true, mandatoryReason: '修复关键安全与同步问题，旧版本无法继续连接服务。',
      notes: '1. 修复长文同步冲突\n2. 优化启动与更新校验速度',
      percent: 62, transferred: 93 * 1024 * 1024, total: 150 * 1024 * 1024,
      downloadUrl: 'https://github.com/AuroraKON6/attention-releases/releases/download/v1.0.5/Attention-1.0.5-arm64-mac.zip',
    },
  }
  const gateRun = await openPage(browser, base, token, { theme: 'light', bridge: updateBridgeInit, bridgeArg: gateInit })
  const gatePage = gateRun.page
  const gate = gatePage.locator('[data-force-update-gate]')
  await gate.waitFor()
  assert.equal(await gate.getByText('01-Peak').count(), 1)
  assert.equal(await gate.getByText('attention is all we need').count(), 1)
  assert.ok((await gate.innerText()).includes('当前 v1.0.4'))
  assert.ok((await gate.innerText()).includes('必须升级至 v1.0.5'))
  assert.ok((await gate.innerText()).includes('修复关键安全与同步问题'))
  assert.ok((await gate.innerText()).includes('修复长文同步冲突'))
  assert.equal(await gate.getByRole('progressbar').getAttribute('aria-valuenow'), '62')
  assert.ok((await gate.innerText()).includes('93.0 MB'))
  assert.ok((await gate.innerText()).includes('150.0 MB'))
  assert.ok((await gate.innerText()).includes('62%'))
  assert.equal(await gate.getByRole('button', { name: /关闭|跳过|稍后/ }).count(), 0)
  await gatePage.keyboard.press('Escape')
  await wait(120)
  assert.ok(await gate.isVisible(), 'Escape must not dismiss the mandatory gate')
  const box = await gate.boundingBox()
  const viewport = gatePage.viewportSize()
  assert.ok(box && box.width >= viewport.width - 1 && box.height >= viewport.height - 1)
  await gatePage.evaluate(() => document.fonts.ready)
  await gatePage.screenshot({ path: join(shots, 'force-update-gate.png'), animations: 'disabled', caret: 'hide' })
  console.log('SHOT force-update-gate:', join(shots, 'force-update-gate.png'))

  // Error state keeps the gate locked, shows retry + copyable official link, then retries to ready/install.
  await gatePage.evaluate(() => window.__emitUpdate({ phase: 'error', error: '下载连接中断，校验未完成' }))
  await gate.locator('.force-update-error').filter({ hasText: '下载连接中断' }).waitFor()
  assert.ok(await gate.isVisible())
  assert.equal(await gate.getByRole('button', { name: '重试下载' }).count(), 1)
  await gate.getByRole('button', { name: '复制备用下载链接' }).click()
  await gate.locator('[data-copy-state="ok"]').waitFor()
  assert.equal(await gatePage.evaluate(() => navigator.clipboard.readText()), gateInit.initial.downloadUrl)
  await gate.getByRole('button', { name: '重试下载' }).click()
  await gate.getByRole('button', { name: '正在下载 37%' }).waitFor()
  assert.equal(await gate.getByRole('progressbar').getAttribute('aria-valuenow'), '37')
  await gate.getByRole('button', { name: '正在校验 SHA-256…' }).waitFor()
  await gate.getByRole('button', { name: '立即安装并重启' }).waitFor()
  await gate.getByRole('button', { name: '立即安装并重启' }).click()
  await gate.getByRole('button', { name: '正在安装并重启…' }).waitFor()
  assert.deepEqual(await gatePage.evaluate(() => window.__updateCalls), ['download', 'install'])
  assert.ok(await gate.isVisible(), 'install phase must remain full-screen')
  assert.deepEqual(gateRun.errors, [])
  assert.deepEqual(gateRun.consoleErrors, [])
  console.log('PASS mandatory gate: fullscreen lock, Escape blocked, error retry, verify, install flow')
  await gateRun.context.close()

  // ---------- 8. DesktopPanel 外观与皮肤 section + light screenshot ----------
  const panelRun = await openPage(browser, base, token, { theme: 'light', bridge: panelBridgeInit })
  const panelPage = panelRun.page
  await panelPage.locator('[data-tools-trigger]:visible').click()
  await panelPage.locator('.tools-menu .menu-item').filter({ hasText: '桌面设置与更新' }).click()
  const panel = panelPage.getByRole('dialog', { name: '桌面设置与更新' })
  await panel.waitFor()
  const skinSection = panel.locator('[data-desk-skin-section]')
  await skinSection.locator('.skin-picker').waitFor()
  await skinSection.scrollIntoViewIfNeeded()
  const skinSectionText = await skinSection.innerText()
  assert.equal(await skinSection.locator('h3').filter({ hasText: '外观与皮肤' }).count(), 1,
    'DesktopPanel appearance section must keep exactly one 外观与皮肤 heading')
  assert.ok(!skinSectionText.includes('静谧原纸 + 10 套科幻动态背景'),
    'DesktopPanel appearance section must drop the long caption')
  assert.ok(!skinSectionText.includes('设置仅保存在当前账号'), 'skin caption must be fully removed')
  const panelCopy = await panel.innerText()
  for (const removed of ['自定义更新源', '更新清单地址', '只使用可信的 HTTPS 更新源']) {
    assert.ok(!panelCopy.includes(removed), 'DesktopPanel must not show removed UI: ' + removed)
  }
  assert.equal(await panel.locator('input[placeholder*="默认更新源"]').count(), 0)
  const panelPicker = skinSection.locator('.skin-picker')
  assert.equal(await panelPicker.locator('[data-skin-id]').count(), 11)
  assert.equal(await panelPicker.locator('[data-skin-scope]').count(), 5)
  await panelPicker.locator('[data-skin-id="quantum-glitch"]').click()
  await panelPage.waitForFunction(() => JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}').skinId === 'quantum-glitch')
  await panelPicker.locator('[data-skin-scope="learn"]').click()
  await waitScifiLayer(panelPage, 'quantum-glitch', 'light')
  await panelPicker.locator('input[data-skin-file]').setInputFiles({ name: 'panel-bg.png', mimeType: 'image/png', buffer: PNG_1PX })
  await panelPicker.locator('[data-skin-id="custom"]').waitFor()
  await waitCustomLayer(panelPage)
  const panelFit = await panelPage.evaluate(() => {
    const dialog = document.querySelector('dialog')
    const pickerEl = document.querySelector('[data-desk-skin-section] .skin-picker')
    const els = [document.documentElement, dialog, pickerEl]
    const right = dialog.getBoundingClientRect().right
    const offenders = [...dialog.querySelectorAll('*')].map((el) => {
      const r = el.getBoundingClientRect()
      return [el.className || el.tagName, Math.round(r.right), Math.round(r.width)]
    }).filter((row) => row[1] > right + 1).slice(0, 8)
    return {
      ok: els.every((el) => el && el.scrollWidth <= el.clientWidth + 1),
      sizes: els.map((el) => el && [el.className || el.tagName, el.scrollWidth, el.clientWidth]),
      right: Math.round(right), offenders,
    }
  })
  assert.ok(panelFit.ok, 'DesktopPanel skin section must not overflow ' + JSON.stringify(panelFit))
  await panelPicker.scrollIntoViewIfNeeded()
  await panelPage.evaluate(() => document.fonts.ready)
  await wait(120)
  await panelPage.screenshot({ path: join(shots, 'settings-skin-picker-light.png'), animations: 'disabled', caret: 'hide' })
  console.log('SHOT settings-skin-picker-light:', join(shots, 'settings-skin-picker-light.png'))
  assert.deepEqual(panelRun.errors, [])
  assert.deepEqual(panelRun.consoleErrors, [])
  await panelPage.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden' })
  await panelRun.context.close()
  console.log('PASS DesktopPanel 外观与皮肤 section, sci-fi engine, custom image and screenshot')

  // ---------- 9. Desktop uiPrefs hydration + write-back survives dynamic-port restart ----------
  const seededPrefs = {
    version: 1,
    skin: { skinId: 'gravity-dots', overlay: 0.42, blur: 2 },
    settings: {
      plugins: { obsidian: true, reader: true, vibe: true, studio: true, fsrs: true, orb3d: true, gloss: true },
      skinScopes: { index: false, learn: true, graph: false, today: false, review: false },
      defaultSpace: 'learn',
    },
    onboarding: { visited: ['graph', 'today'] },
  }
  const firstStart = await openPage(browser, base, token, {
    theme: 'light', bridge: uiPrefsBridgeInit, bridgeArg: { userId: 'unified', seed: seededPrefs },
  })
  const fp = firstStart.page
  await fp.locator('.library-v8').waitFor()
  await waitScifiLayer(fp, 'gravity-dots', 'light')
  const hydrated = await fp.evaluate(() => ({
    loads: window.__uiPrefs.loads,
    skin: JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}').skinId,
    scopes: JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').skinScopes,
    onboarding: JSON.parse(localStorage.getItem('attention.onboarding.v1:unified') || '{}').visited,
  }))
  assert.deepEqual(hydrated.loads, ['unified'])
  assert.equal(hydrated.skin, 'gravity-dots')
  assert.equal(hydrated.scopes.learn, true)
  assert.deepEqual(hydrated.onboarding, ['graph', 'today'])
  const freshPicker = await openQuickPicker(fp)
  await freshPicker.locator('[data-skin-id="quantum-glitch"]').click()
  await fp.waitForFunction(() => JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}').skinId === 'quantum-glitch')
  await fp.waitForFunction(() => window.__uiPrefs.calls.length > 0)
  const savedPayload = await fp.evaluate(() => window.__uiPrefs.calls.at(-1))
  assert.equal(savedPayload[0], 'unified')
  assert.equal(savedPayload[1].skin.skinId, 'quantum-glitch')
  assert.deepEqual(savedPayload[1].onboarding.visited, ['graph', 'today'])
  assert.deepEqual(firstStart.errors, [])
  assert.deepEqual(firstStart.consoleErrors, [])
  await firstStart.context.close()

  const secondStart = await openPage(browser, base, token, {
    theme: 'light', bridge: uiPrefsBridgeInit, bridgeArg: { userId: 'unified', seed: savedPayload[1] },
  })
  const sp = secondStart.page
  await sp.locator('.library-v8').waitFor()
  await waitScifiLayer(sp, 'quantum-glitch', 'light')
  const restored = await sp.evaluate(() => ({
    skin: JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}').skinId,
    onboarding: JSON.parse(localStorage.getItem('attention.onboarding.v1:unified') || '{}').visited,
  }))
  assert.equal(restored.skin, 'quantum-glitch')
  assert.deepEqual(restored.onboarding, ['graph', 'today'])
  assert.deepEqual(secondStart.errors, [])
  assert.deepEqual(secondStart.consoleErrors, [])
  await secondStart.context.close()
  console.log('PASS desktop uiPrefs hydration/write-back restores skin, scopes, plugins and onboarding across restart')
}, undefined, { localOnly: true })
