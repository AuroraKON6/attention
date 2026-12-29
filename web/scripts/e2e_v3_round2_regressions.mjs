// Production bundle + real Chrome + live backend regressions for v1.0.4 round 2:
// desktop uiPrefs source-of-truth, slow hydration logout guard, FSRS daily review alert,
// AskPanel model propagation, and ReviewView/StrictQuizDialog voiceInput gating.
import assert from 'node:assert/strict'
import { withServer } from './unified_host.mjs'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const FAKE_RECOGNITION = `
class FakeRecognition {
  constructor() { this.lang = ''; this.continuous = false; this.interimResults = false; this.active = false }
  start() {
    this.active = true
    setTimeout(() => {
      if (!this.active) return
      this.onstart?.()
      setTimeout(() => { if (this.active) this.onresult?.({ results: [[{ transcript: '口述回归测试' }]] }) }, 40)
    }, 20)
  }
  stop() { if (!this.active) return; this.active = false; setTimeout(() => this.onend?.(), 60) }
  abort() { this.active = false; setTimeout(() => this.onend?.(), 10) }
}
window.SpeechRecognition = FakeRecognition
window.webkitSpeechRecognition = FakeRecognition
`

function bridgeInit(arg = {}) {
  const saved = { ...(arg.main || {}) }
  const calls = []
  const loads = []
  const listeners = new Set()
  let releaseSlow
  let delayedResolve = null
  let logoutCalls = 0
  const slow = new Promise((resolve) => { releaseSlow = resolve })
  const baseUser = () => ({
    user_id: arg.userId || 'unified', display_name: 'Unified', role: 'user', plan: arg.plan || 'pro',
  })
  window.__uiPrefs = { saved, calls, loads }
  window.__releaseSlow = (value) => releaseSlow(value)
  window.__emitAuth = (state) => { listeners.forEach((listener) => listener(state)) }
  window.__armAuthDelay = () => { window.__authDelayArmed = true }
  window.__authWaiting = () => Boolean(delayedResolve)
  window.__releaseAuth = (state) => {
    if (!delayedResolve) return
    const resolve = delayedResolve
    delayedResolve = null
    resolve(state)
  }
  window.__logoutCalls = () => logoutCalls
  window.attentionDesktop = {
    authState: async () => {
      if (window.__authDelayArmed) {
        window.__authDelayArmed = false
        return await new Promise((resolve) => { delayedResolve = resolve })
      }
      return { loggedIn: arg.loggedIn !== false, authServerUrl: '', user: baseUser() }
    },
    authRedeem: async () => ({ ...baseUser(), plan: 'pro' }),
    authLogout: async () => { logoutCalls += 1; return { loggedIn: false, authServerUrl: '', user: null } },
    getSettings: async () => ({
      relayUrl: '', relayToken: '', hasRelayToken: false, updateUrl: '', autoCheckUpdates: false,
      aiMode: 'relay', customProvider: 'bailian', customBaseUrl: '', customModel: '',
      dataDir: '/tmp/attention', appVersion: '1.0.4', platform: 'darwin', arch: 'arm64', packaged: false,
    }),
    saveSettings: async () => ({ ok: true, restarted: false, settings: {} }),
    getUpdateState: async () => ({ phase: 'idle', currentVersion: '1.0.4' }),
    onUpdateState: () => () => {},
    onAuthState: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    uiPrefsLoad: async (userId) => {
      loads.push(userId)
      if (userId === 'slow') return slow
      return saved[userId] ?? null
    },
    uiPrefsSave: async (userId, data) => {
      calls.push([userId, data])
      saved[userId] = data
      return { ok: true }
    },
  }
}

function notificationInit(arg = {}) {
  window.__notifications = []
  class FakeNotification {
    static permission = arg.permission || 'granted'
    static async requestPermission() { FakeNotification.permission = 'granted'; return 'granted' }
    constructor(title, options) {
      this.title = title
      this.options = options
      window.__notifications.push({ title, options })
    }
    close() {}
  }
  window.Notification = FakeNotification
  window.__alertSeed = arg
}

