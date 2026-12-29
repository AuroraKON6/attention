// Production bundle + real Chrome + isolated JWT/Uvicorn + local auth relay mock.
// Covers the full-screen #/settings center: entry points, 7 annotations, search, mobile QR,
// appearance scopes, real notes, onboarding progress, desktop BYOK/IPC and visual screenshots.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v101/screenshots')
await mkdir(shots, { recursive: true })
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const FORBIDDEN = ['编排', '自动化', '浏览器与电脑操控', '技能与 MCP', '远程主机', '集成', '共享', '工作区与输入', '终端', 'Git 与代码审查']

async function startAuthRelay() {
  const state = {
    user: { user_id: 'unified', email: 'learner@example.com', phone: null, display_name: '林同学', plan: 'free', plan_until: null },
    logoutCalls: 0, redeemCalls: 0,
  }
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  }
  const server = createServer((req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }
    const path = new URL(req.url, 'http://local').pathname
    if (path === '/auth/config') { res.writeHead(200, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify({ auth_required: true, channels: ['email'], dev_otp: true, smtp_configured: false, sms_configured: false, test_accounts: [] })); return }
    if (path === '/auth/me') { res.writeHead(200, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify({ user: state.user })); return }
    if (path === '/auth/logout') { state.logoutCalls += 1; res.writeHead(200, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return }
    if (path === '/auth/redeem') { state.redeemCalls += 1; res.writeHead(200, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify({ user: state.user })); return }
    res.writeHead(404, cors); res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  return { url: `http://127.0.0.1:${port}`, state, close: () => new Promise((resolve) => server.close(resolve)) }
}

function installBridge({ theme, relaySecret, customSecret, updatePhase = 'available' }) {
  localStorage.setItem('lumina.theme', theme)
  const mask = (value) => {
    const chars = Array.from(value || '')
    if (!chars.length) return ''
    if (chars.length <= 8) return '••••••••'
    return chars.slice(0, 3).join('') + '••••••' + chars.slice(-4).join('')
  }
  const secrets = { relay: relaySecret || '', custom: customSecret || '' }
  const config = {
    relayUrl: 'https://study.example.org', relayToken: '', hasRelayToken: Boolean(secrets.relay), relayTokenPreview: mask(secrets.relay),
    updateUrl: '', autoCheckUpdates: true, aiMode: 'relay', customProvider: 'bailian', customBaseUrl: '', customModel: '',
    hasCustomApiKey: Boolean(secrets.custom), customApiKeyPreview: mask(secrets.custom),
    dataDir: '~/Library/Application Support/Attention/data', appVersion: '1.0.4', platform: 'darwin', arch: 'arm64', packaged: true,
  }
  let update = { currentVersion: '1.0.4', phase: updatePhase, latestVersion: '1.0.5', notes: '设置中心体验升级，修复外观切换细节。' }
  const listeners = new Set()
  window.emitUpdate = (change) => {
    update = { ...update, ...change }
    listeners.forEach((fn) => fn(update))
    return update
  }
  window.calls = []
  window.revealCalls = []
  window.attentionDesktop = {
    getSettings: async () => ({ ...config }),
    saveSettings: async (patch) => {
      window.calls.push(['save', patch])
      const { relayToken, customApiKey, ...rest } = patch
      Object.assign(config, rest)
      if (relayToken !== undefined) { secrets.relay = relayToken; config.hasRelayToken = Boolean(relayToken); config.relayTokenPreview = mask(relayToken) }
      if (customApiKey !== undefined) { secrets.custom = customApiKey; config.hasCustomApiKey = Boolean(customApiKey); config.customApiKeyPreview = mask(customApiKey) }
      return { ok: true, restarted: true, settings: { ...config } }
    },
    testRelay: async (input) => {
      window.calls.push(['testRelay', input])
      return { ok: true, latencyMs: 26, configured: true, models: ['qwen3.8-flash', 'qwen-plus'] }
    },
    testAi: async (input) => {
      window.calls.push(['testAi', input])
      const key = input.customApiKey !== undefined ? input.customApiKey : secrets.custom
      if (!key) return { ok: false, latencyMs: 4, configured: false, models: [], error: '请填写 API 密钥' }
      return { ok: true, latencyMs: 30, configured: true, models: ['deepseek-chat', 'deepseek-reasoner'] }
    },
    revealSecret: async (kind) => { window.revealCalls.push(kind); return secrets[kind] || '' },
    openDataDir: async () => { window.calls.push(['open']) },
    getUpdateState: async () => ({ ...update }),
    checkForUpdates: async () => { window.calls.push(['check']); return window.emitUpdate({ phase: 'available' }) },
    downloadUpdate: async () => window.emitUpdate({ phase: 'downloading', percent: 42, transferred: 63 * 2 ** 20, total: 150 * 2 ** 20 }),
    installAndRestart: async () => { window.calls.push(['install']); return { ok: true } },
    onUpdateState: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
  }
}

async function openPage(browser, base, auth, { token, theme = 'light', width = 1440, height = 960, scale = 2, bridge, permissions = ['clipboard-read', 'clipboard-write'] } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, locale: 'zh-CN' })
  if (permissions.length) await context.grantPermissions(permissions)
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const errors = []
  const consoleErrors = []
  const requests = []
  const loaded = []
  let cold = true
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  page.on('request', (req) => requests.push(req.url()))
  page.on('response', async (res) => {
    const url = new URL(res.url())
    if (!/\.(js|css)$/.test(url.pathname)) return
    let body = ''
    try { body = await res.text() } catch { /* body unavailable */ }
    loaded.push({ path: url.pathname, body, cold })
  })
  await page.addInitScript(({ token, theme, authUrl, authUser }) => {
    localStorage.setItem('lumina.theme', theme)
    localStorage.setItem('lumina_bearer_token', token)
    localStorage.setItem('lumina.auth.baseUrl', authUrl)
    localStorage.setItem('lumina.auth.session', JSON.stringify({ user: authUser, server: authUrl, devOtp: true }))
  }, { token, theme, authUrl: auth.url, authUser: auth.state.user })
  if (bridge) await page.addInitScript(installBridge, bridge)
  await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
  await page.locator('[data-tools-trigger]:visible').waitFor()
  return { context, page, errors, consoleErrors, requests, loaded, markWarm: () => { cold = false } }
}

