// Production bundle + real Chrome E2E for the unified Attention 01-Peak brand loader.
// Covers first-frame HTML splash, auth boot splash, Suspense route/panel/inline loaders,
// light/dark themes, cold #/learn budget and the two required splash screenshots.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = process.env.BRAND_OUT_DIR || join(root, '.orch/runs/run-attention-v101/screenshots')
const viewport = { width: 1440, height: 960 }
const BARS = [
  'M0 136L28.7 112.6V203.6L0 227Z',
  'M43 79.65L71.7 56.2V191.5L43 215.2Z',
  'M86 23.6L114.8 0V93.8L86 117.25Z',
  'M129 56.25L157.7 79.6V258.6L129 235.2Z',
  'M172 112.6L200.7 136V227L172 203.6Z',
]
const BEAMS = ['M43 213V258.6L71.7 235.3V187Z', 'M86 114V183.1L114.8 159.65V91Z']
const STOPS = ['#F8BCB8', '#CABAF9', '#B8EAF7', '#D2F6DF', '#FCEDB4', '#F9CBC7']
// Original b09f3eb baseline entry assets: index JS 121,920 B gzip, index CSS 14,235 B gzip.
const BASELINE = { js: 121920, css: 14235 }
const INK_LIGHT = 'rgb(20, 20, 19)'
const INK_DARK = 'rgb(250, 249, 245)'
const BG_LIGHT = 'rgb(250, 249, 245)'
const BG_DARK = 'rgb(26, 25, 23)'

function watch(page) {
  const pageErrors = []
  const consoleErrors = []
  const requests = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  page.on('request', (request) => requests.push(new URL(request.url()).pathname))
  return { pageErrors, consoleErrors, requests }
}

async function makeContext(browser, { token, theme, colorScheme = 'light', reducedMotion } = {}) {
  const context = await browser.newContext({
    viewport, deviceScaleFactor: 2, locale: 'zh-CN', colorScheme,
    ...(reducedMotion ? { reducedMotion } : {}),
  })
  if (token || theme) {
    await context.addInitScript(({ token, theme }) => {
      if (token) localStorage.setItem('lumina_bearer_token', token)
      if (theme) localStorage.setItem('lumina.theme', theme)
    }, { token, theme })
  }
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  return { context, page, ...watch(page) }
}

async function gateRequests(page, predicate) {
  let open
  const wait = new Promise((resolve) => { open = resolve })
  const seen = []
  await page.route(predicate, async (route) => {
    const url = new URL(route.request().url())
    seen.push(url.pathname + url.search)
    await wait
    await route.continue()
  })
  return { release: () => open(), seen }
}

async function holdRequests(page, predicate, respond) {
  let open
  const wait = new Promise((resolve) => { open = resolve })
  const seen = []
  await page.route(predicate, async (route) => {
    const url = new URL(route.request().url())
    seen.push(url.pathname + url.search)
    await wait
    await respond(route)
  })
  return { release: () => open(), seen }
}

async function assertPeak(paths, label) {
  for (const d of [...BARS, ...BEAMS]) assert.ok(paths.includes(d), label + ' missing path ' + d)
}