async function open(browser, base, token, {
  settings = null, bridge = null, bridgeArg = undefined, fakeSpeech = false, notification = null, width = 1440,
} = {}) {
  const context = await browser.newContext({ viewport: { width, height: 960 }, deviceScaleFactor: 1, locale: 'zh-CN' })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const errors = []
  const requests = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('request', (request) => requests.push(new URL(request.url()).pathname))
  await page.addInitScript(({ token, settings }) => {
    if (token) localStorage.setItem('lumina_bearer_token', token)
    if (!localStorage.getItem('lumina.theme')) localStorage.setItem('lumina.theme', 'light')
    if (settings) localStorage.setItem('attention.settings.v1:unified', JSON.stringify(settings))
  }, { token, settings })
  if (fakeSpeech) await page.addInitScript(FAKE_RECOGNITION)
  if (notification) await page.addInitScript(notificationInit, notification)
  if (bridge) await page.addInitScript(bridge, bridgeArg)
  return { context, page, errors, requests }
}

await withServer(async ({ browser, base, token, api }) => {
  // ---------- 1. Desktop prefsBridge: stale reused-port localStorage cannot override main ui-prefs ----------
  {
    const main = {
      unified: {
        version: 1,
        skin: { skinId: 'gravity-dots', overlay: 0.42, blur: 2 },
        settings: { voiceInput: true, defaultSpace: 'learn', plugins: { fsrs: true } },
      },
    }
    const run = await open(browser, base, token, { bridge: bridgeInit, bridgeArg: { main } })
    const { page } = run
    await page.addInitScript(() => {
      localStorage.setItem('attention_skin_v1:unified', JSON.stringify({ skinId: 'default', overlay: 0 }))
      localStorage.setItem('attention.settings.v1:unified', JSON.stringify({ voiceInput: false, defaultSpace: 'graph' }))
      localStorage.setItem('attention.onboarding.v1:unified', JSON.stringify({ visited: ['review'] }))
    })
    await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
    await page.locator('.library-v8').waitFor()
    await page.waitForFunction(() => {
      const skin = JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}')
      return skin.skinId === 'gravity-dots'
    })
    const state = await page.evaluate(() => ({
      skin: JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}'),
      settings: JSON.parse(localStorage.getItem('attention.settings.v1:unified') || '{}'),
      onboarding: localStorage.getItem('attention.onboarding.v1:unified'),
      loads: window.__uiPrefs.loads,
      calls: window.__uiPrefs.calls,
    }))
    assert.equal(state.skin.skinId, 'gravity-dots')
    assert.equal(state.settings.voiceInput, true)
    assert.equal(state.settings.defaultSpace, 'learn')
    assert.equal(state.onboarding, null, 'stale local records absent in main must be removed')
    assert.deepEqual(state.loads, ['unified'])
    assert.deepEqual(state.calls, [], 'hydration must not write reused-port localStorage back to uiPrefsSave')
    assert.deepEqual(run.errors, [])
    await run.context.close()
    console.log('PASS prefsBridge: main ui-prefs overwrite stale localStorage, no pre-hydration write-back')
  }

  // ---------- 2. Empty desktop main stays authoritative: stale local records are cleared, not backfilled ----------
  {
    const run = await open(browser, base, token, { bridge: bridgeInit, bridgeArg: { main: {} } })
    const { page } = run
    await page.addInitScript(() => {
      localStorage.setItem('attention_skin_v1:unified', JSON.stringify({ skinId: 'aurora-waves', overlay: 0.5 }))
      localStorage.setItem('attention.settings.v1:unified', JSON.stringify({ voiceInput: false }))
    })
    await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
    await page.locator('.library-v8').waitFor()
    await page.waitForFunction(() => window.__uiPrefs.loads.includes('unified'))
    const hydrated = await page.evaluate(() => ({
      skin: localStorage.getItem('attention_skin_v1:unified'),
      settings: localStorage.getItem('attention.settings.v1:unified'),
      calls: window.__uiPrefs.calls,
    }))
    assert.equal(hydrated.skin, null, 'empty main must clear reused-port skin instead of migrating it')
    assert.equal(hydrated.settings, null, 'empty main must clear reused-port settings instead of migrating them')
    assert.deepEqual(hydrated.calls, [], 'empty main hydration must never call uiPrefsSave')
    await page.goto(base + '/#/settings?section=appearance', { waitUntil: 'networkidle' })
    await page.locator('[data-skin-id="gravity-dots"]').waitFor()
    await page.locator('[data-skin-id="gravity-dots"]').click()
    await page.waitForFunction(() => window.__uiPrefs.calls.length === 1)
    const saved = await page.evaluate(() => ({
      calls: window.__uiPrefs.calls,
      skin: JSON.parse(localStorage.getItem('attention_skin_v1:unified') || '{}'),
      settings: localStorage.getItem('attention.settings.v1:unified'),
    }))
    assert.equal(saved.calls[0][0], 'unified')
    assert.equal(saved.calls[0][1].skin.skinId, 'gravity-dots')
    assert.equal(saved.calls[0][1].settings, undefined, 'stale settings must not be backfilled by the edit')
    assert.equal(saved.skin.skinId, 'gravity-dots')
    assert.deepEqual(run.errors, [])
    await run.context.close()
    console.log('PASS prefsBridge: empty desktop main clears stale localStorage and writes only explicit UI edits')
  }

  // ---------- 3. Slow hydration finishing after logout must not restore identity ----------
  {
    const main = { unified: { version: 1, settings: { voiceInput: true } } }
    const run = await open(browser, base, token, { bridge: bridgeInit, bridgeArg: { main } })
    const { page } = run
    await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
    await page.locator('.library-v8').waitFor()
    await page.evaluate(() => window.__emitAuth({
      loggedIn: true,
      user: { user_id: 'slow', display_name: 'Slow', role: 'user', plan: 'pro' },
    }))
    await page.waitForFunction(() => window.__uiPrefs.loads.includes('slow'))
    await page.evaluate(() => window.__emitAuth({ loggedIn: false, user: null }))
    await page.locator('.auth-gate').waitFor()
    assert.equal(await page.evaluate(() => localStorage.getItem('lumina.identity')), null)
    await page.evaluate(() => window.__releaseSlow({ version: 1, skin: { skinId: 'gravity-dots' } }))
    await wait(450)
    assert.equal(await page.locator('.shell').count(), 0, 'stale hydration must not remount Shell')
    assert.equal(await page.locator('.auth-gate').count(), 1)
    assert.equal(await page.evaluate(() => localStorage.getItem('lumina.identity')), null)
    await run.context.close()
    console.log('PASS slow hydration after logout is discarded and identity stays signed out')
  }

  // ---------- 3b. refreshAuth returning after logout must not restore the signed-out user ----------
  {
    const run = await open(browser, base, token, { bridge: bridgeInit, bridgeArg: { userId: 'unified', plan: 'free' } })
    const { page } = run
    await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
    await page.locator('.library-v8').waitFor()
    await page.locator('[data-account-trigger]').click()
    await page.getByRole('menuitem', { name: /升级会员/ }).click()
    await page.locator('[data-testid="membership-modal"]').waitFor()
    await page.evaluate(() => window.__armAuthDelay())
    await page.locator('#membership-redeem-code').fill('ATTENTION-PRO-2026')
    await page.getByRole('button', { name: '立即激活' }).click()
    await page.waitForFunction(() => window.__authWaiting())
    await page.evaluate(() => { document.querySelector('[data-account-trigger]')?.click() })
    await page.waitForFunction(() => [...document.querySelectorAll('[role=menuitem]')]
      .some((el) => el.textContent?.includes('退出登录')))
    await page.evaluate(() => {
      const button = [...document.querySelectorAll('[role=menuitem]')].find((el) => el.textContent?.includes('退出登录'))
      button?.click()
    })
    await page.locator('.auth-gate').waitFor()
    assert.equal(await page.evaluate(() => window.__logoutCalls()), 1)
    await page.evaluate(() => window.__releaseAuth({
      loggedIn: true, authServerUrl: '', user: { user_id: 'unified', display_name: 'Unified', role: 'user', plan: 'pro' },
    }))
    await wait(450)
    assert.equal(await page.locator('.shell').count(), 0, 'late refreshAuth must not remount Shell after logout')
    assert.equal(await page.locator('.auth-gate').count(), 1)
    assert.equal(await page.evaluate(() => localStorage.getItem('lumina.identity')), null)
    assert.deepEqual(run.errors, [])
    await run.context.close()
    console.log('PASS refreshAuth late reply after logout is discarded and identity stays signed out')
  }

  // ---------- 3c. Late loadSources after logout must not write stale sources back ----------
  {
    const run = await open(browser, base, token, { bridge: bridgeInit, bridgeArg: { userId: 'unified', plan: 'free' } })
    const { page } = run
    let releaseSources
    const sourcesGate = new Promise((resolve) => { releaseSources = resolve })
    let sourcesHeld = false
    await page.route('**/v3/sources*', async (route) => {
      if (sourcesHeld) return route.continue()
      sourcesHeld = true
      await sourcesGate
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ items: [{ source_id: 'stale-late', kind: 'article', title: 'STALE-LATE-SOURCE', url: null }] }),
      })
    })
    await page.goto(base + '/#/learn', { waitUntil: 'domcontentloaded' })
    for (let i = 0; i < 100 && !sourcesHeld; i++) await wait(50)
    assert.ok(sourcesHeld, 'boot must request /v3/sources')
    await page.evaluate(() => window.__emitAuth({ loggedIn: false, user: null }))
    await page.locator('.auth-gate').waitFor()
    releaseSources()
    await wait(450)
    await page.evaluate(() => window.__emitAuth({
      loggedIn: true, user: { user_id: 'unified', display_name: 'Unified', role: 'user', plan: 'pro' },
    }))
    await page.locator('.library-v8').waitFor()
    await page.locator('.v8-sources').waitFor()
    assert.doesNotMatch(await page.locator('.v8-sources').innerText(), /STALE-LATE-SOURCE/, 'late loadSources after logout must be discarded')
    assert.equal(await page.locator('.v8-sources .v8-count').innerText(), '0')
    assert.deepEqual(run.errors, [])
    await run.context.close()
    console.log('PASS late loadSources after logout does not restore stale sources')
  }

  // ---------- 4. dailyReviewAlert grants in settings, waits for reminder time and reports the real due count ----------
  {
    const now = new Date()
    const future = new Date(now.getTime() + 5 * 60000)
    const hhmm = (date) => String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0')
    const futureTime = future.toDateString() === now.toDateString() ? hhmm(future) : '23:59'
    const settings = { fsrsNotify: true, reviewReminderTime: futureTime, plugins: { fsrs: true }, voiceInput: true }
    const run = await open(browser, base, token, { settings, notification: { permission: 'default' } })
    const { page } = run
    let dueRequests = 0
    await page.route('**/reviews/due*', async (route) => {
      dueRequests += 1
      const url = new URL(route.request().url())
      assert.equal(url.searchParams.get('limit'), '100')
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ items: [{ node_id: 'n1' }, { node_id: 'n2' }, { node_id: 'n3' }] }),
      })
    })
    await page.goto(base + '/#/settings?section=notifications', { waitUntil: 'networkidle' })
    const grant = page.locator('[data-notification-request]')
    await grant.waitFor()
    assert.equal(await page.evaluate(() => Notification.permission), 'default')
    await grant.click()
    await page.waitForFunction(() => Notification.permission === 'granted')
    assert.equal(await page.locator('[data-notification-permission]').innerText(), '已授权')
    await page.evaluate(() => { window.location.hash = '/learn' })
    await page.locator('.library-v8').waitFor()
    await wait(700)
    assert.equal(dueRequests, 0, 'must not query due reviews before reviewReminderTime')
    assert.equal(await page.evaluate(() => window.__notifications.length), 0)
    await page.evaluate(() => {
      const key = 'attention.settings.v1:unified'
      const next = { ...JSON.parse(localStorage.getItem(key) || '{}'), reviewReminderTime: '00:00' }
      localStorage.setItem(key, JSON.stringify(next))
      window.dispatchEvent(new CustomEvent('attention:settings-changed', { detail: { userId: 'unified' } }))
    })
    await page.waitForFunction(() => window.__notifications.length === 1)
    const notice = await page.evaluate(() => ({
      notice: window.__notifications[0],
      last: localStorage.getItem('lumina.reminders.jwt.unified.last'),
      today: (() => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') })(),
    }))
    assert.equal(notice.notice.title, 'FSRS-6 复习提醒')
    assert.equal(notice.notice.options.body, '今天有 3 条笔记到期需要 FSRS-6 复习。')
    assert.ok(dueRequests >= 1)
    assert.equal(notice.last, notice.today)
    const betDue = dueRequests
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('attention:settings-changed', { detail: { userId: 'unified' } })))
    await wait(350)
    assert.equal(await page.evaluate(() => window.__notifications.length), 1, 'same day alerts once')
    assert.equal(dueRequests, betDue)
    await run.context.close()
    console.log('PASS dailyReviewAlert grants in settings, waits for reminder time, counts all due notes and alerts once')
  }

  // ---------- 4b. 101 due reviews with a 100-item page reports the server total ----------
  {
    const run = await open(browser, base, token, {
      settings: { fsrsNotify: true, reviewReminderTime: '00:00', plugins: { fsrs: true }, voiceInput: true },
      notification: { permission: 'granted' },
    })
    const { page } = run
    await page.route('**/reviews/due*', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        items: Array.from({ length: 100 }, (_, i) => ({ node_id: 'n' + i })),
        total: 101,
      }),
    }))
    await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
    await page.locator('.library-v8').waitFor()
    await page.waitForFunction(() => window.__notifications.length === 1)
    const body = await page.evaluate(() => window.__notifications[0].options.body)
    assert.equal(body, '今天有 101 条笔记到期需要 FSRS-6 复习。')
    assert.deepEqual(run.errors, [])
    await run.context.close()
    console.log('PASS due notification reports total 101 when the page returns only 100 items')
  }

  // ---------- 5. AskPanel sends the selected/default model with the study_ask request ----------
  {
    const note = await api('/v3/documents', {
      kind: 'note', title: '模型回归笔记', markdown: '# 模型\n\n请解释光合作用。', tags: [],
    }, 'POST', 'unified')
    const run = await open(browser, base, token, {
      settings: { agentModel: 'model-b', voiceInput: true, streaming: true },
    })
    const { page } = run
    await page.route('**/v3/ai/capabilities', async (route) => {
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          configured: true, provider: 'openai', chat_model: 'model-a',
          chat_models: [{ id: 'model-a' }, { id: 'model-b' }],
          vision_enabled: false, tts_enabled: false, embedding_enabled: false,
        }),
      })
    })
    const frames = []
    page.on('websocket', (ws) => ws.on('framesent', (event) => frames.push(String(event.payload))))
    await page.goto(base + '/#/learn?doc=' + encodeURIComponent(note.id), { waitUntil: 'networkidle' })
    await page.locator('.cm-content').waitFor()
    await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
    await page.locator('.ask-panel').waitFor()
    const select = page.locator('.ask-panel [data-ask-model]')
    await page.waitForFunction(() => document.querySelector('.ask-panel [data-ask-model]')?.value === 'model-b')
    assert.equal(await select.inputValue(), 'model-b')
    await select.selectOption('model-a')
    await page.locator('.ask-panel textarea').fill('请用一句话解释光合作用')
    await page.waitForFunction(() => {
      const button = [...document.querySelectorAll('.ask-panel button')].find((el) => el.textContent?.includes('发送提问'))
      return Boolean(button && !button.disabled)
    })
    await page.getByRole('button', { name: '发送提问' }).click()
    let asked = null
    for (let i = 0; i < 60 && !asked; i++) {
      for (const raw of frames) {
        try {
          const frame = JSON.parse(raw)
          if (frame.type === 'study_ask' && frame.payload?.text?.includes('光合作用')) { asked = frame; break }
        } catch { /* non-JSON frame */ }
      }
      if (!asked) await wait(100)
    }
    assert.ok(asked, 'missing study_ask websocket frame')
    assert.equal(asked.payload.model, 'model-a')
    assert.equal(asked.payload.doc_id, note.id)
    await page.locator('.ask-panel .ask-reply small').getByText('本地提示').waitFor()
    const replyText = await page.locator('.ask-panel .ask-reply').innerText()
    assert.doesNotMatch(replyText, /invalid_context|无法核实这段原文|暂时无法回答/)
    assert.deepEqual(run.errors, [])
    await run.context.close()
    console.log('PASS AskPanel note question with model gets a normal backend reply, never invalid_context')
  }

  // ---------- 5b. Annotation AI question with selected model gets a real backend reply ----------
  {
    const article = await api('/v3/sources', {
      kind: 'article', title: '模型回归资料', text: '# 光合作用\n\n光合作用把光能转化为化学能。',
    }, 'POST', 'unified')
    const run = await open(browser, base, token, {
      settings: { agentModel: 'model-b', voiceInput: true, streaming: true },
    })
    const { page } = run
    await page.route('**/v3/ai/capabilities', async (route) => {
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          configured: true, provider: 'openai', chat_model: 'model-a',
          chat_models: [{ id: 'model-a' }, { id: 'model-b' }],
          vision_enabled: false, tts_enabled: false, embedding_enabled: false,
        }),
      })
    })
    const frames = []
    page.on('websocket', (ws) => ws.on('framesent', (event) => frames.push(String(event.payload))))
    await page.goto(base + '/#/learn?source=' + encodeURIComponent(article.source_id), { waitUntil: 'networkidle' })
    const block = page.locator('.reader-article [data-block]').filter({ hasText: '光能转化为化学能' }).first()
    await block.waitFor()
    await block.evaluate((el) => {
      const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()
      window.getSelection().setBaseAndExtent(text, 0, text, 4)
    })
    await page.locator('.reader-selection').waitFor()
    await page.getByRole('button', { name: '问 AI', exact: true }).click()
    await page.locator('.ask-panel').waitFor()
    await page.waitForFunction(() => document.querySelector('.ask-panel [data-ask-model]')?.value === 'model-b')
    await page.locator('.ask-panel textarea').fill('请用一句话解释光合作用')
    await page.waitForFunction(() => {
      const button = [...document.querySelectorAll('.ask-panel button')].find((el) => el.textContent?.includes('发送提问'))
      return Boolean(button && !button.disabled)
    })
    await page.getByRole('button', { name: '发送提问' }).click()
    let asked = null
    for (let i = 0; i < 80 && !asked; i++) {
      for (const raw of frames) {
        try {
          const frame = JSON.parse(raw)
          if (frame.type === 'study_ask' && frame.payload?.annotation_id && frame.payload?.text?.includes('光合作用')) {
            asked = frame
            break
          }
        } catch { /* non-JSON frame */ }
      }
      if (!asked) await wait(100)
    }
    assert.ok(asked, 'missing annotation study_ask websocket frame')
    assert.equal(asked.payload.model, 'model-b')
    await page.locator('.ask-panel .ask-reply small').getByText('本地提示').waitFor()
    const replyText = await page.locator('.ask-panel .ask-reply').innerText()
    assert.doesNotMatch(replyText, /invalid_context|无法核实这段原文|暂时无法回答/)
    assert.deepEqual(run.errors, [])
    await run.context.close()
    console.log('PASS annotation AskPanel forwards model and receives a normal backend reply')
  }

  // ---------- 6. ReviewView + StrictQuizDialog honour the voiceInput switch ----------
  const source = await api('/sources', {
    kind: 'text', title: '口述设置复习源',
    text: '光合作用把光能转化为化学能。\n\n线粒体是有氧呼吸的主要场所。',
  }, 'POST', 'unified')
  const sourceId = source.source_id ?? source.id
  {
    const run = await open(browser, base, token, {
      settings: { voiceInput: false, plugins: { fsrs: true } }, fakeSpeech: true,
    })
    const { page } = run
    await page.goto(base + '/#/review', { waitUntil: 'networkidle' })
    await page.locator('.review-page').waitFor()
    await page.getByText('老师带复习', { exact: true }).click()
    const start = page.getByRole('button', { name: '开始老师带复习' })
    await start.waitFor()
    await start.click()
    await page.locator('.answer-input').waitFor()
    const mic = page.locator('.answer-foot .mic')
    assert.equal(await mic.isDisabled(), true)
    assert.match(await mic.getAttribute('title'), /口述语音已在「设置 → 聊天与语音」中关闭/)
    assert.match(await page.locator('.answer-input').getAttribute('placeholder'), /口述语音已在「设置 → 聊天与语音」中关闭/)
    await page.evaluate(() => {
      const key = 'attention.settings.v1:unified'
      const next = { ...JSON.parse(localStorage.getItem(key) || '{}'), voiceInput: true }
      localStorage.setItem(key, JSON.stringify(next))
      window.dispatchEvent(new CustomEvent('attention:settings-changed', { detail: { userId: 'unified' } }))
    })
    await page.waitForFunction(() => !document.querySelector('.answer-foot .mic')?.disabled)
    assert.equal(await mic.isEnabled(), true)
    await run.context.close()
    console.log('PASS ReviewView disables voice capture when voiceInput is off and re-enables live')
  }
  {
    const settings = await (await fetch(base + '/v3/study/settings', {
      headers: { Authorization: 'Bearer ' + token },
    })).json()
    const patched = await api('/v3/study/settings', {
      base_rev: settings.rev, mode: 'strict', source_ids: [sourceId], minutes: 30,
    }, 'PATCH', 'unified')
    assert.equal(patched.rev, settings.rev + 1)
    let day = await api('/v3/study/today', {}, 'POST', 'unified')
    for (let guard = 0; guard < 100; guard++) {
      const task = day.items.find((item) => item.item_id && item.through < item.to)
      if (!task) break
      day = await api('/v3/study/progress', {
        local_day: day.local_day, base_rev: day.rev, item_id: task.item_id, through: task.to,
      }, 'POST', 'unified')
    }
    const run = await open(browser, base, token, {
      settings: { voiceInput: false, plugins: { fsrs: true } }, fakeSpeech: true,
    })
    const { page } = run
    await page.goto(base + '/#/today', { waitUntil: 'networkidle' })
    await page.locator('.study-page').waitFor()
    await page.getByRole('button', { name: /开始两分钟验真|重新取题/ }).click()
    await page.locator('.study-quiz').waitFor()
    const voiceButton = page.locator('.study-quiz button').filter({ hasText: '语音输入' })
    assert.equal(await voiceButton.isDisabled(), true)
    assert.match(await voiceButton.getAttribute('title'), /口述语音已在「设置 → 聊天与语音」中关闭/)
    await page.evaluate(() => {
      const key = 'attention.settings.v1:unified'
      const next = { ...JSON.parse(localStorage.getItem(key) || '{}'), voiceInput: true }
      localStorage.setItem(key, JSON.stringify(next))
      window.dispatchEvent(new CustomEvent('attention:settings-changed', { detail: { userId: 'unified' } }))
    })
    await page.waitForFunction(() => {
      const button = [...document.querySelectorAll('.study-quiz button')].find((el) => el.textContent?.includes('语音输入'))
      return Boolean(button && !button.disabled)
    })
    await run.context.close()
    console.log('PASS StrictQuizDialog disables voice input when voiceInput is off and re-enables live')
  }
  console.log('ROUND2_REGRESSIONS_OK')
}, undefined, { localOnly: true })
