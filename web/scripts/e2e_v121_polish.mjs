// Attention v1.2.1 UI polish E2E: translucent sci-fi glass, clean login gate,
// singleton appearance heading and no custom update feed UI. Real web/dist + Chrome.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = process.env.V121_OUT_DIR || join(root, '.orch/runs/run-attention-v121-polish/screenshots')
await mkdir(shots, { recursive: true })
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const HEADING = '外观与皮肤'
const REMOVED_CAPTION = '静谧原纸 + 10 套科幻动态背景'

async function startAuthRelay() {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  }
  const testAccounts = [
    { user_id: 'test_admin', username: 'admin', email: 'admin@attention.app', phone: '13800138000', display_name: '测试管理员', role: 'admin', is_test: true, plan: 'pro', plan_until: null, ai_unlimited: true },
    { user_id: 'test_learner_1', username: 'learner1', email: 'learner1@attention.app', phone: '13800138001', display_name: '林同学（测试号 1）', role: 'user', is_test: true, plan: 'free', plan_until: null, ai_unlimited: false },
    { user_id: 'test_learner_2', username: 'learner2', email: 'learner2@attention.app', phone: '13800138002', display_name: '陈同学（测试号 2）', role: 'user', is_test: true, plan: 'pro', plan_until: null, ai_unlimited: true },
  ]
  const server = createServer((req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }
    const path = new URL(req.url, 'http://local').pathname
    if (path === '/auth/config') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        auth_required: true, channels: ['email', 'phone'], dev_otp: true,
        smtp_configured: false, sms_configured: false,
        password_login_enabled: true, otp_login_enabled: true, allow_self_register: true,
        test_accounts: testAccounts,
      }))
      return
    }
    res.writeHead(404, cors); res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

function desktopBridgeInit() {
  const config = {
    relayUrl: 'https://study.example.org', relayToken: '', hasRelayToken: false, relayTokenPreview: '',
    updateUrl: '', autoCheckUpdates: true, aiMode: 'relay', customProvider: 'bailian',
    customBaseUrl: '', customModel: '', hasCustomApiKey: false, customApiKeyPreview: '',
    dataDir: '~/Library/Application Support/Attention/data', appVersion: '1.2.0',
    platform: 'darwin', arch: 'arm64', packaged: true,
  }
  const idle = { phase: 'up-to-date', currentVersion: '1.2.0' }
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

function glassInfo(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return null
    const style = getComputedStyle(el)
    return { bg: style.backgroundColor, backdrop: style.backdropFilter || style.webkitBackdropFilter, color: style.color }
  }, selector)
}

function alphaOf(bg) {
  const match = bg.match(/rgba?\([^)]*,\s*([0-9.]+)\)$/) || bg.match(/\/\s*([0-9.]+)\)$/)
  return match ? Number(match[1]) : 1
}

async function assertGlassBox(page, selector, label, [min, max]) {
  const info = await glassInfo(page, selector)
  assert.ok(info, `${label} missing`)
  const alpha = alphaOf(info.bg)
  assert.ok(alpha >= min && alpha <= max, `${label} alpha ${alpha} must be in [${min}, ${max}]: ${info.bg}`)
  assert.match(info.backdrop, /blur\(14px\)/, `${label} must blur 14px: ${info.backdrop}`)
  assert.match(info.backdrop, /saturate\((?:1\.35|135%)\)/, `${label} must saturate 135%: ${info.backdrop}`)
  return { ...info, alpha }
}

async function waitScifiLayer(page, skinId, theme) {
  await page.waitForFunction(({ skinId, theme }) => {
    const layer = document.querySelector(`[data-scifi-layer][data-scifi-skin="${skinId}"][data-scifi-theme="${theme}"]`)
    const bg = layer?.querySelector('.scifi-bg-root')
    return document.documentElement.dataset.skinBg === 'true' && !!layer && !!bg &&
      (bg.dataset.fallback === 'true' || Boolean(layer.querySelector('canvas')))
  }, { skinId, theme }, { timeout: 25000 })
}