async function openSettings(page) {
  await page.locator('[data-tools-trigger]:visible').first().click()
  await page.locator('.tools-menu').waitFor()
  await page.locator('.tools-menu [data-open-settings]').click()
  await page.locator('.settings-center').waitFor()
  await page.waitForFunction(() => location.hash === '#/settings')
}

async function nav(page, id) {
  await page.locator(`.sc-sidebar [data-settings-nav="${id}"]`).click()
  await page.locator(`[data-settings-section="${id}"]`).waitFor()
}

function assertNoExternal(requests, base, authUrl, label) {
  const allowed = new Set([new URL(base).origin, new URL(authUrl).origin])
  const external = requests.filter((raw) => {
    try { const url = new URL(raw); return /^https?:$/.test(url.protocol) && !allowed.has(url.origin) } catch { return false }
  })
  assert.deepEqual(external, [], `${label}: unexpected external requests`)
}

await withServer(async (host) => {
  const { browser, base, token, api, dir } = host
  const auth = await startAuthRelay()
  try {
    const noteA = await api('/v3/documents', { kind: 'note', title: '光的折射', tags: ['光学'], markdown: '# 光的折射\n\n## 折射定律\n光从空气进入水中时传播速度改变，入射角与折射角满足折射定律。' }, 'POST', 'unified')
    await api('/v3/documents', { kind: 'note', title: '透镜成像', tags: ['光学'], markdown: '# 透镜成像\n\n## 成像公式\n物距、像距与焦距满足凸透镜成像公式。' }, 'POST', 'unified')
    await api('/v3/sources', { kind: 'article', title: '光学讲义', text: '# 光学讲义\n\n## 透镜\n凸透镜会聚光线，凹透镜发散光线。' }, 'POST', 'unified')

    // ---------- 1. Cold #/learn chunk isolation + entry points + core settings ----------
    const main = await openPage(browser, base, auth, { token, theme: 'light', scale: 1 })
    const page = main.page
    const coldFiles = main.loaded.filter((item) => item.cold)
    assert.ok(coldFiles.length >= 2)
    assert.deepEqual(coldFiles.filter((item) => /SettingsView|qrCode|QrView|settings-center|settings-reveal/i.test(item.path)), [],
      'cold #/learn must not load settings center or QR chunks')
    const coldText = coldFiles.map((item) => item.body).join('\n')
    assert.doesNotMatch(coldText, /data-settings-center|qrSvgPath|settings-center|SettingsKeyReveal/)
    main.markWarm()
    await openSettings(page)
    assert.equal(await page.locator('[data-settings-nav="general"]').getAttribute('aria-current'), 'page')
    assert.match(await page.locator('.sc-content-head h1').innerText(), /通用/)
    const accountText = await page.locator('[data-settings-card="account-login"]').innerText()
    assert.match(accountText, /林同学/)
    assert.match(accountText, /learner@example\.com/)
    assert.match(accountText, /免费版/)
    assert.equal(await page.locator('[data-account-upgrade]').count(), 1)
    assert.equal(await page.locator('[data-account-logout]').count(), 1)
    assert.match(await page.locator('[data-settings-card="web-service"]').innerText(), /下载桌面端提示/)
    // Upgrade opens the real membership modal inside settings.
    await page.locator('[data-account-upgrade]').click()
    const modal = page.locator('[data-testid="membership-modal"]')
    await modal.waitFor()
    assert.match(await modal.innerText(), /升级|会员/)
    await modal.getByRole('button', { name: '关闭会员弹窗' }).click()
    await modal.waitFor({ state: 'hidden' })

    // Back button + return route accuracy.
    await page.locator('[data-back-to-app]').click()
    await page.locator('.settings-center').waitFor({ state: 'detached' })
    await page.waitForFunction(() => location.hash === '#/learn')
    await page.evaluate(() => { location.hash = '/graph' })
    await page.locator('.graph-page').waitFor()
    await openSettings(page)
    await page.locator('[data-back-to-app]').click()
    await page.waitForFunction(() => location.hash === '#/graph')
    // ⌘, / Ctrl+, opens settings and remembers the current route.
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,')
    await page.locator('.settings-center').waitFor()
    await page.locator('[data-back-to-app]').click()
    await page.waitForFunction(() => location.hash === '#/graph')
    await page.evaluate(() => { location.hash = '/learn' })
    await page.locator('.library-v8').waitFor()
    await openSettings(page)
    console.log('PASS entry via ... menu and ⌘, · return path · account login card · membership modal')

    // Live search filter + clear restores.
    const search = page.locator('[data-settings-search]')
    await search.fill('外观')
    await page.locator('[data-settings-nav="appearance"]').waitFor()
    assert.equal(await page.locator('[data-settings-nav="general"]').count(), 0)
    await search.fill('theme')
    assert.equal(await page.locator('[data-settings-nav="appearance"]').count(), 1)
    await search.fill('折射')
    assert.equal(await page.locator('.sc-note-nav [data-note-nav]').count(), 1)
    await search.fill('zzzz-no-match')
    await page.locator('[data-settings-search-empty]').waitFor()
    await page.locator('[data-settings-search-clear]').click()
    await page.locator('[data-settings-nav="general"]').waitFor()
    assert.equal(await search.inputValue(), '')

    // All 7 annotations and forbidden Orca-unrelated items.
    for (const id of ['general', 'plugins', 'agents', 'ai-accounts', 'companions', 'chat-voice', 'mobile',
      'appearance', 'notifications', 'shortcuts', 'privacy', 'usage-account', 'library-settings', 'onboarding']) {
      assert.equal(await page.locator(`.sc-sidebar [data-settings-nav="${id}"]`).count(), 1, `missing nav item ${id}`)
    }
    const sidebarText = await page.locator('.sc-sidebar').innerText()
    for (const title of ['智能体与 AI', '连接', '应用', '已加入的笔记', '通用', '插件', '智能体 / 学习助手', 'AI 提供商账户',
      '机器人 / 伴学角色', '聊天与语音', '移动端', '外观', '通知', '键盘快捷键', '隐私与安全', '用量与账户', '笔记库设置', '入门清单']) {
      assert.match(sidebarText, new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `sidebar missing ${title}`)
    }
    const allText = await page.locator('.settings-center').innerText()
    for (const word of FORBIDDEN) assert.ok(!allText.includes(word), `forbidden Orca item leaked: ${word}`)
    assert.equal(await page.locator('.sc-sidebar [data-note-count]').innerText(), '2')
    assert.match(await page.locator('.sc-sidebar [data-onboarding-badge]').innerText(), /4\/8/)
    assert.deepEqual(await page.locator('.sc-note-nav [data-note-nav]').evaluateAll((els) => els.map((el) => el.innerText.trim())),
      ['透镜成像', '光的折射'])
    console.log('PASS search filter, all 7 navigation annotations and zero unrelated items')

    // General preferences persist.
    const prereq = page.locator('[data-setting-switch="show-prereq-graph"]')
    assert.equal(await prereq.getAttribute('aria-checked'), 'true')
    await prereq.click()
    assert.equal(await prereq.getAttribute('aria-checked'), 'false')
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').showPrereqGraph === false)
    await prereq.click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').showPrereqGraph === true)
    await page.locator('[data-settings-card="account-login"]').scrollIntoViewIfNeeded()
    await nav(page, 'plugins')
    assert.equal(await page.locator('[data-setting-row^="plugin-"]').count(), 7)
    const obsidianSwitch = page.locator('[data-setting-switch="plugin-switch-obsidian"]')
    await obsidianSwitch.click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').plugins.obsidian === false)
    await obsidianSwitch.click()
    console.log('PASS basic preferences and 7 persisted plugin switches')

    // Mobile QR renders locally with zero external requests.
    await nav(page, 'mobile')
    await page.locator('[data-qr-code] svg path').waitFor()
    const qrPath = await page.locator('[data-qr-code] svg path').getAttribute('d')
    assert.ok(qrPath && qrPath.length > 200, 'QR path should contain real modules')
    assert.match(qrPath, /^M\d+ \d+h\d+v1h-\d+z/)
    assert.equal(await page.locator('[data-mobile-origin]').innerText(), new URL(base).origin)
    assert.equal(await page.locator('[data-mobile-auth]').innerText(), auth.url)
    const externalBefore = main.requests.filter((raw) => { try { return new URL(raw).origin !== new URL(base).origin && new URL(raw).origin !== new URL(auth.url).origin } catch { return false } })
    assert.deepEqual(externalBefore, [], 'QR must not trigger third-party requests')
    await page.locator('[data-copy-mobile-link]').click()
    await page.locator('.toast').filter({ hasText: /已复制移动端访问链接/ }).waitFor()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${new URL(base).origin}/#/learn`)
    console.log('PASS offline SVG QR, current origin/auth address and copy link with 0 external requests')

    // Appearance: theme, skins and 5-page scope switches.
    await nav(page, 'appearance')
    await page.locator('[data-skin-id]').first().waitFor()
    assert.equal(await page.locator('[data-skin-id]').count(), 11)
    const skinCardText = await page.locator('[data-settings-card="skins"]').innerText()
    for (const name of ['静谧原纸', '量子编码瀑', '异常终端信号', '引力透镜点阵', '引力等高线', '深空极光波',
      '幽灵光丝网络', '维度几何波', '共振谐波纹', '超维光栅阵', '星云字符场']) {
      assert.ok(skinCardText.includes(name), `missing sci-fi skin card ${name}`)
    }
    assert.ok(!skinCardText.includes('静谧原纸 + 10 套科幻动态背景'), 'appearance card must drop the long caption')
    assert.equal(await page.locator('[data-settings-section="appearance"] .skin-picker').count(), 0)
    const swatches = await page.locator('[data-skin-swatch]').evaluateAll((els) => els.map((el) => el.getAttribute('data-skin-swatch')))
    assert.equal(swatches.length, 11)
    assert.ok(swatches.every((value) => typeof value === 'string' && value.includes('gradient')), 'skin cards must use pure CSS swatches')
    assert.match(await page.locator('[data-settings-card="skin-scopes"]').innerText(),
      /默认仅应用于全库 AI 页，其它页面保持清爽，可按需单独开启/)
    await page.getByRole('radio', { name: '深色' }).click()
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
    await page.getByRole('radio', { name: '浅色' }).click()
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
    for (const scope of ['index', 'learn', 'graph', 'today', 'review']) {
      assert.equal(await page.locator(`[data-setting-switch="skin-scope-${scope}"]`).count(), 1)
    }
    const scopes = await page.locator('[data-setting-switch^="skin-scope-"]').evaluateAll((els) => els.map((el) => [el.getAttribute('data-setting-switch'), el.getAttribute('aria-checked')]))
    assert.deepEqual(scopes, [['skin-scope-index', 'true'], ['skin-scope-learn', 'false'], ['skin-scope-graph', 'false'], ['skin-scope-today', 'false'], ['skin-scope-review', 'false']])
    await page.locator('[data-setting-switch="skin-scope-today"]').click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').skinScopes.today === true)
    await page.locator('[data-skin-id="gravity-dots"]').click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}').skinId === 'gravity-dots')
    assert.equal(await page.locator('[data-skin-id="gravity-dots"]').getAttribute('aria-pressed'), 'true')
    assert.equal(await page.locator('[data-skin-id="default"]').getAttribute('aria-pressed'), 'false')
    assert.equal(await page.locator('[data-skin-overlay]').count(), 1)
    assert.equal(await page.locator('[data-skin-blur]').count(), 1)
    assert.equal(await page.locator('[data-skin-reset]').count(), 1)
    assert.equal(await page.locator('[data-skin-upload]').count(), 1)
    await page.locator('[data-skin-id="default"]').click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}').skinId === 'default')
    console.log('PASS light/dark theme, skin grid, custom background controls and 5 page scope switches')

    // Notes group: real note detail, pin state and jump to workbench.
    await page.locator(`.sc-note-nav [data-note-nav="${noteA.id}"]`).click()
    await page.locator('[data-settings-card="note-detail"]').waitFor()
    const detail = page.locator('[data-settings-card="note-detail"]')
    assert.match(await detail.innerText(), /光的折射/)
    assert.match(await detail.innerText(), /#光学/)
    assert.match(await detail.innerText(), /字/)
    assert.match(await detail.innerText(), /FSRS-6/)
    assert.match(await detail.innerText(), /尚未加入复习队列/)
    const pinSwitch = page.locator('[data-setting-switch="note-pin"]')
    assert.equal(await pinSwitch.getAttribute('aria-checked'), 'false')
    await pinSwitch.click()
    await page.waitForFunction((id) => JSON.parse(localStorage.getItem('lumina:pinned:unified') || '[]').some((item) => item.kind === 'note' && item.id === id), noteA.id)
    assert.equal(await pinSwitch.getAttribute('aria-checked'), 'true')
    assert.equal(await page.locator(`.sc-note-nav [data-note-nav="${noteA.id}"] .sc-pin-dot`).count(), 1)
    await page.locator('[data-open-in-workbench]').click()
    await page.waitForURL(/#\/learn\?.*doc=/)
    await page.locator('.note-title-input').waitFor()
    assert.equal(await page.locator('.note-title-input').inputValue(), '光的折射')
    await page.evaluate(() => { location.hash = '/settings' })
    await page.locator('.settings-center').waitFor()
    console.log('PASS notes group reads real notes, pin state syncs and 在工作台中打开 jumps with doc id')

    // Onboarding: real 4/8 progress (graph already visited) and live visit progress 5/8.
    await nav(page, 'onboarding')
    await page.locator('[data-onboarding-progress="4/8"]').waitFor()
    assert.equal(await page.locator('[data-onboarding-step]').count(), 8)
    const stepState = (id) => page.locator(`[data-onboarding-step="${id}"]`).getAttribute('data-done')
    assert.equal(await stepState('login'), 'true')
    assert.equal(await stepState('note'), 'true')
    assert.equal(await stepState('source'), 'true')
    assert.equal(await stepState('graph'), 'true')
    assert.equal(await stepState('vibe'), 'false')
    assert.equal(await stepState('today'), 'false')
    assert.equal(await page.locator('[data-onboarding-step="vibe"] [data-onboarding-go]').count(), 1)
    await page.locator('[data-onboarding-step="today"] [data-onboarding-go]').click()
    await page.waitForFunction(() => location.hash === '#/today')
    await wait(420)
    await page.evaluate(() => { location.hash = '/settings' })
    await page.locator('.settings-center').waitFor()
    await nav(page, 'onboarding')
    await page.locator('[data-onboarding-progress="5/8"]').waitFor()
    assert.equal(await stepState('today'), 'true')
    assert.match(await page.locator('.sc-sidebar [data-onboarding-badge]').innerText(), /5\/8/)
    console.log('PASS onboarding real 4/8 progress, 8 steps and visit-driven 5/8 refresh')

    // Privacy: cache cleanup + export all notes.
    await nav(page, 'privacy')
    const privacyText = await page.locator('[data-settings-section="privacy"]').innerText()
    assert.match(privacyText, /本地数据/)
    assert.match(privacyText, /系统钥匙串/)
    assert.match(privacyText, /导出全部笔记/)
    await page.evaluate(() => localStorage.setItem('lumina.ws.test-cache', '1'))
    await page.locator('[data-clear-cache]').click()
    await page.waitForFunction(() => localStorage.getItem('lumina.ws.test-cache') === null)
    assert.ok(await page.evaluate(() => Boolean(localStorage.getItem('lumina_bearer_token'))), 'cache cleanup must keep login token')
    const downloads = []
    page.on('download', (download) => downloads.push(download))
    await page.locator('[data-privacy-export]').click()
    await page.locator('.toast').filter({ hasText: /已导出 2 篇/ }).waitFor()
    await wait(250)
    // V14-15: export all is one preserve-folder Obsidian ZIP (not N per-note popups); verify it really carries both notes.
    assert.equal(downloads.length, 1, 'export all should produce a single preserve-folder Obsidian ZIP')
    assert.match(downloads[0].suggestedFilename(), /\.zip$/)
    const zipEntries = unzipSync(new Uint8Array(await readFile(await downloads[0].path())))
    const zipNames = Object.keys(zipEntries)
    const exportA = zipNames.find((n) => n.endsWith('光的折射.md'))
    const exportB = zipNames.find((n) => n.endsWith('透镜成像.md'))
    assert.ok(exportA && exportB, 'ZIP must contain both exported notes: ' + zipNames.join(', '))
    const zipText = new TextDecoder()
    assert.match(zipText.decode(zipEntries[exportA]), /折射定律/)
    assert.match(zipText.decode(zipEntries[exportB]), /成像公式/)
    console.log('PASS privacy architecture copy, cache cleanup preserving login and Obsidian preserve-folder ZIP batch export')

    // Library settings: Obsidian preserve-folder ZIP import (preview dry_run=1 -> apply) + pinned management.
    await nav(page, 'library-settings')
    assert.equal(await page.locator('[data-load-sample]').count(), 1)
    assert.match(await page.locator('[data-settings-card="pinned-manage"]').innerText(), /光的折射/)
    const importZip = join(dir, '导入笔记.zip')
    await writeFile(importZip, Buffer.from(zipSync({ '导入笔记.md': strToU8('# 导入笔记\n\n从 Obsidian 导入的测试内容。') })))
    await page.locator('[data-obsidian-file]').setInputFiles(importZip)
    await page.locator('[data-obsidian-preview]').click()
    await page.locator('[data-obsidian-preview-result]').waitFor()
    assert.match(await page.locator('[data-obsidian-counts]').innerText(), /create 1/)
    await page.locator('[data-obsidian-apply]').click()
    await page.locator('[data-obsidian-result]').waitFor()
    assert.match(await page.locator('[data-obsidian-result]').innerText(), /新建 1 篇笔记/)
    await page.locator('.sc-sidebar [data-note-count]').filter({ hasText: '3' }).waitFor()
    assert.match(await page.locator('.sc-sidebar').innerText(), /导入笔记/)
    await page.locator('[data-unpin="note:' + noteA.id + '"]').click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('lumina:pinned:unified') || '[]').length === 0)
    console.log('PASS library Obsidian ZIP preview/apply import, sample entry and pinned list management')

    // Other sections render with real controls.
    await nav(page, 'agents')
    assert.equal(await page.locator('[data-concept-limit]').inputValue(), '20')
    await page.locator('[data-concept-limit]').fill('120')
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').conceptLimit === 120)
    await page.locator('[data-explain-style="concise"]').click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').explainStyle === 'concise')
    await nav(page, 'companions')
    assert.equal(await page.locator('[data-orb-skin-id]').count(), 3)
    assert.ok((await page.locator('[data-orb-scheme]').count()) >= 6)
    await page.locator('[data-orb-skin-id="crystal"]').click()
    assert.match(await page.locator('[data-orb-preview]').getAttribute('data-orb-skin'), /crystal/)
    await nav(page, 'chat-voice')
    await page.locator('[data-mic-panel]').waitFor()
    assert.equal(await page.locator('.voice-pill__button').count(), 1)
    await page.locator('[data-setting-switch="tts-enabled"]').click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').ttsEnabled === false)
    assert.equal(await page.locator('[data-tts-test]').isDisabled(), true)
    await nav(page, 'notifications')
    await page.locator('[data-notification-permission]').waitFor()
    const timeInput = page.locator('[data-reminder-time]')
    await timeInput.fill('21:30')
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}').reviewReminderTime === '21:30')
    await nav(page, 'shortcuts')
    const scText = await page.locator('[data-settings-section="shortcuts"]').innerText()
    for (const keyText of ['全库检索', '新建笔记', '加粗', '斜体', '行内代码', '数学公式', '双向链接', '保存笔记', '复习评分', '打开设置', '⌘', ',']) {
      assert.ok(scText.includes(keyText), `shortcuts table missing ${keyText}`)
    }
    await nav(page, 'usage-account')
    const usageText = await page.locator('[data-settings-section="usage-account"]').innerText()
    assert.match(usageText, /用量与 AI 额度/)
    assert.match(usageText, /免费版与 Pro 会员权益/)
    assert.match(usageText, /退出登录/)
    assert.match(usageText, /云端 AI 用量|暂无消耗/)
    await nav(page, 'ai-accounts')
    const webAi = await page.locator('[data-settings-section="ai-accounts"]').innerText()
    assert.match(webAi, /AI 提供商账户/)
    assert.match(webAi, /会员权限说明/)
    assert.deepEqual(main.errors, [])
    assert.deepEqual(main.consoleErrors, [])
    assertNoExternal(main.requests, base, auth.url, 'main')
    console.log('PASS agents, companions, chat-voice, notifications, shortcuts, usage and web AI account sections')
    await main.context.close()

    // ---------- 2. Desktop bridge: updates + shared AI account IPC + BYOK + dark screenshot ----------
    const relaySecret = 'relay-live-token-ExAmPlE-9f3a'
    const customSecret = 'sk-attention-demo-9xY7kPq2Lm4N'
    const dark = await openPage(browser, base, auth, {
      token, theme: 'dark', scale: 2,
      bridge: { theme: 'dark', relaySecret, customSecret, updatePhase: 'available' },
    })
    const dpage = dark.page
    dark.markWarm()
    await openSettings(dpage)
    await dpage.locator('[data-settings-card="desktop-service"]').waitFor()
    const desktopText = await dpage.locator('[data-settings-card="desktop-service"]').innerText()
    assert.match(desktopText, /Attention 1\.0\.4/)
    assert.match(desktopText, /发现新版本/)
    assert.match(desktopText, /study\.example\.org/)
    // Visual dark screenshot of the settings center home before running updater actions.
    await dpage.evaluate(() => document.fonts.ready)
    await wait(220)
    await dpage.screenshot({ path: join(shots, 'settings-center-dark.png'), animations: 'disabled', caret: 'hide' })
    await dpage.locator('[data-settings-card="desktop-service"]').getByRole('button', { name: '检查更新' }).click()
    await dpage.waitForFunction(() => window.calls.some((call) => call[0] === 'check'))
    await dpage.locator('[data-settings-card="desktop-service"]').getByRole('button', { name: '下载更新' }).click()
    await dpage.locator('[data-settings-card="desktop-service"] [role="progressbar"]').waitFor()
    assert.equal(await dpage.locator('[data-settings-card="desktop-service"] [role="progressbar"]').getAttribute('aria-valuenow'), '42')
    await dpage.evaluate(() => window.emitUpdate({ phase: 'ready', percent: 100 }))
    await dpage.locator('[data-settings-card="desktop-service"]').getByRole('button', { name: '重启并安装' }).click()
    await dpage.waitForFunction(() => window.calls.some((call) => call[0] === 'install'))

    await nav(dpage, 'ai-accounts')
    const relayKey = dpage.locator('.key-reveal[data-key-reveal-label="中转访问口令"]')
    await relayKey.waitFor()
    assert.match(await relayKey.locator('.key-reveal__masked').innerText(), /^rel••••••9f3a$/)
    assert.ok(!(await dpage.locator('[data-settings-section="ai-accounts"]').innerText()).includes(relaySecret))
    const box = await relayKey.locator('.key-reveal__reveal').boundingBox()
    await dpage.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await dpage.mouse.down()
    await dpage.locator('.key-reveal[data-key-reveal-label="中转访问口令"][data-state="revealed"]').waitFor()
    assert.equal(await relayKey.locator('.key-reveal__value').innerText(), relaySecret)
    assert.deepEqual(await dpage.evaluate(() => window.revealCalls), ['relay'])
    await dpage.mouse.up()
    await dpage.locator('.key-reveal[data-key-reveal-label="中转访问口令"][data-state="hidden"]').waitFor()
    await dpage.getByRole('tab', { name: '自有 AI（自带 Key）' }).click()
    const customPanel = dpage.getByRole('tabpanel', { name: '自有 AI' })
    await customPanel.waitFor()
    await customPanel.locator('[data-preset="deepseek"]').click()
    assert.equal(await customPanel.getByLabel('Base URL（可选）').inputValue(), 'https://api.deepseek.com/v1')
    assert.equal(await customPanel.getByLabel('默认模型（可选）').inputValue(), 'deepseek-chat')
    const keyInput = customPanel.getByLabel('API 密钥', { exact: true })
    await keyInput.fill(customSecret)
    await customPanel.locator('.key-reveal[data-key-reveal-label="新 API 密钥预览"]').waitFor()
    await dpage.locator('[data-settings-section="ai-accounts"]').getByRole('button', { name: '测试连接' }).click()
    await dpage.locator('.sc-alert.is-ok').filter({ hasText: /30 ms/ }).waitFor()
    await dpage.evaluate(() => {
      window.__restarted = 0
      window.addEventListener('attention:desktop-restarted', () => { window.__restarted += 1 })
    })
    await dpage.locator('[data-ai-save]').click()
    await dpage.locator('.sc-alert.is-ok').filter({ hasText: '设置已保存，本地服务已重启' }).waitFor()
    assert.equal(await dpage.evaluate(() => window.__restarted), 1)
    const saved = await dpage.evaluate(() => window.calls.filter((call) => call[0] === 'save').at(-1)[1])
    assert.equal(saved.aiMode, 'custom')
    assert.equal(saved.customProvider, 'openai')
    assert.equal(saved.customBaseUrl, 'https://api.deepseek.com/v1')
    assert.equal(saved.customModel, 'deepseek-chat')
    assert.equal(saved.customApiKey, customSecret)
    await dpage.locator('.key-reveal[data-key-reveal-label="自有 AI API 密钥"]').waitFor()
    assert.ok(!(await dpage.locator('[data-settings-section="ai-accounts"]').innerText()).includes(customSecret))
    assert.deepEqual(dark.errors, [])
    assert.deepEqual(dark.consoleErrors, [])
    assertNoExternal(dark.requests, base, auth.url, 'desktop')
    console.log('PASS desktop update flow, shared settings IPC, KeyReveal hold reveal, BYOK test and save restart')
    await dark.context.close()

    // ---------- 3. Onboarding light screenshot ----------
    const light = await openPage(browser, base, auth, { token, theme: 'light', scale: 2 })
    const lpage = light.page
    light.markWarm()
    await openSettings(lpage)
    await nav(lpage, 'onboarding')
    await lpage.locator('[data-onboarding-progress="3/8"]').waitFor()
    await lpage.evaluate(() => document.fonts.ready)
    await wait(220)
    await lpage.screenshot({ path: join(shots, 'settings-onboarding-light.png'), animations: 'disabled', caret: 'hide' })
    assert.deepEqual(light.errors, [])
    assert.deepEqual(light.consoleErrors, [])
    console.log('PASS onboarding light screenshot 3/8')
    await light.context.close()

    // ---------- 4. 390px mobile responsiveness + drawer navigation ----------
    const mobile = await openPage(browser, base, auth, { token, theme: 'light', width: 390, height: 844, scale: 2, permissions: [] })
    const mpage = mobile.page
    mobile.markWarm()
    await mpage.evaluate(() => { location.hash = '/settings' })
    await mpage.locator('.settings-center').waitFor()
    const overflow = async (label) => {
      const sizes = await mpage.evaluate(() => ({
        doc: [document.documentElement.scrollWidth, innerWidth],
        center: [document.querySelector('.settings-center').scrollWidth, document.querySelector('.settings-center').clientWidth],
        main: [document.querySelector('.sc-main').scrollWidth, document.querySelector('.sc-main').clientWidth],
      }))
      for (const [name, [scroll, client]] of Object.entries(sizes)) {
        assert.ok(scroll <= client + 1, `${label}: ${name} overflows ${scroll} > ${client}`)
      }
    }
    await overflow('mobile-general')
    await mpage.locator('[data-mobile-nav-toggle]').click()
    await mpage.locator('.sc-sidebar.is-open').waitFor()
    await mpage.locator('.sc-sidebar [data-settings-nav="appearance"]').click()
    await mpage.locator('[data-settings-section="appearance"]').waitFor()
    await overflow('mobile-appearance')
    await mpage.locator('[data-mobile-nav-toggle]').click()
    await mpage.locator('.sc-sidebar [data-settings-nav="onboarding"]').click()
    await mpage.locator('[data-onboarding-progress="3/8"]').waitFor()
    await overflow('mobile-onboarding')
    assert.deepEqual(mobile.errors, [])
    assert.deepEqual(mobile.consoleErrors, [])
    console.log('PASS 390px mobile drawer navigation with zero horizontal overflow')
    await mobile.context.close()

    // ---------- 5. Real logout from the settings account card ----------
    const out = await openPage(browser, base, auth, { token, theme: 'light', scale: 1 })
    const opage = out.page
    out.markWarm()
    await openSettings(opage)
    await opage.locator('[data-account-logout]').click()
    await opage.locator('.auth-gate').waitFor()
    await opage.locator('.settings-center').waitFor({ state: 'detached' })
    assert.equal(await opage.evaluate(() => localStorage.getItem('lumina_bearer_token')), null)
    assert.ok(auth.state.logoutCalls >= 1, 'logout must call the auth relay')
    assert.deepEqual(out.errors, [])
    assert.deepEqual(out.consoleErrors, [])
    console.log('PASS real logout from settings returns to the authentication gate')
    await out.context.close()
  } finally {
    await auth.close()
  }
}, undefined, { localOnly: true })
