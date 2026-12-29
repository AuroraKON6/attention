// Attention v1.4.1 UI: smart collapsible rail, 44px top bar, responsive shells,
// macOS traffic-light safe area, desktop mini-timer bridge and compact local data card.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { withServer } from './unified_host.mjs'

const LONG_DIR = '/Users/learner/Library/Application Support/Attention/data/2026/v141/very/long/desktop/data-directory/for/ellipsis/check/final-segment'
const VIEWPORTS = [[1440, 900], [1280, 800], [1024, 768], [768, 1024], [390, 844]]
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function installDesktop({ longDir }) {
    const config = {
      relayUrl: '', relayToken: '', hasRelayToken: false, relayTokenPreview: '',
      updateUrl: '', autoCheckUpdates: true, aiMode: 'relay', customProvider: 'bailian',
      customBaseUrl: '', customModel: '', hasCustomApiKey: false, customApiKeyPreview: '',
      dataDir: longDir, appVersion: '1.4.1', platform: 'darwin', arch: 'arm64', packaged: true,
    }
    window.__openCount = 0
    window.__miniOpen = 0
    window.__miniSnapshots = []
    window.__miniControl = null
    window.attentionDesktop = {
      platform: 'darwin',
      getSettings: async () => ({ ...config }),
      saveSettings: async () => ({ ok: true, restarted: false, settings: { ...config } }),
      testRelay: async () => ({ ok: true, latencyMs: 10, configured: true, models: [] }),
      openDataDir: async () => { window.__openCount += 1 },
      getUpdateState: async () => ({ currentVersion: '1.4.1', phase: 'idle' }),
      checkForUpdates: async () => ({ currentVersion: '1.4.1', phase: 'idle' }),
      downloadUpdate: async () => ({ currentVersion: '1.4.1', phase: 'idle' }),
      installAndRestart: async () => ({ ok: true }),
      onUpdateState: () => () => {},
      miniTimerOpen: async () => { window.__miniOpen += 1 },
      miniTimerUpdate: (snapshot) => { window.__miniSnapshots.push(snapshot) },
      onMiniTimerControl: (listener) => { window.__miniControl = listener; return () => { window.__miniControl = null } },
    }
}

async function openPage(browser, base, token, { width, height, theme = 'light', bridge = false, clipboard = false }) {
  const mobile = width <= 767
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: mobile ? 2 : 1, locale: 'zh-CN',
    isMobile: mobile, hasTouch: mobile,
  })
  if (clipboard) await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const errors = []
  const consoleErrors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  await page.addInitScript(({ token, theme }) => {
    localStorage.setItem('lumina_bearer_token', token)
    localStorage.setItem('lumina.theme', theme)
  }, { token, theme })
  if (bridge) await page.addInitScript(installDesktop, { longDir: LONG_DIR })
  return { context, page, errors, consoleErrors }
}

async function goHash(page, route, ready) {
  await page.evaluate((value) => { location.hash = value }, route)
  await page.locator(ready).first().waitFor()
  await wait(160)
  await page.evaluate(() => document.fonts.ready)
}