await withServer(async ({ browser, base, token, api }) => {
  await api('/v3/documents', {
    kind: 'note', title: 'NAS 备份方案说明', tags: ['实验'],
    markdown: '# NAS 备份方案说明\n\n## 备份策略\n每天增量备份，每周全量备份并校验哈希。',
  }, 'POST', 'unified')
  await api('/v3/documents', {
    kind: 'note', title: 'Mac mini 部署笔记', tags: ['实验'],
    markdown: '# Mac mini 部署笔记\n\n## 部署\n使用独立存储目录与定时任务。',
  }, 'POST', 'unified')

  // ---------- 1. Sci-fi dark & light index glass (4 foreground boxes, screenshots 01/02) ----------
  for (const [theme, file, range] of [
    ['dark', '01-index-glass-dark.png', [0.34, 0.50]],
    ['light', '02-index-glass-light.png', [0.38, 0.50]],
  ]) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    const errors = []
    const consoleErrors = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
    await page.addInitScript(({ token, theme }) => {
      localStorage.setItem('lumina_bearer_token', token)
      localStorage.setItem('lumina.theme', theme)
      localStorage.setItem('attention_skin_v1:unified', JSON.stringify({ skinId: 'nebula-ascii', overlay: 0.3, blur: 0 }))
      localStorage.setItem('attention.settings.v1:unified', JSON.stringify({
        skinScopes: { index: true, learn: false, graph: false, today: false, review: false },
      }))
    }, { token, theme })
    await page.goto(base + '/#/index', { waitUntil: 'networkidle' })
    await page.locator('.index-page').waitFor()
    await waitScifiLayer(page, 'nebula-ascii', theme)
    await page.locator('.vibe-suggestions .vibe-pill').first().waitFor()
    await page.waitForFunction(() => !document.querySelector('.index-wrap')?.classList.contains('is-searched'))
    const hero = await assertGlassBox(page, '.index-hero', `${theme} hero`, range)
    const field = await assertGlassBox(page, '.prompt-bar__field', `${theme} prompt field`, [range[0], 0.58])
    const hints = await assertGlassBox(page, '.index-hints', `${theme} shortcut pill`, [range[0] - 0.04, range[1]])
    const suggest = await assertGlassBox(page, '.vibe-home .vibe-suggestions', `${theme} suggestion card`, range)
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('search-input')), true,
      'index prompt autofocus explains its lifted focus glass alpha')
    assert.ok(field.alpha > hero.alpha, `focused prompt glass ${field.alpha} lifts above hero ${hero.alpha}`)
    assert.ok(suggest.alpha >= 0.34 && hints.alpha >= 0.36)
    assert.equal(hero.color, theme === 'dark' ? 'rgb(242, 237, 230)' : 'rgb(38, 33, 29)')
    assert.ok((await page.locator('.index-hero').innerText()).includes('想学什么？'))
    await page.mouse.move(1320, 120)
    await page.evaluate(() => document.fonts.ready)
    await wait(800)
    const filePath = join(shots, file)
    await page.screenshot({ path: filePath, animations: 'disabled', caret: 'hide' })
    assert.deepEqual(errors, [], `${theme} index pageerror: ` + errors.join(' | '))
    assert.deepEqual(consoleErrors, [], `${theme} index console.error: ` + consoleErrors.join(' | '))
    console.log(`SHOT ${file}:`, filePath, JSON.stringify({
      hero: hero.alpha, field: field.alpha, hints: hints.alpha, suggest: suggest.alpha,
    }))
    await context.close()
  }

  // ---------- 2. Clean login gate: no reserved test accounts, no auth server form, minimal status ----------
  const auth = await startAuthRelay()
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    const errors = []
    const consoleErrors = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
    await page.addInitScript(({ authUrl }) => {
      localStorage.setItem('lumina.theme', 'dark')
      localStorage.setItem('lumina.auth.baseUrl', authUrl)
    }, { authUrl: auth.url })
    await page.goto(base + '/#/learn')
    await page.locator('.auth-gate').waitFor()
    const status = page.locator('[data-auth-server-status]')
    await status.filter({ hasText: '已连接服务器' }).waitFor()
    assert.equal(await page.locator('.auth-collapse, .auth-account-card, #auth-server-url, .auth-server-body').count(), 0)
    assert.equal(await page.locator('.auth-status-dot.is-ok').count(), 1)
    const gateText = await page.locator('.auth-gate').innerText()
    for (const removed of [
      '预留测试账号', '测试管理员', 'admin@attention.app', 'learner1@attention.app', '点击邮箱或手机号',
      '认证服务器地址', 'Mac mini 认证服务地址', '应用并检测', 'http://127.0.0.1', '留空使用当前站点同源',
    ]) {
      assert.ok(!gateText.includes(removed), 'clean login gate must not show: ' + removed)
    }
    await page.evaluate(() => document.fonts.ready)
    await wait(320)
    const authPath = join(shots, '03-auth-clean.png')
    await page.screenshot({ path: authPath, animations: 'disabled', caret: 'hide' })
    assert.deepEqual(errors, [], 'auth pageerror: ' + errors.join(' | '))
    assert.deepEqual(consoleErrors, [], 'auth console.error: ' + consoleErrors.join(' | '))
    console.log('SHOT 03-auth-clean.png:', authPath)
    await context.close()

    // Unreachable auth server shows a soft warning dot and a minimal retry that recovers.
    const retryContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' })
    const retryPage = await retryContext.newPage()
    retryPage.setDefaultTimeout(15000)
    const retryErrors = []
    retryPage.on('pageerror', (e) => retryErrors.push(e.message))
    let blocked = true
    await retryPage.route((url) => url.origin === new URL(auth.url).origin && url.pathname === '/auth/config', (route) =>
      blocked ? route.abort('failed') : route.continue())
    await retryPage.addInitScript(({ authUrl }) => {
      localStorage.setItem('lumina.theme', 'light')
      localStorage.setItem('lumina.auth.baseUrl', authUrl)
    }, { authUrl: auth.url })
    await retryPage.goto(base + '/#/learn')
    await retryPage.locator('.auth-gate').waitFor()
    const retryStatus = retryPage.locator('[data-auth-server-status]')
    await retryStatus.filter({ hasText: '无法连接服务器' }).waitFor()
    assert.equal(await retryPage.locator('.auth-status-dot.is-warn').count(), 1)
    assert.equal(await retryPage.locator('.auth-collapse, #auth-server-url').count(), 0)
    blocked = false
    await retryPage.getByRole('button', { name: '重试', exact: true }).click()
    await retryStatus.filter({ hasText: '已连接服务器' }).waitFor()
    assert.equal(await retryPage.locator('.auth-status-dot.is-ok').count(), 1)
    assert.deepEqual(retryErrors, [], 'retry pageerror: ' + retryErrors.join(' | '))
    await retryContext.close()
    console.log('PASS login gate: clean layout, connected status, unreachable warning + retry recovery')
  } finally {
    await auth.close()
  }

  // ---------- 3. DesktopPanel: single appearance heading + no custom update feed (screenshots 04/05) ----------
  const panelContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
  const panelPage = await panelContext.newPage()
  panelPage.setDefaultTimeout(15000)
  const panelErrors = []
  const panelConsoleErrors = []
  panelPage.on('pageerror', (e) => panelErrors.push(e.message))
  panelPage.on('console', (msg) => { if (msg.type() === 'error') panelConsoleErrors.push(msg.text()) })
  await panelPage.addInitScript((token) => {
    localStorage.setItem('lumina_bearer_token', token)
    localStorage.setItem('lumina.theme', 'dark')
  }, token)
  await panelPage.addInitScript(desktopBridgeInit)
  await panelPage.goto(base + '/#/learn', { waitUntil: 'networkidle' })
  await panelPage.locator('[data-tools-trigger]:visible').waitFor()
  await panelPage.locator('[data-tools-trigger]:visible').click()
  await panelPage.locator('.tools-menu .menu-item').filter({ hasText: '桌面设置与更新' }).click()
  const panel = panelPage.getByRole('dialog', { name: '桌面设置与更新' })
  await panel.waitFor()
  const skinSection = panel.locator('[data-desk-skin-section]')
  await skinSection.locator('.skin-picker').waitFor()
  await skinSection.scrollIntoViewIfNeeded()
  const skinCopy = await skinSection.innerText()
  assert.equal(await skinSection.locator('h3').filter({ hasText: HEADING }).count(), 1,
    'DesktopPanel appearance section must render exactly one 外观与皮肤 heading')
  assert.equal(await skinSection.locator('.skin-picker-head').count(), 0, 'SkinPicker must not duplicate its heading')
  assert.ok(!skinCopy.includes(REMOVED_CAPTION), 'removed appearance caption must not appear')
  assert.ok(!skinCopy.includes('设置仅保存在当前账号'), 'removed appearance caption tail must not appear')
  await panelPage.mouse.move(1380, 40)
  await panelPage.evaluate(() => document.fonts.ready)
  await wait(320)
  const appearancePath = join(shots, '04-settings-appearance-and-general.png')
  await panelPage.screenshot({ path: appearancePath, animations: 'disabled', caret: 'hide' })
  console.log('SHOT 04-settings-appearance-and-general.png:', appearancePath)

  const updateSection = panel.locator('section').filter({ hasText: '软件更新' }).last()
  await updateSection.scrollIntoViewIfNeeded()
  const updateCopy = await updateSection.innerText()
  assert.match(updateCopy, /软件更新/)
  assert.match(updateCopy, /检查更新/)
  for (const removed of ['自定义更新源', '更新清单地址', '只使用可信的 HTTPS 更新源', '留空使用默认更新源']) {
    assert.ok(!updateCopy.includes(removed), 'software update section must not show: ' + removed)
  }
  assert.equal(await panel.locator('input[placeholder*="默认更新源"]').count(), 0)
  assert.equal(await panel.locator('details summary').filter({ hasText: '自定义更新源' }).count(), 0)
  await panelPage.evaluate(() => document.fonts.ready)
  await wait(320)
  const updatePath = join(shots, '05-settings-general-no-custom-feed.png')
  await panelPage.screenshot({ path: updatePath, animations: 'disabled', caret: 'hide' })
  console.log('SHOT 05-settings-general-no-custom-feed.png:', updatePath)
  assert.deepEqual(panelErrors, [], 'panel pageerror: ' + panelErrors.join(' | '))
  assert.deepEqual(panelConsoleErrors, [], 'panel console.error: ' + panelConsoleErrors.join(' | '))
  await panelPage.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden' })
  await panelContext.close()

  // ---------- 4. Settings center appearance: caption removed, no duplicate SkinPicker heading ----------
  const settingsContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  const settingsPage = await settingsContext.newPage()
  settingsPage.setDefaultTimeout(15000)
  const settingsErrors = []
  settingsPage.on('pageerror', (e) => settingsErrors.push(e.message))
  await settingsPage.addInitScript((token) => {
    localStorage.setItem('lumina_bearer_token', token)
    localStorage.setItem('lumina.theme', 'light')
  }, token)
  await settingsPage.goto(base + '/#/settings?section=appearance', { waitUntil: 'networkidle' })
  await settingsPage.locator('[data-settings-section="appearance"]').waitFor()
  const cards = settingsPage.locator('[data-settings-card="skins"]')
  await cards.locator('[data-skin-id]').first().waitFor()
  const skinsCardCopy = await cards.innerText()
  assert.ok(!skinsCardCopy.includes(REMOVED_CAPTION), 'settings appearance card must drop the long caption')
  assert.equal(await settingsPage.locator('.skin-picker').count(), 0, 'settings appearance uses its own card grid')
  assert.deepEqual(settingsErrors, [], 'settings pageerror: ' + settingsErrors.join(' | '))
  await settingsContext.close()

  console.log('PASS v1.2.1 polish: sci-fi glass, clean auth gate, single appearance heading, no custom update feed')
  console.log('V121_POLISH_E2E_OK')
}, undefined, { localOnly: true })