async function assertSplash(page, { theme, label, motion = true } = {}) {
  const splash = page.locator('[data-brand-loader="splash"]')
  await splash.waitFor()
  const text = await splash.innerText()
  assert.match(text, /attention/i)
  assert.match(text, /attention is all we need/)
  if (label) assert.ok(text.includes(label), `splash must show label ${label}`)
  assert.equal(await splash.locator('.brand-loader__orbit').count(), 1, 'splash must mount the orbit sphere')
  assert.ok((await splash.locator('.brand-loader__ring').count()) >= 1)
  const paths = await splash.locator('.brand-loader__peak path').evaluateAll((els) => els.map((el) => el.getAttribute('d')))
  await assertPeak(paths, 'splash')
  const gradients = await splash.locator('linearGradient').evaluateAll((els) => els.map((el) => el.id))
  assert.equal(gradients.length, 2, 'splash must define leftPrism + highPrism gradients')
  assert.equal(new Set(gradients).size, 2, 'useId must isolate splash gradient ids')
  const stops = await splash.locator('linearGradient').first().locator('stop').evaluateAll((els) => els.map((el) => el.getAttribute('stop-color')))
  assert.deepEqual(stops, STOPS, 'rainbow refraction stops must match Shell LogoMark')
  const info = await splash.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const mark = el.querySelector('.brand-loader__mark')?.getBoundingClientRect()
    const orbit = el.querySelector('.brand-loader__orbit')
    const bars = [...el.querySelectorAll('.brand-loader__bar')]
    const style = getComputedStyle(el)
    return {
      width: box.width, height: box.height, markWidth: mark?.width ?? 0,
      color: style.color, background: style.backgroundColor,
      orbitAnimation: orbit ? getComputedStyle(orbit).animationName : null,
      barAnimations: bars.map((bar) => getComputedStyle(bar).animationName),
      bars: bars.length,
    }
  })
  assert.ok(info.width >= viewport.width && info.height >= viewport.height, 'splash must fill the viewport')
  assert.equal(Math.round(info.markWidth), 84, 'splash mark must be ~84px')
  assert.equal(info.bars, 5)
  assert.equal(info.color, theme === 'dark' ? INK_DARK : INK_LIGHT)
  assert.equal(info.background, theme === 'dark' ? BG_DARK : BG_LIGHT)
  if (motion) {
    assert.equal(info.orbitAnimation, 'brand-orbit-spin')
    assert.ok(info.barAnimations.every((name) => name === 'brand-bar-pulse'), 'all five bars must breathe')
  } else {
    assert.equal(info.orbitAnimation, 'none', 'reduced motion must stop the orbit sphere')
    assert.ok(info.barAnimations.every((name) => name === 'none'), 'reduced motion must stop the prism pulse')
  }
  return splash
}

async function assertPanel(locator, theme, label) {
  await locator.waitFor()
  const text = await locator.innerText()
  if (label) assert.ok(text.includes(label), `panel must show ${label}, got ${text}`)
  const info = await locator.evaluate((el) => {
    const mark = el.querySelector('.brand-loader__mark')?.getBoundingClientRect()
    return {
      color: getComputedStyle(el).color,
      markWidth: mark?.width ?? 0,
      bars: el.querySelectorAll('.brand-loader__bar').length,
      paths: [...el.querySelectorAll('.brand-loader__peak path')].map((p) => p.getAttribute('d')),
      gradients: [...el.querySelectorAll('linearGradient')].map((g) => g.id),
      hasOrbit: Boolean(el.querySelector('.brand-loader__orbit')),
      text: el.textContent,
    }
  })
  assert.ok(info.hasOrbit, 'panel mark must include the orbit sphere')
  assert.equal(info.bars, 5)
  await assertPeak(info.paths, 'panel')
  assert.equal(info.gradients.length, 2)
  assert.equal(Math.round(info.markWidth), 48, 'panel mark must be ~48px')
  assert.equal(info.color, theme === 'dark' ? INK_DARK : INK_LIGHT)
  return info
}

async function assertInline(locator) {
  await locator.waitFor()
  const info = await locator.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const svg = el.querySelector('svg')
    return {
      width: box.width, height: box.height,
      viewBox: svg?.getAttribute('viewBox') ?? '',
      paths: [...el.querySelectorAll('path')].map((p) => p.getAttribute('d')),
      bars: el.querySelectorAll('.brand-loader__bar').length,
      hasOrbit: Boolean(el.querySelector('.brand-loader__orbit')),
    }
  })
  assert.equal(Math.round(info.width), 18)
  assert.equal(Math.round(info.height), 18)
  assert.equal(info.viewBox, '0 0 201 259')
  assert.equal(info.bars, 5)
  assert.equal(info.hasOrbit, false)
  await assertPeak(info.paths, 'inline')
  return info
}

await mkdir(shots, { recursive: true })