async function audit(page, label) {
  const info = await page.evaluate(() => {
    const bad = []
    const doc = document.documentElement
    if (doc.scrollWidth > innerWidth + 1) bad.push(['doc', doc.scrollWidth, innerWidth])
    if (document.body.scrollWidth > innerWidth + 1) bad.push(['body', document.body.scrollWidth, innerWidth])
    const selectors = ['.shell', '.stage', '.topbar', '.rail', '.study-page', '.study-wrap', '.settings-center',
      '.sc-main', '.sc-content', '.workspace', '.note-pane', '.source-pane']
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!el.checkVisibility({ checkVisibilityCSS: true }) || !el.clientWidth) continue
        if (el.scrollWidth > el.clientWidth + 1) bad.push([sel, el.scrollWidth, el.clientWidth])
      }
    }
    const topbar = document.querySelector('.topbar')
    const rail = document.querySelector('.rail')
    const railVisible = Boolean(rail && rail.checkVisibility({ checkVisibilityCSS: true }) && rail.clientWidth)
    const settings = document.querySelector('.settings-center')
    const tabbar = document.querySelector('.tabbar')
    const topbarButtons = topbar
      ? [...topbar.querySelectorAll('button')].filter((el) => el.checkVisibility({ checkVisibilityCSS: true }) && el.clientWidth)
        .map((el) => [el.dataset.globalSearch !== undefined ? 'search' : el.dataset.themeToggle !== undefined ? 'theme'
          : el.dataset.accountTrigger !== undefined ? 'account' : el.dataset.miniTimerTrigger !== undefined ? 'mini' : 'timer',
        el.offsetWidth, el.offsetHeight])
      : []
    return {
      bad,
      topbarH: topbar ? Math.round(topbar.getBoundingClientRect().height) : null,
      topbarTitle: document.querySelector('[data-topbar-title]')?.textContent ?? null,
      railWidth: railVisible ? Math.round(rail.getBoundingClientRect().width) : 0,
      settings: Boolean(settings),
      tabbar: Boolean(tabbar && tabbar.checkVisibility({ checkVisibilityCSS: true }) && tabbar.clientWidth),
      kbdVisible: Boolean(document.querySelector('.topbar-kbd')?.checkVisibility({ checkVisibilityCSS: true }) && document.querySelector('.topbar-kbd').clientWidth),
      miniBtnCount: [...document.querySelectorAll('[data-mini-timer-trigger]')].filter((el) => el.checkVisibility({ checkVisibilityCSS: true })).length,
      topbarButtons,
    }
  })
  assert.deepEqual(info.bad, [], label + ' overflow: ' + JSON.stringify(info.bad))
  const w = page.viewportSize().width
  if (info.topbarH !== null) assert.equal(info.topbarH, 44, label + ' topbar must be 44px')
  if (w < 768) {
    assert.equal(info.railWidth, 0, label + ' rail hidden on phone')
    if (!info.settings) assert.equal(info.tabbar, true, label + ' tabbar visible on phone')
    assert.equal(info.kbdVisible, false, label + ' hides ⌘K on phone')
    for (const [name, bw, bh] of info.topbarButtons) {
      assert.ok(bw >= 44 && bh >= 44, `${label} topbar ${name} target ${bw}x${bh}`)
    }
  } else {
    if (!info.settings) assert.equal(info.tabbar, false, label + ' tabbar hidden on desktop/tablet')
  }
  return info
}

