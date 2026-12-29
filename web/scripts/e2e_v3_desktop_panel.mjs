import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root, tool } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v101/screenshots')
await mkdir(shots, { recursive: true })
const RELAY_SECRET = 'relay-live-token-ExAmPlE-9f3a'
const CUSTOM_SECRET = 'sk-attention-demo-9xY7kPq2Lm4N'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function bridge({ theme, initial }) {
  localStorage.setItem('lumina.theme', theme)
  const mask = (value) => {
    const chars = Array.from(value || '')
    if (!chars.length) return ''
    if (chars.length <= 8) return '••••••••'
    return chars.slice(0, 3).join('') + '••••••' + chars.slice(-4).join('')
  }
  const secrets = { relay: initial.relaySecret || '', custom: initial.customSecret || '' }
  const config = {
    relayUrl: initial.relayUrl || 'https://study.example.org', relayToken: '',
    hasRelayToken: Boolean(secrets.relay), relayTokenPreview: mask(secrets.relay),
    updateUrl: '', autoCheckUpdates: true,
    aiMode: initial.aiMode || 'relay', customProvider: initial.customProvider || 'bailian',
    customBaseUrl: initial.customBaseUrl || '', customModel: initial.customModel || '',
    hasCustomApiKey: Boolean(secrets.custom), customApiKeyPreview: mask(secrets.custom),
    dataDir: '~/Library/Application Support/Attention/data', appVersion: '1.0.0',
    platform: 'darwin', arch: 'arm64', packaged: true,
  }
  let state = { currentVersion: '1.0.0', phase: 'available', latestVersion: '1.0.1',
    notes: '改进长文阅读体验，修复切换资料时的滚动位置。' }
  const listeners = new Set()
  window.emitUpdate = (change) => {
    state = { ...state, ...change }
    listeners.forEach((fn) => fn(state))
    return state
  }
  window.calls = []
  window.revealCalls = []
  window.attentionDesktop = {
    getSettings: async () => ({ ...config }),
    saveSettings: async (patch) => {
      window.calls.push(['save', patch])
      const { relayToken, customApiKey, ...rest } = patch
      Object.assign(config, rest)
      if (relayToken !== undefined) {
        secrets.relay = relayToken
        config.hasRelayToken = Boolean(relayToken)
        config.relayTokenPreview = mask(relayToken)
      }
      if (customApiKey !== undefined) {
        secrets.custom = customApiKey
        config.hasCustomApiKey = Boolean(customApiKey)
        config.customApiKeyPreview = mask(customApiKey)
      }
      return { ok: true, restarted: true, settings: { ...config } }
    },
    testRelay: async (input) => {
      window.calls.push(['testRelay', input])
      return { ok: true, latencyMs: 28, configured: true, models: ['qwen3.8-flash', 'qwen-plus'] }
    },
    testAi: async (input) => {
      window.calls.push(['testAi', input])
      const key = input.customApiKey !== undefined ? input.customApiKey : secrets.custom
      if (!key) return { ok: false, latencyMs: 4, configured: false, models: [], error: '请填写 API 密钥' }
      return { ok: true, latencyMs: 31, configured: true, models: ['deepseek-chat', 'deepseek-reasoner'] }
    },
    revealSecret: async (kind) => {
      window.revealCalls.push(kind)
      return secrets[kind] || ''
    },
    openDataDir: async () => { window.calls.push(['open']) },
    getUpdateState: async () => state,
    checkForUpdates: async () => { window.calls.push(['check']); return window.emitUpdate({ phase: 'available' }) },
    downloadUpdate: async () => window.emitUpdate({ phase: 'downloading', percent: 42, transferred: 63 * 2 ** 20, total: 150 * 2 ** 20 }),
    installAndRestart: async () => { window.calls.push(['install']); return { ok: true } },
    onUpdateState: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
  }
}