await withServer(async (host) => {
  const { browser, base, token, api } = host
  const folder = await api('/v3/documents', { kind: 'folder', title: '品牌加载文件夹' }, 'POST', 'unified')
  await api('/v3/documents', {
    kind: 'note', parent_id: folder.id, title: '品牌加载笔记',
    markdown: '# 品牌加载笔记\n\n用于验证统一品牌加载态与知识图谱。',
  }, 'POST', 'unified')
  await api('/v3/sources', {
    kind: 'article', title: '品牌加载资料',
    text: '# 品牌加载资料\n\n一段用于验证今日计划、复习日历与热力图的正文。',
  }, 'POST', 'unified')

  // ---------- 1. web/index.html first frame + inline 3-line theme script ----------
  const builtHtml = readFileSync(join(root, 'web/dist/index.html'), 'utf8')
  assert.match(builtHtml, /data-brand-loader="splash"/, 'built index.html must inline the splash loader')
  assert.match(builtHtml, /data-brand="01-Peak"/)
  assert.match(builtHtml, /<svg/)
  assert.match(builtHtml, /attention is all we need/)
  assert.match(builtHtml, /lumina\.theme/)
  assert.match(builtHtml, /prefers-color-scheme/)
  assert.equal((builtHtml.match(/class="b"/g) ?? []).length, 5, 'inline first frame must contain five prism bars')
  for (const { theme, colorScheme, saved } of [
    { theme: 'dark', colorScheme: 'dark', saved: null },
    { theme: 'light', colorScheme: 'dark', saved: 'light' },
  ]) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme })
    const page = await context.newPage()
    page.setDefaultTimeout(12000)
    const log = watch(page)
    if (saved) await page.addInitScript((value) => localStorage.setItem('lumina.theme', value), saved)
    // Empty JS module keeps the inline first frame on screen; inline theme script still runs.
    await page.route('**/assets/*.js', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }))
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' })
    const boot = page.locator('#boot-splash')
    await boot.waitFor()
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme,
      'inline script must honor localStorage lumina.theme / prefers-color-scheme')
    const info = await boot.evaluate((el) => {
      const box = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      return {
        width: box.width, height: box.height, background: style.backgroundColor, color: style.color,
        bars: el.querySelectorAll('.b').length, orbit: el.querySelectorAll('.o').length,
        svgs: el.querySelectorAll('svg').length, text: el.textContent,
        paths: [...el.querySelectorAll('path')].map((p) => p.getAttribute('d')),
      }
    })
    assert.ok(info.width >= viewport.width && info.height >= viewport.height)
    assert.equal(info.background, theme === 'dark' ? BG_DARK : BG_LIGHT)
    assert.equal(info.color, theme === 'dark' ? INK_DARK : INK_LIGHT)
    assert.equal(info.bars, 5)
    assert.equal(info.orbit, 1)
    assert.equal(info.svgs, 2)
    await assertPeak(info.paths, 'first-frame')
    assert.match(info.text, /attention is all we need/)
    assert.deepEqual(log.pageErrors, [])
    assert.deepEqual(log.consoleErrors, [])
    await context.close()
  }
  console.log('PASS web/index.html first frame paints the 01-Peak splash with zero flash in light/dark')

  // ---------- 2. React auth boot splash (light + dark screenshots) & reduced motion ----------
  for (const theme of ['light', 'dark']) {
    const app = await makeContext(browser, { token, theme })
    const gate = await gateRequests(app.page, (url) => url.pathname === '/me')
    await app.page.goto(base + '/#/learn')
    const splash = await assertSplash(app.page, { theme, label: '正在进入学习现场…' })
    await app.page.evaluate(() => document.fonts.ready)
    await app.page.waitForTimeout(120)
    await app.page.screenshot({
      path: join(shots, `brand-loader-splash-${theme}.png`),
      animations: 'disabled',
    })
    assert.equal(await splash.isVisible(), true)
    gate.release()
    await app.page.locator('.library-v8').waitFor()
    await app.page.locator('[data-brand-loader="splash"]').waitFor({ state: 'detached' })
    assert.deepEqual(app.pageErrors, [], 'splash pageerror: ' + app.pageErrors.join(' | '))
    assert.deepEqual(app.consoleErrors, [], 'splash console error: ' + app.consoleErrors.join(' | '))
    await app.context.close()
    console.log(`PASS authStatus=loading renders BrandLoader splash (${theme}) + brand-loader-splash-${theme}.png`)
  }
  {
    const app = await makeContext(browser, { token, theme: 'light', reducedMotion: 'reduce' })
    const gate = await gateRequests(app.page, (url) => url.pathname === '/me')
    await app.page.goto(base + '/#/learn')
    await assertSplash(app.page, { theme: 'light', label: '正在进入学习现场…', motion: false })
    gate.release()
    await app.page.locator('.library-v8').waitFor()
    assert.deepEqual(app.pageErrors, [])
    assert.deepEqual(app.consoleErrors, [])
    await app.context.close()
    console.log('PASS prefers-reduced-motion holds the brand mark static yet clearly visible')
  }

  // ---------- 3. AuthScreen Suspense fallback uses the splash brand loader ----------
  {
    const app = await makeContext(browser, { theme: 'light' })
    await app.page.addInitScript((url) => localStorage.setItem('lumina.auth.baseUrl', url), base)
    await app.page.route((url) => url.pathname === '/auth/config', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ dev_otp: true, test_accounts: [] }),
    }))
    const gate = await gateRequests(app.page, (url) => /\/assets\/AuthScreen-[^/]+\.js$/.test(url.pathname))
    await app.page.goto(base + '/#/learn')
    await assertSplash(app.page, { theme: 'light' })
    gate.release()
    await app.page.locator('.auth-gate').waitFor()
    assert.deepEqual(app.pageErrors, [])
    assert.deepEqual(app.consoleErrors, [])
    await app.context.close()
    console.log('PASS AuthScreen Suspense fallback renders the splash brand loader')
  }

  // ---------- 4. Route-switch Suspense fallback in light + dark for today/graph/review ----------
  for (const theme of ['light', 'dark']) {
    const app = await makeContext(browser, { token, theme })
    await app.page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
    await app.page.locator('.library-v8').waitFor()
    for (const { name, chunk, ready } of [
      { name: '知识图谱', chunk: /\/assets\/GraphView-[^/]+\.js$/, ready: '.graph-page' },
      { name: '间隔复习', chunk: /\/assets\/ReviewView-[^/]+\.js$/, ready: '.review-page' },
      { name: '今日 · 学习计划', chunk: /\/assets\/TodayView-[^/]+\.js$/, ready: '.study-page' },
    ]) {
      const gate = await gateRequests(app.page, (url) => chunk.test(url.pathname))
      await app.page.locator('.rail').getByRole('button', { name, exact: true }).click()
      const panel = app.page.locator('.stage [data-brand-loader="panel"]').filter({ hasText: '正在切换视图…' })
      await panel.waitFor()
      await assertPanel(panel, theme, '正在切换视图…')
      assert.ok(gate.seen.length >= 1, `route switch ${name} must have held a lazy chunk`)
      gate.release()
      await app.page.locator(ready).first().waitFor()
      await panel.waitFor({ state: 'detached' })
    }
    assert.deepEqual(app.pageErrors, [], 'route fallback pageerror: ' + app.pageErrors.join(' | '))
    assert.deepEqual(app.consoleErrors, [], 'route fallback console error: ' + app.consoleErrors.join(' | '))
    await app.context.close()
    console.log(`PASS route-switch panel loaders for #/graph #/review #/today (${theme})`)
  }

  // ---------- 5. Page/panel/inline loading states inside review, graph, today, index ----------
  {
    const app = await makeContext(browser, { token, theme: 'light' })
    await app.page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
    await app.page.locator('.library-v8').waitFor()

    const reviewGate = await gateRequests(app.page, (url) =>
      ['/reviews/due', '/reviews/calendar', '/reviews/summary'].includes(url.pathname))
    await app.page.locator('.rail').getByRole('button', { name: '间隔复习', exact: true }).click()
    await app.page.locator('.review-page').waitFor()
    const queue = app.page.locator('[data-brand-loader="panel"]').filter({ hasText: '正在加载复习队列…' })
    const calendar = app.page.locator('[data-brand-loader="panel"]').filter({ hasText: '正在加载复习日历…' })
    await queue.waitFor()
    await calendar.waitFor()
    await assertPanel(queue, 'light', '正在加载复习队列…')
    await assertPanel(calendar, 'light', '正在加载复习日历…')
    const inline = app.page.locator('.week-line [data-brand-loader="inline"]')
    await assertInline(inline)
    const ids = await app.page.locator('[data-brand-loader] linearGradient').evaluateAll((els) => els.map((el) => el.id))
    assert.ok(ids.length >= 6, 'two panels + one inline loader must expose six gradient ids')
    assert.equal(new Set(ids).size, ids.length, 'useId must isolate gradient ids across simultaneous loaders')
    reviewGate.release()
    await app.page.locator('.review-calendar').waitFor()
    await queue.waitFor({ state: 'detached' })
    await calendar.waitFor({ state: 'detached' })
    await inline.waitFor({ state: 'detached' })
    console.log('PASS #/review queue + calendar panel loaders, inline loader and isolated gradient ids')

    const graphGate = await gateRequests(app.page, (url) => url.pathname === '/v3/graph')
    await app.page.locator('.rail').getByRole('button', { name: '知识图谱', exact: true }).click()
    const graphPanel = app.page.locator('[data-brand-loader="panel"]').filter({ hasText: '正在整理关系…' })
    await graphPanel.waitFor()
    await assertPanel(graphPanel, 'light', '正在整理关系…')
    graphGate.release()
    await app.page.locator('.graph-page .kg-workspace, .graph-page .kg-center').first().waitFor()
    await graphPanel.waitFor({ state: 'detached' })
    console.log('PASS #/graph 2D relationship panel loader')

    const todayGate = await gateRequests(app.page, (url) => url.pathname === '/v3/study/today')
    const activityGate = await gateRequests(app.page, (url) => url.pathname === '/v3/study/activity')
    await app.page.locator('.rail').getByRole('button', { name: '今日 · 学习计划', exact: true }).click()
    const todayPanel = app.page.locator('[data-brand-loader="panel"]').filter({ hasText: '正在读取今日计划…' })
    await todayPanel.waitFor()
    await assertPanel(todayPanel, 'light', '正在读取今日计划…')
    todayGate.release()
    const heatPanel = app.page.locator('[data-brand-loader="panel"]').filter({ hasText: '正在读取年度学习热力图…' })
    await heatPanel.waitFor()
    await assertPanel(heatPanel, 'light', '正在读取年度学习热力图…')
    activityGate.release()
    await app.page.locator('.hm-calendar').waitFor()
    await heatPanel.waitFor({ state: 'detached' })
    console.log('PASS #/today plan + activity heatmap panel loaders')

    const vibeGate = await gateRequests(app.page, (url) => ['/v3/vibe/topics', '/v3/vibe/suggestions'].includes(url.pathname))
    await app.page.locator('.rail').getByRole('button', { name: '全库 AI · 全库检索 (⌘ K)', exact: true }).click()
    const vibePanel = app.page.locator('[data-brand-loader="panel"]').filter({ hasText: '正在读取学习记录…' })
    await vibePanel.waitFor()
    await assertPanel(vibePanel, 'light', '正在读取学习记录…')
    vibeGate.release()
    await app.page.locator('.index-page').waitFor()
    await vibePanel.waitFor({ state: 'detached' })
    console.log('PASS #/index VibeHomePanels learning history panel loader')

    // Folder expansion exercises the TreeRow inline loader in the library sidebar.
    const treeGate = await gateRequests(app.page, (url) =>
      url.pathname === '/v3/documents' && url.searchParams.get('parent_id') === folder.id)
    await app.page.locator('.rail').getByRole('button', { name: '工作台 · 阅读与笔记', exact: true }).click()
    const folderButton = app.page.locator('.library-v8').getByRole('button', { name: '品牌加载文件夹', exact: true }).first()
    await folderButton.waitFor()
    await folderButton.click()
    const treeInline = app.page.locator('.tree-hint [data-brand-loader="inline"]')
    await treeInline.waitFor()
    await assertInline(treeInline)
    const treeHint = app.page.locator('.tree-hint').filter({ hasText: '正在载入' })
    await treeHint.waitFor()
    assert.match(await treeHint.innerText(), /正在载入/)
    treeGate.release()
    await app.page.locator('.library-v8').getByText('品牌加载笔记').first().waitFor()
    await treeInline.waitFor({ state: 'detached' })
    console.log('PASS TreeRow folder expansion inline brand loader')

    assert.deepEqual(app.pageErrors, [], 'panel loader pageerror: ' + app.pageErrors.join(' | '))
    assert.deepEqual(app.consoleErrors, [], 'panel loader console error: ' + app.consoleErrors.join(' | '))
    await app.context.close()
  }

  // ---------- 5b. AuthGate send-code / verify wait states use inline BrandLoader ----------
  {
    const app = await makeContext(browser, { theme: 'light' })
    await app.page.addInitScript((url) => localStorage.setItem('lumina.auth.baseUrl', url), base)
    await app.page.route((url) => url.pathname === '/auth/config', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        auth_required: true, channels: ['email'], dev_otp: true,
        smtp_configured: false, sms_configured: false, test_accounts: [],
      }),
    }))
    const sendGate = await holdRequests(app.page, (url) => url.pathname === '/auth/send-code', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        ok: true, channel: 'email', cooldown_sec: 60, expires_sec: 300,
        delivery: 'local_test', dev_code: '654321',
      }),
    }))
    await app.page.goto(base + '/#/learn')
    await app.page.locator('.auth-gate').waitFor()
    await app.page.locator('#auth-identifier').fill('brand.loader@example.com')
    await app.page.locator('.auth-code-btn').click()
    const sendLoader = app.page.locator('.auth-code-btn [data-brand-loader="inline"]')
    await sendLoader.waitFor()
    await assertInline(sendLoader)
    assert.match(await app.page.locator('.auth-code-btn').innerText(), /发送中…/)
    assert.equal(await app.page.locator('.auth-code-btn .lucide-loader-circle, .auth-code-btn .auth-spin').count(), 0,
      'send-code wait must not render the legacy LoaderCircle spinner')
    assert.ok(sendGate.seen.length >= 1, 'send-code wait must have held /auth/send-code')
    sendGate.release()
    await app.page.locator('.auth-devcode-value').waitFor()
    assert.equal((await app.page.locator('.auth-devcode-value').innerText()).trim(), '654321')
    await sendLoader.waitFor({ state: 'detached' })

    const verifyGate = await holdRequests(app.page, (url) => url.pathname === '/auth/verify', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        token: '', expires_at: 0,
        user: {
          user_id: 'u_brand', email: 'brand.loader@example.com', phone: null,
          display_name: '品牌测试', role: 'user', is_test: true, plan: 'free', plan_until: null,
        },
      }),
    }))
    await app.page.locator('#auth-code').fill('654321')
    const reloaded = app.page.waitForEvent('load')
    await app.page.locator('.auth-submit').click()
    const verifyLoader = app.page.locator('.auth-submit [data-brand-loader="inline"]')
    await verifyLoader.waitFor()
    await assertInline(verifyLoader)
    assert.match(await app.page.locator('.auth-submit').innerText(), /正在验证…/)
    assert.equal(await app.page.locator('.auth-submit .lucide-loader-circle, .auth-submit .auth-spin').count(), 0,
      'verify wait must not render the legacy LoaderCircle spinner')
    assert.ok(verifyGate.seen.length >= 1, 'verify wait must have held /auth/verify')
    verifyGate.release()
    await reloaded
    await app.page.locator('.auth-gate').waitFor()
    await verifyLoader.waitFor({ state: 'detached' })
    assert.deepEqual(app.pageErrors, [], 'auth loader pageerror: ' + app.pageErrors.join(' | '))
    assert.deepEqual(app.consoleErrors, [], 'auth loader console error: ' + app.consoleErrors.join(' | '))
    await app.context.close()
    console.log('PASS AuthGate send-code + verify wait states render inline BrandLoader without LoaderCircle')
  }

  // ---------- 5c. IndexView first search + membership redeem wait states use BrandLoader ----------
  {
    const app = await makeContext(browser, { token, theme: 'light' })
    await app.page.goto(base + '/#/index', { waitUntil: 'networkidle' })
    await app.page.locator('.index-page').waitFor()
    const searchGate = await gateRequests(app.page, (url) => url.pathname === '/v3/search')
    await app.page.locator('.search-input').fill('品牌加载')
    const searchLoader = app.page.locator('.hits [data-brand-loader="panel"]').filter({ hasText: '正在检索笔记库…' })
    await searchLoader.waitFor()
    await assertPanel(searchLoader, 'light', '正在检索笔记库…')
    assert.ok(searchGate.seen.length >= 1, 'first search wait must have held /v3/search')
    assert.equal(await app.page.locator('.hits .skel, .hits .lucide-loader-circle').count(), 0,
      'first search wait must not render legacy Skeleton or LoaderCircle')
    searchGate.release()
    await app.page.locator('.hit-main').first().waitFor()
    await searchLoader.waitFor({ state: 'detached' })
    console.log('PASS IndexView first library search wait renders panel BrandLoader without Skeleton')

    await app.page.evaluate(() => window.dispatchEvent(new CustomEvent('attention:membership-required', {
      detail: { feature: 'AI 会员' },
    })))
    const modal = app.page.locator('[data-testid="membership-modal"]')
    await modal.waitFor()
    await app.page.locator('#membership-redeem-code').fill('ATTENTION-PRO-TEST')
    const redeemGate = await holdRequests(app.page, (url) => url.pathname === '/auth/redeem', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: '{}',
    }))
    const redeemButton = modal.locator('.membership-redeem-btn')
    await redeemButton.click()
    const redeemLoader = redeemButton.locator('[data-brand-loader="inline"]')
    await redeemLoader.waitFor()
    await assertInline(redeemLoader)
    assert.match(await redeemButton.innerText(), /激活中…/)
    assert.equal(await redeemButton.locator('.lucide-loader-circle, .membership-spin').count(), 0,
      'membership redeem wait must not render the legacy LoaderCircle spinner')
    assert.ok(redeemGate.seen.length >= 1, 'redeem wait must have held /auth/redeem')
    redeemGate.release()
    await modal.locator('.membership-error').waitFor()
    await redeemLoader.waitFor({ state: 'detached' })
    console.log('PASS MembershipModal redeem wait renders inline BrandLoader without LoaderCircle')
    assert.deepEqual(app.pageErrors, [], 'search/redeem pageerror: ' + app.pageErrors.join(' | '))
    assert.deepEqual(app.consoleErrors, [], 'search/redeem console error: ' + app.consoleErrors.join(' | '))
    await app.context.close()
  }

  // ---------- 6. Cold start #/learn budget & forbidden lazy chunks ----------
  {
    const app = await makeContext(browser, { token, theme: 'light' })
    await app.page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
    await app.page.locator('.library-v8').waitFor()
    assert.equal(await app.page.locator('.auth-gate').count(), 0, 'authenticated cold learn must not mount AuthGate')
    assert.ok(app.requests.includes('/me'), 'cold learn must authenticate through /me')
    const forbidden = app.requests.filter((path) =>
      /\.mp4$/i.test(path) ||
      /\/assets\/(?:AuthGate|AuthScreen|Vibe|Studio|KaTeX|katex|Pdf|Vrm|three|ogl|IndexView|PromptBar|Graph|Review|Today|Companion|DesktopPanel)[^/]*$/i.test(path))
    assert.deepEqual(forbidden, [], '#/learn cold start loaded forbidden assets: ' + JSON.stringify(forbidden))
    const resources = await app.page.evaluate(() => performance.getEntriesByType('resource')
      .map((entry) => new URL(entry.name))
      .filter((url) => url.origin === location.origin && /\.(js|css)$/.test(url.pathname))
      .map((url) => url.pathname))
    const manifest = resources.map((name) => {
      const raw = readFileSync(join(root, 'web/dist', name.replace(/^\//, '')))
      return { file: name.replace(/^\/assets\//, ''), raw: raw.length, gzip: gzipSync(raw, { level: 9 }).length }
    })
    const entryJs = manifest.find((item) => /^index-[^/]+\.js$/.test(item.file))
    const entryCss = manifest.find((item) => /^index-[^/]+\.css$/.test(item.file))
    assert.ok(entryJs && entryCss, 'cold learn must load the index JS + CSS entries')
    const delta = (entryJs.gzip - BASELINE.js) + (entryCss.gzip - BASELINE.css)
    assert.ok(delta >= 0 && delta < 2500, `cold start gzip delta must stay under 2.5 kB, got ${delta}`)
    console.log('BRAND_LOADER_COLD_MANIFEST ' + JSON.stringify({ manifest, delta }))
    assert.deepEqual(app.pageErrors, [], 'cold learn pageerror: ' + app.pageErrors.join(' | '))
    assert.deepEqual(app.consoleErrors, [], 'cold learn console error: ' + app.consoleErrors.join(' | '))
    await app.context.close()
    console.log('PASS cold start #/learn loads no .mp4 / AuthGate / ogl / Studio / KaTeX and stays within gzip budget')
  }

  console.log('PASS e2e_v3_brand_loader: 0 pageerror, 0 console error across all brands/loading states')
}, null, { localOnly: true })