await withServer(async ({ browser, base, token, api }) => {
  const note = await api('/v3/documents', {
    kind: 'note', title: '导航布局测试笔记',
    markdown: '# 导航布局\n\n## 焦点\n阅读区和笔记栏的宽度在浮层导航展开时不能被挤压。',
  }, 'POST', 'unified')
  const source = await api('/v3/sources', {
    kind: 'article', title: '导航布局测试资料',
    text: '# 阅读资料\n\n双栏阅读时左右两栏都应保持原有宽度。',
  }, 'POST', 'unified')

  // ---------- 1. Five viewports × light/dark: no overflow, rail and topbar rules ----------
  for (const [width, height] of VIEWPORTS) {
    const run = await openPage(browser, base, token, { width, height })
    const { page } = run
    await page.goto(base + '/#/learn?doc=' + note.id, { waitUntil: 'networkidle' })
    await page.locator('.topbar').waitFor()
    await page.locator('.note-pane').waitFor()
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') {
        await goHash(page, '/today', '.study-page')
        await page.locator('[data-theme-toggle]').click()
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
      }
      await goHash(page, '/learn?doc=' + note.id, '.note-pane')
      let info = await audit(page, `learn-${width}-${theme}`)
      assert.equal(info.topbarTitle, '学习现场')
      if (width >= 768) assert.equal(info.railWidth, 60, `learn rail must stay 60px at ${width}`)
      await goHash(page, '/today', '.study-page [data-today-hero]')
      info = await audit(page, `today-${width}-${theme}`)
      assert.equal(info.topbarTitle, '今日学习计划')
      const expected = width >= 1181 ? 200 : width >= 768 ? 60 : 0
      assert.equal(info.railWidth, expected, `today rail width at ${width}: ${info.railWidth}`)
      assert.equal(info.miniBtnCount, 0, 'browser mode hides mini timer trigger')
      await goHash(page, '/settings?section=library-settings', '[data-settings-card="local-data-card"]')
      info = await audit(page, `settings-${width}-${theme}`)
      assert.equal(info.settings, true)
      const settingsRail = await page.evaluate(() => {
        const el = document.querySelector('.settings-center > .rail')
        return el && el.checkVisibility({ checkVisibilityCSS: true }) && el.clientWidth
          ? Math.round(el.getBoundingClientRect().width) : 0
      })
      assert.equal(settingsRail, width >= 768 ? 60 : 0, `settings rail width at ${width}`)
    }
    assert.deepEqual(run.errors, [], `pageerror ${width}: ` + run.errors.join(' | '))
    assert.deepEqual(run.consoleErrors, [], `console error ${width}: ` + run.consoleErrors.join(' | '))
    await run.context.close()
  }
  console.log('PASS 5 viewports light/dark: zero overflow, 44px topbar, rail widths and tabbar rules')

  // ---------- 2. 1024px overlay drawer: no column squeeze + Esc / backdrop / navigation close ----------
  {
    const run = await openPage(browser, base, token, { width: 1024, height: 768 })
    const { page } = run
    await page.goto(base + '/#/learn?doc=' + note.id + '&source=' + source.source_id, { waitUntil: 'networkidle' })
    await page.locator('.split-pane').nth(1).waitFor()
    const measure = () => page.evaluate(() => {
      const shell = document.querySelector('.shell')
      const panes = [...document.querySelectorAll('.split-pane')].filter((el) => el.checkVisibility({ checkVisibilityCSS: true }))
      return {
        columns: getComputedStyle(shell).gridTemplateColumns,
        stage: Math.round(document.querySelector('.stage').getBoundingClientRect().width),
        panes: panes.map((el) => Math.round(el.getBoundingClientRect().width)),
      }
    })
    const before = await measure()
    assert.equal(before.panes.length, 2)
    assert.ok(before.panes.every((w) => w >= 320), 'split panes keep >=320px with 60px rail')
    await page.locator('[data-rail-toggle]').click()
    await page.locator('.rail[data-rail-overlay]').waitFor()
    await page.locator('[data-rail-backdrop]').waitFor()
    const during = await measure()
    assert.deepEqual(during, before, 'overlay must not squeeze shell, stage or split panes')
    const overlay = await page.locator('.rail[data-rail-overlay]').evaluate((el) => ({
      width: Math.round(el.getBoundingClientRect().width),
      position: getComputedStyle(el).position,
      z: getComputedStyle(el).zIndex,
    }))
    assert.equal(overlay.width, 200)
    assert.equal(overlay.position, 'fixed')
    assert.equal(overlay.z, '60')
    await page.keyboard.press('Escape')
    await page.locator('.rail[data-rail-overlay]').waitFor({ state: 'detached' })
    await page.locator('[data-rail-toggle]').click()
    await page.locator('[data-rail-overlay]').waitFor()
    await page.locator('[data-rail-backdrop]').click({ position: { x: 500, y: 300 } })
    await page.locator('[data-rail-overlay]').waitFor({ state: 'detached' })
    await page.locator('[data-rail-toggle]').click()
    await page.locator('[data-rail-overlay]').waitFor()
    await page.locator('.rail[data-rail-overlay] .rail-item[aria-label^="今日"]').click()
    await page.waitForFunction(() => location.hash.startsWith('#/today'))
    await page.locator('[data-rail-overlay]').waitFor({ state: 'detached' })

    await goHash(page, '/settings?section=general', '.settings-center [data-settings-section="general"]')
    const settingsBefore = await page.evaluate(() => ({
      content: Math.round(document.querySelector('.sc-content').getBoundingClientRect().width),
      main: Math.round(document.querySelector('.sc-main').getBoundingClientRect().width),
    }))
    await page.locator('[data-rail-toggle]').click()
    await page.locator('.settings-center .rail[data-rail-overlay]').waitFor()
    const settingsDuring = await page.evaluate(() => ({
      content: Math.round(document.querySelector('.sc-content').getBoundingClientRect().width),
      main: Math.round(document.querySelector('.sc-main').getBoundingClientRect().width),
    }))
    assert.deepEqual(settingsDuring, settingsBefore, 'settings drawer must not squeeze content')
    await page.keyboard.press('Escape')
    await page.locator('.settings-center .rail[data-rail-overlay]').waitFor({ state: 'detached' })
    assert.deepEqual(run.errors, [])
    assert.deepEqual(run.consoleErrors, [])
    await run.context.close()
    console.log('PASS 1024px fixed 200px overlay: 0px squeeze on split panes/settings, Esc/backdrop/select close')
  }

  // ---------- 3. Desktop bridge: macOS safe area, compact local data card, mini-timer bridge, rail override ----------
  {
    const run = await openPage(browser, base, token, { width: 1440, height: 960, bridge: true, clipboard: true })
    const { page } = run
    await page.goto(base + '/#/settings?section=library-settings', { waitUntil: 'networkidle' })
    await page.locator('[data-settings-card="local-data-card"]').waitFor()
    await page.locator('[data-data-dir]').waitFor()
    const platform = await page.evaluate(() => document.documentElement.dataset.platform)
    assert.equal(platform, 'darwin')
    const safe = await page.evaluate(() => ({
      railPad: getComputedStyle(document.querySelector('.settings-center > .rail')).paddingTop,
      drag: getComputedStyle(document.querySelector('.settings-center > .rail')).webkitAppRegion,
    }))
    assert.equal(safe.railPad, '52px')
    assert.equal(safe.drag, 'drag')
    const card = await page.evaluate((longDir) => {
      const management = document.querySelector('[data-data-management]')
      const cards = [...management.querySelectorAll(':scope > .sc-card')].map((el) => el.dataset.settingsCard)
      const mode = document.querySelector('[data-data-mode-badge]')
      const code = document.querySelector('code[data-data-dir]')
      const style = getComputedStyle(code)
      return {
        cards, mode: mode?.textContent, title: code.getAttribute('title'), codeText: code.textContent,
        overflow: code.scrollWidth > code.clientWidth, textOverflow: style.textOverflow, whiteSpace: style.whiteSpace,
        text: management.innerText,
      }
    }, LONG_DIR)
    assert.equal(card.cards[0], 'local-data-card')
    assert.equal(card.mode, '桌面本机 · SQLite')
    assert.equal(card.title, LONG_DIR)
    assert.equal(card.codeText, LONG_DIR)
    assert.equal(card.overflow, true)
    assert.equal(card.textOverflow, 'ellipsis')
    assert.equal(card.whiteSpace, 'nowrap')
    assert.match(card.text, /完整灾难备份 \/ 校验恢复（单 ZIP）/)
    assert.match(card.text, /Obsidian 笔记库导入 \/ 导出（保目录 ZIP）/)
    await page.locator('[data-copy-data-dir]').click()
    await page.locator('.toast').filter({ hasText: /已复制本地数据目录/ }).waitFor()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), LONG_DIR)
    await page.locator('[data-open-data-dir]').click()
    await page.waitForFunction(() => window.__openCount === 1)
    assert.equal(await page.locator('[data-open-data-dir]').count(), 1)

    await page.locator('.sc-sidebar [data-settings-nav="general"]').click()
    await page.locator('[data-settings-section="general"]').waitFor()
    assert.equal(await page.locator('[data-open-data-dir]').count(), 0)
    assert.equal(await page.locator('[data-open-local-data]').count(), 1)
    const generalAddress = await page.locator('[data-settings-card="desktop-service"] .sc-address-list').innerText()
    assert.doesNotMatch(generalAddress, /本地数据目录/)
    assert.equal(await page.locator('[data-settings-card="desktop-service"]').getByRole('button', { name: /打开数据目录/ }).count(), 0)
    await page.locator('[data-open-local-data]').click()
    await page.locator('[data-settings-section="library-settings"] [data-data-dir]').waitFor()
    await page.locator('.sc-sidebar [data-settings-nav="privacy"]').click()
    await page.locator('[data-settings-section="privacy"]').waitFor()
    assert.equal(await page.locator('[data-open-data-dir]').count(), 0)
    assert.equal(await page.locator('[data-open-local-data]').count(), 1)
    const privacyText = await page.locator('[data-settings-section="privacy"]').innerText()
    assert.match(privacyText, /本地数据/)
    assert.match(privacyText, /系统钥匙串/)
    await page.locator('[data-open-local-data]').click()
    await page.locator('[data-settings-section="library-settings"] [data-data-dir]').waitFor()

    await goHash(page, '/today', '.study-page [data-today-hero]')
    await page.locator('.topbar').waitFor()
    const topbar = await page.evaluate(() => ({
      pad: getComputedStyle(document.querySelector('.topbar')).paddingLeft,
      height: Math.round(document.querySelector('.topbar').getBoundingClientRect().height),
      mini: document.querySelectorAll('[data-mini-timer-trigger]').length,
    }))
    assert.equal(topbar.pad, '88px')
    assert.equal(topbar.height, 44)
    assert.equal(topbar.mini, 1)
    await page.evaluate(() => { window.__miniSnapshots.length = 0 })
    await page.locator('[data-mini-timer-trigger]').click()
    await page.waitForFunction(() => window.__miniOpen === 1)
    await page.waitForFunction(() => window.__miniSnapshots.length > 0)
    const snapshot = await page.evaluate(() => ({
      snap: window.__miniSnapshots.at(-1),
      keys: Object.keys(window.__miniSnapshots.at(-1)).sort(),
      control: typeof window.__miniControl,
    }))
    assert.deepEqual(snapshot.keys, ['endAt', 'label', 'phase', 'remainingSec', 'running', 'theme'])
    assert.equal(snapshot.snap.theme, 'light')
    assert.equal(snapshot.snap.phase, 'ready')
    assert.ok(snapshot.snap.remainingSec > 0, 'cold-open trigger must push a non-empty initial snapshot immediately')
    assert.ok(Array.isArray(Array.from(snapshot.snap.label)) && Array.from(snapshot.snap.label).length >= 1 && Array.from(snapshot.snap.label).length <= 40)
    assert.ok(Number.isInteger(snapshot.snap.remainingSec) && snapshot.snap.remainingSec >= 0 && snapshot.snap.remainingSec <= 86400)
    assert.equal(snapshot.control, 'function')

    const waitPhase = async (expected) => {
      await page.waitForFunction((value) => window.__miniSnapshots.at(-1)?.phase === value, expected, { timeout: 12000 })
      return page.evaluate(() => window.__miniSnapshots.at(-1))
    }
    await page.evaluate(() => window.__miniControl('toggle'))
    let phase = await waitPhase('focus')
    assert.equal(phase.running, true); assert.ok(typeof phase.endAt === 'number' && phase.endAt > Date.now())
    await page.evaluate(() => window.__miniControl('toggle'))
    phase = await waitPhase('paused')
    assert.equal(phase.running, false); assert.equal(phase.endAt, null)
    await page.evaluate(() => window.__miniControl('toggle'))
    phase = await waitPhase('focus')
    assert.equal(phase.running, true)
    await page.evaluate(() => window.__miniControl('reset'))
    await waitPhase('ready')
    await page.getByRole('button', { name: '开始休息', exact: true }).click()
    phase = await waitPhase('break')
    assert.equal(phase.running, true); assert.ok(typeof phase.endAt === 'number' && phase.endAt > Date.now())
    await page.evaluate(() => window.__miniControl('toggle'))
    phase = await waitPhase('breakPaused')
    assert.equal(phase.running, false); assert.equal(phase.endAt, null)
    await page.evaluate(() => window.__miniControl('toggle'))
    phase = await waitPhase('break')
    assert.equal(phase.running, true)
    await page.evaluate(() => window.__miniControl('reset'))
    await waitPhase('ready')

    // Wide page manual collapse persists in lumina.nav.collapsed.v1.
    await page.goto(base + '/#/graph', { waitUntil: 'networkidle' })
    await page.locator('.graph-page').waitFor()
    await wait(200)
    assert.equal(await page.locator('.rail').evaluate((el) => Math.round(el.getBoundingClientRect().width)), 200)
    await page.locator('[data-rail-toggle]').click()
    await page.waitForFunction(() => Math.round(document.querySelector('.rail').getBoundingClientRect().width) === 60)
    assert.equal(await page.evaluate(() => localStorage.getItem('lumina.nav.collapsed.v1')), '1')
    await page.reload({ waitUntil: 'networkidle' })
    await page.locator('.graph-page').waitFor()
    await wait(200)
    assert.equal(await page.locator('.rail').evaluate((el) => Math.round(el.getBoundingClientRect().width)), 60)
    await page.locator('[data-rail-toggle]').click()
    await page.waitForFunction(() => Math.round(document.querySelector('.rail').getBoundingClientRect().width) === 200)
    assert.equal(await page.evaluate(() => localStorage.getItem('lumina.nav.collapsed.v1')), '0')

    assert.deepEqual(run.errors, [], 'desktop pageerror: ' + run.errors.join(' | '))
    assert.deepEqual(run.consoleErrors, [], 'desktop console error: ' + run.consoleErrors.join(' | '))
    await run.context.close()
    console.log('PASS desktop darwin safe area, compact local card copy/open/ellipsis/dedupe, mini-timer bridge, rail persistence')
  }

  // ---------- 3b. Cold #/learn mini timer toggle lazily loads today frame and starts focus ----------
  {
    const run = await openPage(browser, base, token, { width: 1440, height: 900, bridge: true })
    const { page } = run
    const studyRequests = []
    page.on('request', (req) => {
      const url = new URL(req.url())
      if (url.pathname === '/v3/study/today' || url.pathname === '/v3/study/focus') studyRequests.push(req.method() + ' ' + url.pathname)
    })
    await page.goto(base + '/#/learn?doc=' + note.id, { waitUntil: 'networkidle' })
    await page.locator('.topbar').waitFor()
    await page.locator('[data-mini-timer-trigger]').waitFor()
    await wait(200)
    assert.deepEqual(studyRequests, [], 'cold #/learn must not preload today/focus before mini toggle')
    await page.evaluate(() => { window.__miniSnapshots.length = 0 })
    await page.locator('[data-mini-timer-trigger]').click()
    await page.waitForFunction(() => window.__miniOpen === 1)
    await page.waitForFunction(() => window.__miniSnapshots.length > 0)
    assert.equal(await page.evaluate(() => window.__miniSnapshots.at(-1).phase), 'ready')
    await page.evaluate(() => window.__miniControl('toggle'))
    await page.waitForFunction(() => window.__miniSnapshots.at(-1)?.phase === 'focus', null, { timeout: 12000 })
    assert.ok(studyRequests.includes('POST /v3/study/today'), 'cold toggle must fetch /v3/study/today: ' + JSON.stringify(studyRequests))
    assert.ok(studyRequests.includes('POST /v3/study/focus'), 'cold toggle must POST /v3/study/focus: ' + JSON.stringify(studyRequests))
    assert.ok(studyRequests.indexOf('POST /v3/study/today') < studyRequests.indexOf('POST /v3/study/focus'))
    const snap = await page.evaluate(() => window.__miniSnapshots.at(-1))
    assert.equal(snap.running, true)
    assert.ok(typeof snap.endAt === 'number' && snap.endAt > Date.now())
    await page.evaluate(() => window.__miniControl('reset'))
    await page.waitForFunction(() => window.__miniSnapshots.at(-1)?.phase === 'ready')
    assert.deepEqual(run.errors, [], 'cold mini pageerror: ' + run.errors.join(' | '))
    assert.deepEqual(run.consoleErrors, [], 'cold mini console error: ' + run.consoleErrors.join(' | '))
    await run.context.close()
    console.log('PASS cold #/learn mini toggle loads today frame, POSTs focus and pushes focus snapshot')
  }

  // ---------- 4. Web mode local data card + screenshots ----------
  {
    const run = await openPage(browser, base, token, { width: 1280, height: 900 })
    const { page } = run
    await page.goto(base + '/#/settings?section=library-settings', { waitUntil: 'networkidle' })
    await page.locator('[data-settings-card="local-data-card"]').waitFor()
    assert.equal((await page.locator('[data-data-mode-badge]').innerText()).trim(), '浏览器模式 · 自建服务')
    assert.equal(await page.locator('[data-data-dir]').count(), 0)
    assert.equal(await page.locator('[data-open-data-dir]').count(), 0)
    assert.equal(await page.locator('[data-copy-data-dir]').count(), 0)
    assert.deepEqual(run.errors, [])
    assert.deepEqual(run.consoleErrors, [])
    await run.context.close()
  }
  console.log('PASS web mode compact local card badge + no desktop path controls')
  console.log('V141_UI_E2E_OK')
}, undefined, { localOnly: true })