await withServer(async ({ browser, base, token }) => {
  const open = async ({ theme, initial, withBridge = true } = {}) => {
    const context = await browser.newContext({ viewport: { width: 1320, height: 920 }, deviceScaleFactor: 2, locale: 'zh-CN' })
    if (withBridge) await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const errors = []
    const consoleErrors = []
    const loaded = []
    let cold = true
    page.on('pageerror', (err) => errors.push(err.message))
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
    page.on('response', async (res) => {
      const url = res.url()
      if (!/\.(js|css)$/.test(new URL(url).pathname)) return
      const wasCold = cold
      let body = ''
      try { body = await res.text() } catch { /* body unavailable */ }
      loaded.push({ url: new URL(url).pathname, ok: res.ok(), body, cold: wasCold })
    })
    await page.addInitScript((t) => localStorage.setItem('lumina_bearer_token', t), token)
    if (withBridge) await page.addInitScript(bridge, { theme, initial })
    await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
    await page.locator('[data-tools-trigger]:visible').waitFor()
    return { context, page, errors, consoleErrors, loaded, markWarm: () => { cold = false } }
  }

  // ---------- 1. Cold #/learn without desktop bridge: zero desktop / KeyReveal / orb chunks ----------
  const web = await open({ withBridge: false })
  const coldLoaded = web.loaded.filter((item) => item.cold)
  assert.ok(coldLoaded.length >= 2)
  const coldPaths = coldLoaded.map((item) => item.url)
  assert.deepEqual(coldPaths.filter((p) => /DesktopPanel|KeyReveal|ogl|SignalOrb|CrystalizedBall|Strands/i.test(p)), [],
    'cold #/learn must not fetch desktop, KeyReveal or orb chunks')
  const coldText = coldLoaded.map((item) => item.body).join('\n')
  assert.doesNotMatch(coldText, /key-reveal__|data-key-reveal|desk-mode-btn|desk-secret/)
  await web.page.locator('[data-tools-trigger]:visible').click()
  await web.page.locator('.tools-menu').waitFor()
  assert.equal(await web.page.getByText('桌面设置与更新').count(), 0)
  assert.deepEqual(web.errors, [])
  assert.deepEqual(web.consoleErrors, [])
  console.log('web #/learn cold: 0 desktop/KeyReveal/orb chunks, 0 desktop menu items')
  await web.context.close()

  // ---------- 2. Light theme: relay saved KeyReveal + BYOK mode + KeyReveal interactions + copy + save ----------
  const light = await open({ theme: 'light', initial: {
    relaySecret: RELAY_SECRET, aiMode: 'relay', customProvider: 'bailian',
  } })
  const { page } = light
  light.markWarm()
  await page.locator('[data-update-dot]:visible').first().waitFor()
  await tool(page, '桌面设置与更新')
  const panel = page.getByRole('dialog', { name: '桌面设置与更新' })
  await panel.waitFor()
  const panelCopy = await panel.innerText()
  for (const removed of ['自定义更新源', '更新清单地址', '只使用可信的 HTTPS 更新源']) {
    assert.ok(!panelCopy.includes(removed), 'DesktopPanel must not show removed UI: ' + removed)
  }
  assert.equal(await panel.locator('input[placeholder*="默认更新源"]').count(), 0)
  await page.evaluate(() => {
    window.__restarted = 0
    window.addEventListener('attention:desktop-restarted', () => { window.__restarted += 1 })
  })
  const click = (name) => panel.getByRole('button', { name, exact: true }).click()
  const waitKeyState = (label, state) =>
    panel.locator(`.key-reveal[data-key-reveal-label="${label}"][data-state="${state}"]`).waitFor()
  const fit = () => page.evaluate(() => [document.documentElement, document.querySelector('dialog')]
    .every((el) => el.scrollWidth <= el.clientWidth + 1))
  assert.equal(await panel.getByRole('tab', { name: '中转服务' }).getAttribute('aria-selected'), 'true')

  // Saved relay token is masked until held; hold fetches from main, shows countdown and clears on release.
  const relayKey = panel.locator('.key-reveal[data-key-reveal-label="中转访问口令"]')
  await relayKey.waitFor()
  assert.match(await relayKey.locator('.key-reveal__masked').innerText(), /^rel••••••9f3a$/)
  assert.ok(!(await panel.innerText()).includes(RELAY_SECRET))
  assert.deepEqual(await page.evaluate(() => window.revealCalls), [])
  const relayReveal = relayKey.locator('.key-reveal__reveal')
  const box = await relayReveal.boundingBox()
  assert.ok(box)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await waitKeyState('中转访问口令', 'revealed')
  assert.equal(await relayKey.locator('.key-reveal__value').innerText(), RELAY_SECRET)
  assert.deepEqual(await page.evaluate(() => window.revealCalls), ['relay'])
  const timer = relayKey.locator('.key-reveal__timer')
  await timer.waitFor()
  assert.equal(await relayKey.locator('.key-reveal__timer-rect').getAttribute('stroke-dasharray'), '100')
  assert.equal(await relayKey.locator('.key-reveal__timer-rect').evaluate((el) => el.getAttribute('pathLength')), '100')
  const offset = () => relayKey.locator('.key-reveal__timer-rect').evaluate((el) => parseFloat(getComputedStyle(el).strokeDashoffset))
  const d0 = await offset()
  await wait(320)
  const d1 = await offset()
  assert.ok(d1 > d0, `countdown stroke-dashoffset must advance (${d0} -> ${d1})`)
  await page.mouse.up()
  await waitKeyState('中转访问口令', 'hidden')
  assert.ok(!(await panel.innerText()).includes(RELAY_SECRET))
  assert.equal(await relayKey.locator('.key-reveal__char').count(), 0)

  // Keyboard hold, Escape/visibility/blur security hides (Escape must not close the dialog while revealing).
  await relayReveal.focus()
  await page.keyboard.down('Space')
  await waitKeyState('中转访问口令', 'revealed')
  await page.keyboard.press('Escape')
  await waitKeyState('中转访问口令', 'hidden')
  await page.keyboard.up('Space')
  assert.ok(await panel.isVisible(), 'Escape should hide the revealed key without closing the dialog')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await waitKeyState('中转访问口令', 'revealed')
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await waitKeyState('中转访问口令', 'hidden')
  await page.mouse.up()
  await page.mouse.down()
  await waitKeyState('中转访问口令', 'revealed')
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await waitKeyState('中转访问口令', 'hidden')
  await page.evaluate(() => {
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.mouse.up()

  // Relay connection test keeps the legacy contract.
  await click('测试连接')
  await panel.getByText(/28 ms/).waitFor()
  let calls = await page.evaluate(() => window.calls)
  assert.equal(calls.find((c) => c[0] === 'testRelay')[1].relayUrl, 'https://study.example.org')

  // ---------- Own AI (BYOK) mode ----------
  await panel.getByRole('tab', { name: '自有 AI（自带 Key）' }).click()
  assert.equal(await panel.getByRole('tab', { name: '自有 AI（自带 Key）' }).getAttribute('aria-selected'), 'true')
  const customPanel = panel.getByRole('tabpanel', { name: '自有 AI' })
  await customPanel.waitFor()
  assert.equal(await customPanel.locator('[data-preset]').count(), 3)
  await customPanel.locator('[data-preset="deepseek"]').click()
  assert.equal(await customPanel.getByLabel('接入协议').inputValue(), 'openai')
  assert.equal(await customPanel.getByLabel('Base URL（可选）').inputValue(), 'https://api.deepseek.com/v1')
  assert.equal(await customPanel.getByLabel('默认模型（可选）').inputValue(), 'deepseek-chat')
  assert.match(await customPanel.locator('.desk-preset-hint').innerText(), /DeepSeek/)
  await click('测试连接')
  await panel.getByRole('alert').filter({ hasText: '请填写 API 密钥' }).waitFor()

  const keyInput = customPanel.getByLabel('API 密钥', { exact: true })
  await keyInput.fill(CUSTOM_SECRET)
  const draftKey = customPanel.locator('.key-reveal[data-key-reveal-label="新 API 密钥预览"]')
  await draftKey.waitFor()
  assert.equal(await draftKey.locator('.key-reveal__masked').innerText(), 'sk-••••••Lm4N')
  assert.ok(!(await panel.innerText()).includes(CUSTOM_SECRET))
  const draftBox = await draftKey.locator('.key-reveal__reveal').boundingBox()
  await page.mouse.move(draftBox.x + draftBox.width / 2, draftBox.y + draftBox.height / 2)
  await page.mouse.down()
  await waitKeyState('新 API 密钥预览', 'revealed')
  assert.equal(await draftKey.locator('.key-reveal__value').innerText(), CUSTOM_SECRET)
  await page.mouse.up()
  await waitKeyState('新 API 密钥预览', 'hidden')
  assert.deepEqual(await page.evaluate(() => window.revealCalls), ['relay', 'relay', 'relay', 'relay'],
    'live draft value reveal must not call the main-process secret reveal IPC')

  let callsBefore = await page.evaluate(() => window.calls.length)
  await click('测试连接')
  await panel.getByText(/31 ms · 2 个模型/).waitFor()
  calls = await page.evaluate(() => window.calls)
  assert.equal(calls.length, callsBefore + 1)
  assert.deepEqual(calls.at(-1), ['testAi', { aiMode: 'custom', customProvider: 'openai',
    customBaseUrl: 'https://api.deepseek.com/v1', customModel: 'deepseek-chat', customApiKey: CUSTOM_SECRET }])

  const capAfterSave = page.waitForResponse((res) => res.url().endsWith('/v3/ai/capabilities') && res.status() === 200)
  await click('保存设置')
  await panel.getByText('设置已保存，本地服务已重启').waitFor()
  await capAfterSave
  assert.equal(await page.evaluate(() => window.__restarted), 1)
  calls = await page.evaluate(() => window.calls)
  const saved = calls.filter((c) => c[0] === 'save').at(-1)[1]
  assert.equal(saved.aiMode, 'custom')
  assert.equal(saved.customProvider, 'openai')
  assert.equal(saved.customBaseUrl, 'https://api.deepseek.com/v1')
  assert.equal(saved.customModel, 'deepseek-chat')
  assert.equal(saved.customApiKey, CUSTOM_SECRET)
  const savedKey = customPanel.locator('.key-reveal[data-key-reveal-label="自有 AI API 密钥"]')
  await savedKey.waitFor()
  assert.equal(await draftKey.count(), 0)
  assert.equal(await keyInput.inputValue(), '')
  assert.match(await savedKey.locator('.key-reveal__masked').innerText(), /^sk-••••••Lm4N$/)
  assert.ok(!(await panel.innerText()).includes(CUSTOM_SECRET))
  console.log('PASS dual-mode tabs, presets, custom connection test, save restart and capability wake-up')

  // Saved BYOK KeyReveal: hold reveal + countdown ring screenshot + copy toast/icon + auto-hide.
  const savedReveal = savedKey.locator('.key-reveal__reveal')
  const savedBox = await savedReveal.boundingBox()
  await page.mouse.move(savedBox.x + savedBox.width / 2, savedBox.y + savedBox.height / 2)
  await page.mouse.down()
  await waitKeyState('自有 AI API 密钥', 'revealed')
  assert.equal(await savedKey.locator('.key-reveal__value').innerText(), CUSTOM_SECRET)
  const savedTimer = savedKey.locator('.key-reveal__timer-rect')
  assert.equal(await savedTimer.evaluate((el) => getComputedStyle(el).animationDuration), '5s')
  await wait(900)
  assert.ok(await savedKey.locator('.key-reveal__timer').isVisible())
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: join(shots, 'desktop-byok-keyreveal-light.png'), animations: 'allow', caret: 'hide' })
  await page.mouse.up()
  await waitKeyState('自有 AI API 密钥', 'hidden')
  assert.ok(!(await panel.innerText()).includes(CUSTOM_SECRET))
  assert.equal(await savedKey.locator('.key-reveal__char').count(), 0)

  const copyBtn = savedKey.locator('.key-reveal__copy')
  const beforeIcon = await copyBtn.locator('svg').innerHTML()
  await copyBtn.click()
  await savedKey.locator('.key-reveal__toast').filter({ hasText: '已复制' }).waitFor()
  assert.equal(await copyBtn.getAttribute('data-copy-state'), 'ok')
  assert.notEqual(await copyBtn.locator('svg').innerHTML(), beforeIcon)
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), CUSTOM_SECRET)
  await wait(1700)
  assert.equal(await savedKey.locator('.key-reveal__toast').count(), 0)
  assert.equal(await copyBtn.getAttribute('data-copy-state'), 'idle')

  // Copy failure feedback: clipboard denied, legacy fallback disabled.
  await page.evaluate(() => {
    window.__origClipboard = navigator.clipboard
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => { throw new Error('denied') } },
    })
    window.__origExecCommand = document.execCommand.bind(document)
    document.execCommand = () => false
  })
  await copyBtn.click()
  await savedKey.locator('.key-reveal__toast').filter({ hasText: '复制失败' }).waitFor()
  assert.equal(await copyBtn.getAttribute('data-copy-state'), 'fail')
  await wait(1700)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: window.__origClipboard })
    document.execCommand = window.__origExecCommand
  })

  // Holding past hideAfter automatically hides and drops the secret even before pointer release.
  await page.mouse.move(savedBox.x + savedBox.width / 2, savedBox.y + savedBox.height / 2)
  await page.mouse.down()
  await waitKeyState('自有 AI API 密钥', 'revealed')
  await panel.locator('.key-reveal[data-key-reveal-label="自有 AI API 密钥"][data-state="hidden"]').waitFor({ timeout: 7000 })
  await page.mouse.up()
  assert.ok(!(await panel.innerText()).includes(CUSTOM_SECRET))
  console.log('PASS KeyReveal hold reveal, SVG countdown, Esc/blur/hidden hides, copy feedback and 5s auto-hide')

  // Local data + updater flow remains functional.
  await click('打开数据目录')
  await click('检查更新')
  await click('下载更新')
  await panel.getByText(/42%/).waitFor()
  assert.equal(await panel.getByRole('progressbar').getAttribute('aria-valuenow'), '42')
  await page.evaluate(() => window.emitUpdate({ phase: 'ready', percent: 100 }))
  await click('重启并安装')
  calls = await page.evaluate(() => window.calls)
  assert.deepEqual(calls.slice(-3).map((c) => c[0]), ['open', 'check', 'install'])
  assert.ok(await fit())
  const warm = light.loaded.filter((item) => !item.cold)
  assert.ok(warm.some((item) => /DesktopPanel.*\.js$/.test(item.url)), 'DesktopPanel chunk loaded on demand')
  assert.ok(warm.some((item) => /DesktopPanel.*\.css$/.test(item.url) && item.body.includes('key-reveal__')),
    'KeyReveal styles ship inside the lazy desktop panel CSS')
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light')
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden' })
  assert.deepEqual(light.errors, [])
  assert.deepEqual(light.consoleErrors, [])
  await light.context.close()

  // ---------- 3. Dark theme BYOK KeyReveal screenshot ----------
  const dark = await open({ theme: 'dark', initial: {
    aiMode: 'custom', customProvider: 'openai', customBaseUrl: 'https://api.deepseek.com/v1',
    customModel: 'deepseek-chat', customSecret: CUSTOM_SECRET, relaySecret: RELAY_SECRET,
  } })
  const darkPage = dark.page
  dark.markWarm()
  await tool(darkPage, '桌面设置与更新')
  const darkPanel = darkPage.getByRole('dialog', { name: '桌面设置与更新' })
  await darkPanel.waitFor()
  assert.equal(await darkPanel.getByRole('tab', { name: '自有 AI（自带 Key）' }).getAttribute('aria-selected'), 'true')
  assert.match(await darkPanel.locator('.desk-preset-hint').innerText(), /DeepSeek/)
  const darkKey = darkPanel.locator('.key-reveal[data-key-reveal-label="自有 AI API 密钥"]')
  await darkKey.waitFor()
  assert.ok(!(await darkPanel.innerText()).includes(CUSTOM_SECRET))
  const darkBox = await darkKey.locator('.key-reveal__reveal').boundingBox()
  await darkPage.mouse.move(darkBox.x + darkBox.width / 2, darkBox.y + darkBox.height / 2)
  await darkPage.mouse.down()
  await darkPanel.locator('.key-reveal[data-key-reveal-label="自有 AI API 密钥"][data-state="revealed"]').waitFor()
  assert.equal(await darkKey.locator('.key-reveal__value').innerText(), CUSTOM_SECRET)
  await wait(900)
  assert.ok(await darkKey.locator('.key-reveal__timer').isVisible())
  await darkPage.evaluate(() => document.fonts.ready)
  await darkPage.screenshot({ path: join(shots, 'desktop-byok-keyreveal-dark.png'), animations: 'allow', caret: 'hide' })
  await darkPage.mouse.up()
  await darkPanel.locator('.key-reveal[data-key-reveal-label="自有 AI API 密钥"][data-state="hidden"]').waitFor()
  assert.ok(!(await darkPanel.innerText()).includes(CUSTOM_SECRET))
  assert.equal(await darkPage.evaluate(() => document.documentElement.dataset.theme), 'dark')
  assert.ok(await darkPage.evaluate(() => [document.documentElement, document.querySelector('dialog')]
    .every((el) => el.scrollWidth <= el.clientWidth + 1)))
  assert.deepEqual(dark.errors, [])
  assert.deepEqual(dark.consoleErrors, [])
  const darkWarm = dark.loaded.filter((item) => !item.cold)
  assert.ok(darkWarm.some((item) => /DesktopPanel.*\.js$/.test(item.url)))
  console.log('PASS dark BYOK KeyReveal hold reveal screenshot, 0 pageerror, 0 console error')
  await darkPage.keyboard.press('Escape')
  await darkPanel.waitFor({ state: 'hidden' })
  await dark.context.close()
}, undefined, { localOnly: true })
