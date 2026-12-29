// Production bundle + real Chrome + isolated Mac mini auth relay + Lumina backend.
// Covers the fail-closed login gate, OTP register/login/logout, free-tier gating,
// the PixelCard membership modal and live pro redemption.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { root } from './e2e_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v101/screenshots')
const python = join(root, '.venv/bin/python')
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(LUMINA_|ATTENTION_|OPENAI_|DASHSCOPE_|BAILIAN_|LIVEKIT_|PG|VITE_)|proxy/i.test(key)))
}

async function startService(module, env, label) {
  let log = ''
  const child = spawn(python, ['-m', 'uvicorn', module, '--host', '127.0.0.1', '--port', '0', '--no-use-colors', '--no-access-log'],
    { cwd: root, env: { ...cleanEnv(), ...env, PYTHONDONTWRITEBYTECODE: '1', NO_COLOR: '1' }, stdio: ['ignore', 'ignore', 'pipe'] })
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} startup timed out\n${log}`)), 30000)
    child.stderr.on('data', (data) => {
      log = (log + data).slice(-6000)
      const url = log.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
      if (url) { clearTimeout(timer); resolve(url) }
    })
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`${label} exited\n${log}`)) })
    child.once('error', reject)
  })
  return {
    base, pid: child.pid,
    async stop() {
      if (child.exitCode != null || child.signalCode) return
      const exit = once(child, 'exit')
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      try { await exit } finally { clearTimeout(timer) }
    },
  }
}

async function main() {
  await mkdir(shots, { recursive: true })
  const dir = await mkdtemp(join(tmpdir(), 'lumina-auth-e2e-'))
  const secret = randomBytes(32).toString('hex')
  let auth, app, noSecret, browser
  try {
    auth = await startService('lumina.relay:app', {
      ATTENTION_AUTH_DB: join(dir, 'auth', 'auth.sqlite3'),
      ATTENTION_AUTH_DEV_OTP: '1',
      ATTENTION_AUTH_SECRET: secret,
      ATTENTION_AUTH_SEED_TEST_ACCOUNTS: 'true',
    }, 'auth relay')
    app = await startService('lumina.app:app', {
      LUMINA_DATABASE_URL: join(dir, 'lumina.sqlite3'),
      LUMINA_LIBRARY_DIR: join(dir, 'library'),
      LUMINA_STATIC_DIR: join(root, 'web/dist'),
      LUMINA_JWT_SECRET: secret,
    }, 'lumina backend')
    noSecret = await startService('lumina.app:app', {
      LUMINA_DATABASE_URL: join(dir, 'nosecret.sqlite3'),
      LUMINA_LIBRARY_DIR: join(dir, 'nosecret-library'),
      LUMINA_STATIC_DIR: join(root, 'web/dist'),
    }, 'no-secret backend')
    const authBase = auth.base, mainBase = app.base
    assert.equal((await fetch(mainBase + '/me')).status, 401, 'unauthenticated /me must be 401')
    const cfg = await (await fetch(authBase + '/auth/config')).json()
    assert.equal(cfg.dev_otp, true)
    assert.deepEqual(cfg.test_accounts.map((item) => [item.email, item.plan]), [
      ['admin@attention.app', 'pro'], ['learner1@attention.app', 'free'], ['learner2@attention.app', 'pro'],
    ])

    browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-swiftshader'] })
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 2, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(12000)
    const pageErrors = []
    const consoleErrors = []
    const networkLogs = []
    const failedResponses = []
    const aiPosts = []
    const mediaRequests = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    page.on('response', (res) => {
      if (res.status() >= 400) failedResponses.push({ status: res.status(), path: new URL(res.url()).pathname })
    })
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return
      const text = msg.text()
      if (/^Failed to load resource:/.test(text)) networkLogs.push(text)
      else consoleErrors.push(text)
    })
    page.on('request', (request) => {
      const requestPath = new URL(request.url()).pathname
      if (/\.(mp4|webm|m4a|mp3)$/i.test(requestPath)) mediaRequests.push(requestPath)
      if (request.method() !== 'POST') return
      const path = requestPath
      if (/^\/v3\/(search\/ask|vibe\/|ai\/|studio\/)|^\/v3\/documents\/[^/]+\/(gloss|recall-check|recall-enroll)|^\/v3\/study\/(challenge|checkin)/.test(path)) {
        aiPosts.push(path)
      }
    })
    await page.addInitScript(({ authBase, theme }) => {
      localStorage.setItem('lumina.theme', theme)
      localStorage.setItem('lumina.auth.baseUrl', authBase)
    }, { authBase, theme: 'light' })
    const tokenNow = () => page.evaluate(() => localStorage.getItem('lumina_bearer_token'))
    const modal = page.locator('[data-testid="membership-modal"]')
    const closeModal = async () => {
      if (await modal.isVisible().catch(() => false)) {
        await modal.getByRole('button', { name: '关闭会员弹窗' }).click()
        await modal.waitFor({ state: 'hidden' })
      }
    }
    const authStatus = page.locator('[data-auth-server-status]')
    const assertCleanLoginExtras = async () => {
      await authStatus.filter({ hasText: '已连接服务器' }).waitFor()
      assert.equal(await page.locator('.auth-collapse, .auth-account-card, #auth-server-url').count(), 0, 'login page must not render test accounts or server config')
      const gateCopy = await page.locator('.auth-gate').innerText()
      for (const removed of ['预留测试账号', '认证服务器地址', 'Mac mini 认证服务地址', 'admin@attention.app', '应用并检测']) assert.ok(!gateCopy.includes(removed), 'removed UI: ' + removed)
    }
    const brandVisual = page.locator('[data-auth-brand-visual]')
    const assertBrandHero = async (kind) => {
      assert.equal(await page.locator('.auth-brand-panel video, .auth-brand-panel audio').count(), 0,
        'brand panel must not mount video or audio elements')
      await brandVisual.locator('svg').waitFor()
      assert.equal(await brandVisual.getAttribute('data-theme'), kind, 'brand hero must follow the theme')
      assert.equal(await brandVisual.getAttribute('aria-label'), 'Attention 01-Peak 品牌动画')
      const info = await brandVisual.evaluate((el) => {
        const box = el.getBoundingClientRect()
        const svg = el.querySelector('svg')
        const svgBox = svg.getBoundingClientRect()
        return {
          visible: box.width > 100 && box.height > 60,
          svgVisible: svgBox.width > 100 && svgBox.height > 60,
          prisms: el.querySelectorAll('.abv-prisms .abv-slat').length,
          beams: el.querySelectorAll('.abv-beam polygon').length,
          orbits: el.querySelectorAll('.abv-orbits ellipse, .abv-orbits circle').length,
          rays: el.querySelectorAll('.abv-refraction path').length,
          surface: getComputedStyle(el).getPropertyValue('--abv-surface').trim(),
        }
      })
      assert.ok(info.visible && info.svgVisible, 'brand hero must render a visible SVG: ' + JSON.stringify(info))
      assert.equal(info.prisms, 5, '01-Peak hero must show five prism slats')
      assert.ok(info.beams >= 2 && info.orbits >= 3 && info.rays >= 5,
        'hero must include beam, orbital rings and refraction rays: ' + JSON.stringify(info))
      assert.notEqual(info.surface, '', 'brand hero must expose a theme-aware surface token')
      return info
    }
    const waitBrandAnimation = async () => {
      await page.waitForFunction(() => {
        const slat = document.querySelector('[data-auth-brand-visual] .abv-slat')
        if (!slat) return false
        const style = getComputedStyle(slat)
        return style.animationName !== 'none' && style.animationPlayState === 'running'
      })
    }

    // ---------- 1. Fail-closed full-screen Authentication 3 gate ----------
    await page.goto(mainBase + '/#/learn')
    await page.locator('.auth-gate').waitFor()
    for (const selector of ['.shell', '.rail', '.library-v8', '.cm-content', '.index-page']) {
      assert.equal(await page.locator(selector).count(), 0, `unauthenticated DOM must not mount ${selector}`)
    }
    const gateBox = await page.locator('.auth-gate').boundingBox()
    const leftBox = await page.locator('.auth-brand-panel').boundingBox()
    const rightBox = await page.locator('.auth-form-panel').boundingBox()
    assert.ok(gateBox && gateBox.width >= 1438 && gateBox.height >= 958, 'gate must cover the viewport')
    assert.ok(leftBox && rightBox && leftBox.x < rightBox.x && leftBox.width > 500 && rightBox.width > 500,
      'Authentication 3 split layout must show brand reel left and form right')
    assert.equal(await tokenNow(), null)
    const brandCopy = await page.locator('.auth-gate').innerText()
    assert.match(brandCopy, /AI 图解与 Studio/, 'login copy must show the AI 图解与 Studio feature')
    assert.ok(!brandCopy.includes('百炼'), 'login copy must not mention 百炼')
    assert.ok(!brandCopy.includes('周予安'), 'static testimonial card must be gone')
    assert.equal(await page.locator('.auth-quote-card, blockquote').count(), 0)
    await assertBrandHero('light')
    await waitBrandAnimation()
    await page.mouse.move(1200, 120)

    await page.evaluate(() => document.fonts.ready)
    await assertCleanLoginExtras()
    await wait(500)
    await page.mouse.move(1200, 120)
    await page.screenshot({ path: join(shots, 'auth3-login-light.png'), animations: 'disabled' })

    await page.locator('.auth-theme-toggle').click()
    await page.locator('html[data-theme="dark"]').waitFor()
    await assertBrandHero('dark')
    await waitBrandAnimation()
    await page.waitForFunction(() => document.querySelector('html[data-theme="dark"]'))
    await page.evaluate(() => document.fonts.ready)
    await wait(400)
    await page.screenshot({ path: join(shots, 'auth3-login-dark.png'), animations: 'disabled' })
    await page.locator('.auth-theme-toggle').click()
    await page.locator('html[data-theme="light"]').waitFor()
    await assertBrandHero('light')
    assert.deepEqual(mediaRequests, [], 'auth gate must not request audio or video files')

    // ---------- 2. Unregistered email login rejected (404) ----------
    const freshEmail = `new.learner.${Date.now()}@example.com`
    await page.getByRole('tab', { name: '登录' }).click()
    await page.locator('#auth-identifier').fill(freshEmail)
    await page.getByRole('button', { name: '获取验证码' }).click()
    await page.locator('.auth-banner.is-error').filter({ hasText: '尚未注册' }).waitFor()
    assert.match(await page.locator('.auth-banner.is-error').innerText(), /尚未注册/)
    console.log('PASS fail-closed gate, split auth gate and 404 login rejection')

    // ---------- 3. Register a brand-new email via dynamic OTP ----------
    await page.getByRole('tab', { name: '注册新账号' }).click()
    await page.locator('#auth-identifier').fill(freshEmail)
    await page.locator('#auth-display-name').fill('新同学')
    await page.getByRole('button', { name: '获取验证码' }).click()
    await page.locator('.auth-devcode-value').waitFor()
    const devCode = (await page.locator('.auth-devcode-value').innerText()).trim()
    assert.match(devCode, /^\d{6}$/)
    await page.getByRole('button', { name: '一键填入' }).click()
    assert.equal(await page.locator('#auth-code').inputValue(), devCode)
    await page.getByRole('button', { name: '注册并登录' }).click()
    await page.locator('.library-v8').waitFor()
    await page.locator('.auth-gate').waitFor({ state: 'detached' })
    const newToken = await tokenNow()
    assert.ok(newToken && newToken.split('.').length === 3, 'OTP verify must persist the auth JWT')
    const meRes = await fetch(mainBase + '/me', { headers: { Authorization: 'Bearer ' + newToken } })
    assert.equal(meRes.status, 200)
    const me = await meRes.json()
    assert.ok(me.user_id.startsWith('u_'), 'registered account must receive an isolated Lumina tenant')
    assert.equal(me.plan, 'free')
    const marker = await page.evaluate(() => JSON.parse(localStorage.getItem('lumina.auth.session') || 'null'))
    assert.equal(marker.user.display_name, '新同学')
    assert.equal(marker.user.plan, 'free')
    console.log('PASS registered a new email with a dynamic OTP, reloaded into an isolated free workspace')

    // ---------- 4. Logout revokes the Mac mini session and re-locks ----------
    await page.locator('.rail-user').click()
    await page.locator('.account-menu').waitFor()
    assert.match(await page.locator('.account-menu').innerText(), /免费版/)
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    await page.locator('.auth-gate').waitFor()
    assert.equal(await page.locator('.shell').count(), 0)
    assert.equal(await tokenNow(), null)
    assert.equal((await fetch(authBase + '/auth/me', { headers: { Authorization: 'Bearer ' + newToken } })).status, 401,
      'logout must revoke the Mac mini token')
    console.log('PASS logout clears local storage, revokes the JWT and re-locks to AuthGate')

    // ---------- 5. Reserved free test account: notes, editing and search stay free ----------
    await assertCleanLoginExtras()
    await page.locator('#auth-identifier').fill('learner1@attention.app')
    assert.equal(await page.locator('#auth-identifier').inputValue(), 'learner1@attention.app')
    await page.getByRole('button', { name: '获取验证码' }).click()
    await page.locator('.auth-devcode-value').waitFor()
    await page.getByRole('button', { name: '一键填入' }).click()
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('.library-v8').waitFor()
    await page.locator('.auth-gate').waitFor({ state: 'detached' })
    const freeToken = await tokenNow()
    const freeMarker = await page.evaluate(() => JSON.parse(localStorage.getItem('lumina.auth.session') || 'null'))
    assert.equal(freeMarker.user.user_id, 'test_learner_1')
    assert.equal(freeMarker.user.plan, 'free')
    assert.equal(await page.locator('.sidebar-usage__upgrade').count(), 1)

    const freePostsBefore = aiPosts.length
    await page.locator('.note-empty').getByRole('button', { name: '新建笔记' }).click()
    await page.locator('.cm-content').waitFor()
    await page.locator('.note-title-input').fill('免费学习笔记')
    await page.locator('.cm-content').click()
    await page.keyboard.insertText('光在真空中的速度约为三十万公里每秒，这是免费笔记的自由编辑。')
    await page.waitForFunction(() => document.querySelector('.save-state')?.textContent?.includes('已保存'))
    await page.locator('.cm-content').click()
    await page.keyboard.press('End')
    await page.keyboard.insertText(' 补充：波动性与粒子性统一于光的本性。')
    await page.waitForFunction(() => document.querySelector('.save-state')?.textContent?.includes('已保存'))
    await page.waitForFunction(() => [...document.querySelectorAll('.v8-notes .tree-title')].some((n) => n.textContent === '免费学习笔记'))
    const docsRes = await fetch(mainBase + '/v3/documents?limit=100', { headers: { Authorization: 'Bearer ' + freeToken } })
    assert.equal(docsRes.status, 200)
    const docsBody = await docsRes.json()
    const items = Array.isArray(docsBody) ? docsBody : docsBody.items
    const note = items.find((item) => item.title === '免费学习笔记')
    assert.ok(note, 'free user note must be saved to the isolated SQLite library')
    const noteDoc = await (await fetch(mainBase + '/v3/documents/' + note.id, { headers: { Authorization: 'Bearer ' + freeToken } })).json()
    assert.match(noteDoc.markdown, /三十万公里每秒/)
    assert.match(noteDoc.markdown, /波动性与粒子性/)
    assert.equal(await modal.isVisible().catch(() => false), false)
    assert.equal(aiPosts.length, freePostsBefore, 'creating/editing a note must never call AI')

    await page.goto(mainBase + '/#/index', { waitUntil: 'networkidle' })
    await page.locator('.search-input').fill('三十万公里')
    await page.locator('.hit').filter({ hasText: '免费学习笔记' }).first().waitFor()
    assert.equal(await modal.isVisible().catch(() => false), false)
    assert.equal(await page.locator('.vibe-home, .vibe-suggestions').count(), 0, 'free index skips AI home suggestions')
    await page.locator('.hit-main').filter({ hasText: '免费学习笔记' }).first().click()
    await page.waitForURL(/#\/learn\?.*doc=/)
    await page.locator('.note-title-input').waitFor()
    assert.equal(await page.locator('.note-title-input').inputValue(), '免费学习笔记')
    console.log('PASS free account created, edited and persisted a note; keyword search and hit jump stayed free')

    // ---------- 6. Free tier gates AI entry points with the PixelCard membership modal ----------
    for (const [label, selector, feature] of [
      ['AI 助手', '.note-ai-trigger', 'AI 助手'],
      ['Studio', '.note-studio-trigger', 'Studio 创作台'],
      ['提炼知识点', '.concept-trigger', '提炼知识点'],
    ]) {
      const before = aiPosts.length
      await page.locator(selector).click()
      await modal.waitFor()
      assert.match(await modal.innerText(), new RegExp(feature))
      assert.equal(await page.locator('.ask-panel').count(), 0, label + ' must not open its AI panel')
      assert.equal(await page.locator('.studio-dock').count(), 0, label + ' must not mount Studio')
      assert.equal(aiPosts.length, before, label + ' must not send an AI request')
      await closeModal()
    }
    assert.equal(await page.locator('.rail-user').innerText(), '林')

    await page.goto(mainBase + '/#/index', { waitUntil: 'networkidle' })
    await page.locator('.search-input').fill('三十万公里')
    await page.locator('.index-ai').waitFor()
    const askBefore = aiPosts.length
    await page.getByRole('button', { name: '让 AI 综合回答' }).click()
    await modal.waitFor()
    assert.match(await modal.innerText(), /全库 AI 综合回答/)
    assert.equal(aiPosts.length, askBefore, 'blocked AI answer must not reach /v3/search/ask')
    await page.evaluate(() => document.fonts.ready)
    const cards = page.locator('.membership-plan')
    assert.equal(await cards.count(), 2)
    await cards.nth(0).hover()
    await wait(420)
    const leftPixels = await cards.nth(0).locator('canvas').evaluate((canvas) => {
      const ctx = canvas.getContext('2d')
      if (!ctx || !canvas.width || !canvas.height) return { sum: 0, lit: 0, w: canvas.width, h: canvas.height }
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let sum = 0, lit = 0
      for (let i = 3; i < data.length; i += 4) if (data[i] > 8) { lit += 1; sum += data[i] }
      return { sum, lit, w: canvas.width, h: canvas.height }
    })
    await cards.nth(1).hover()
    await wait(420)
    const proPixels = await cards.nth(1).locator('canvas').evaluate((canvas) => {
      const ctx = canvas.getContext('2d')
      if (!ctx || !canvas.width || !canvas.height) return { sum: 0, lit: 0, w: canvas.width, h: canvas.height }
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let sum = 0, lit = 0
      for (let i = 3; i < data.length; i += 4) if (data[i] > 8) { lit += 1; sum += data[i] }
      return { sum, lit, w: canvas.width, h: canvas.height }
    })
    assert.ok(leftPixels.lit > 500 && leftPixels.sum > 20000, 'free PixelCard canvas must draw real pixels: ' + JSON.stringify(leftPixels))
    assert.ok(proPixels.lit > 500 && proPixels.sum > 20000, 'pro PixelCard canvas must draw real pixels: ' + JSON.stringify(proPixels))
    console.log('PIXELCARD canvases', JSON.stringify({ left: leftPixels, pro: proPixels }))
    await cards.nth(1).hover()
    await wait(220)
    const modalCopy = await modal.innerText()
    assert.match(modalCopy, /8 款云端旗舰模型/, 'membership copy must say 8 款云端旗舰模型')
    assert.ok(!modalCopy.includes('百炼'), 'membership copy must not mention 百炼')
    assert.match(modalCopy, /Studio 10 类作品生成/); assert.ok(!modalCopy.includes('Studio 9 类')); assert.match(modalCopy, /90 天考季/); assert.match(modalCopy, /BYOK/)
    await modal.getByRole('tab', { name: '90 天考季' }).click(); assert.match(await modal.innerText(), /绝对 90 天截止/); assert.match(await modal.innerText(), /无自动续费/); await modal.getByRole('tab', { name: '自有 Key（BYOK）' }).click(); assert.match(await modal.innerText(), /不给 Pro 会员、云额度或中转权限/); await modal.getByRole('tab', { name: '年度激活码' }).click()
    await page.screenshot({ path: join(shots, 'membership-pixelcard-modal.png'), animations: 'allow' })
    console.log('PASS free AI triggers open PixelCard membership modal with non-blank canvas pixels')

    // ---------- 7. Redeem the test code and unlock AI live ----------
    await page.locator('#membership-redeem-code').fill('ATTENTION-PRO-TEST')
    await page.getByRole('button', { name: '立即激活' }).click()
    await modal.locator('.membership-success').filter({ hasText: 'Attention 会员已开通' }).waitFor()
    await modal.waitFor({ state: 'hidden' })
    const upgraded = await page.evaluate(() => JSON.parse(localStorage.getItem('lumina.auth.session') || 'null'))
    assert.equal(upgraded.user.plan, 'pro')
    await page.locator('.rail-user').click()
    await page.locator('.account-menu').waitFor()
    assert.match(await page.locator('.account-menu').innerText(), /Pro 会员/)
    assert.equal(await page.locator('.account-menu .account-upgrade').count(), 0)
    await page.keyboard.press('Escape')
    await page.locator('.account-menu').waitFor({ state: 'hidden' })

    await page.getByRole('button', { name: '让 AI 综合回答' }).click()
    await page.locator('.index-ai-text').waitFor()
    assert.ok((await page.locator('.index-ai-text').innerText()).trim().length > 0)
    assert.equal(await modal.count(), 0, 'pro AI answer must not open the membership modal')
    const topicResponse = page.waitForResponse((res) =>
      res.request().method() === 'POST' && new URL(res.url()).pathname === '/v3/vibe/topics')
    await page.getByRole('button', { name: '开始图解学习' }).click()
    assert.equal((await topicResponse).status(), 201)
    await page.waitForURL(/#\/index\?topic=/)
    assert.equal(await modal.count(), 0, 'pro Vibe learning must not open the membership modal')
    assert.ok(aiPosts.some((path) => path === '/v3/vibe/topics'))

    await page.goto(mainBase + '/#/learn?doc=' + encodeURIComponent(note.id), { waitUntil: 'networkidle' })
    await page.locator('.note-title-input').waitFor()
    assert.equal(await page.locator('.sidebar-usage__upgrade').count(), 0)
    await page.locator('.note-studio-trigger').click()
    await page.locator('.studio-dock').waitFor()
    assert.equal(await modal.count(), 0, 'pro Studio must open without the membership modal')
    console.log('PASS redeem upgraded the free account to Pro, removed the upgrade prompt and unlocked AI + Studio')

    await page.locator('.rail-user').click()
    await page.locator('.account-menu').waitFor()
    await page.screenshot({ path: join(shots, 'account-menu-pro.png'), animations: 'disabled' })
    assert.deepEqual(pageErrors, [], 'pageerror: ' + pageErrors.join(' | '))
    assert.deepEqual(consoleErrors, [], 'console error: ' + consoleErrors.join(' | '))
    const allowed = new Set(['/me:401', '/auth/send-code:404'])
    assert.ok(failedResponses.every((item) => allowed.has(`${item.path}:${item.status}`)),
      'unexpected failed responses: ' + JSON.stringify(failedResponses))
    assert.equal(networkLogs.length, failedResponses.length, 'Chrome logs only the expected negative-path statuses')
    console.log('EXPECTED negative-path statuses:', JSON.stringify(failedResponses))
    console.log('PASS real Mac mini auth + Lumina backend E2E: 0 pageerror, 0 application console error, only expected 401/404 logs')
    await context.close()

    // ---------- 7b. Cold start #/learn never loads the brand reels or AuthGate chunk ----------
    {
      const coldContext = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN' })
      const coldPage = await coldContext.newPage()
      coldPage.setDefaultTimeout(12000)
      const coldRequests = []
      const coldErrors = []
      coldPage.on('request', (request) => coldRequests.push(new URL(request.url()).pathname))
      coldPage.on('pageerror', (error) => coldErrors.push(error.message))
      await coldPage.addInitScript(({ token, authBase }) => {
        localStorage.setItem('lumina.theme', 'light')
        localStorage.setItem('lumina.auth.baseUrl', authBase)
        localStorage.setItem('lumina_bearer_token', token)
      }, { token: freeToken, authBase })
      await coldPage.goto(mainBase + '/#/learn', { waitUntil: 'networkidle' })
      await coldPage.locator('.library-v8').waitFor()
      assert.equal(await coldPage.locator('.auth-gate').count(), 0, 'authenticated cold learn must not mount AuthGate')
      assert.ok(coldRequests.includes('/me'), 'cold learn must authenticate through /me')
      const forbidden = coldRequests.filter((path) =>
        /\.mp4$/i.test(path) || /\/assets\/(?:AuthScreen|AuthGate)[^/]*$/.test(path))
      assert.deepEqual(forbidden, [], '#/learn cold start must not load reels or AuthGate chunk: ' + JSON.stringify(forbidden))
      assert.deepEqual(coldErrors, [], 'cold learn pageerror: ' + coldErrors.join(' | '))
      await coldContext.close()
      console.log('PASS cold start #/learn loads no .mp4 and no AuthScreen/AuthGate chunk')
    }
    // ---------- 7c. Brand hero renders a static SVG under prefers-reduced-motion with zero media ----------
    {
      const reducedContext = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN', reducedMotion: 'reduce' })
      const reducedPage = await reducedContext.newPage()
      reducedPage.setDefaultTimeout(12000)
      const reducedErrors = []
      const reducedMedia = []
      reducedPage.on('pageerror', (error) => reducedErrors.push(error.message))
      reducedPage.on('request', (request) => {
        const requestPath = new URL(request.url()).pathname
        if (/\.(mp4|webm|m4a|mp3)$/i.test(requestPath)) reducedMedia.push(requestPath)
      })
      await reducedPage.addInitScript(({ authBase }) => {
        localStorage.setItem('lumina.theme', 'light')
        localStorage.setItem('lumina.auth.baseUrl', authBase)
      }, { authBase })
      await reducedPage.goto(mainBase + '/#/learn')
      await reducedPage.locator('.auth-gate').waitFor()
      const visual = reducedPage.locator('[data-auth-brand-visual]')
      await visual.locator('svg').waitFor()
      const reducedInfo = await visual.evaluate((el) => {
        const slat = el.querySelector('.abv-slat')
        const beam = el.querySelector('.abv-beam')
        return {
          video: document.querySelectorAll('.auth-brand-panel video, .auth-brand-panel audio').length,
          animation: slat ? getComputedStyle(slat).animationName : 'missing',
          beamAnimation: beam ? getComputedStyle(beam).animationName : 'missing',
          running: el.getAnimations({ subtree: true }).filter((entry) => entry.playState === 'running').length,
          theme: el.getAttribute('data-theme'),
          label: el.getAttribute('aria-label'),
        }
      })
      assert.equal(reducedInfo.video, 0, 'reduced-motion gate must not mount video or audio')
      assert.equal(reducedInfo.theme, 'light')
      assert.equal(reducedInfo.label, 'Attention 01-Peak 品牌动画')
      assert.ok(reducedInfo.animation === 'none' || reducedInfo.running === 0,
        'reduced-motion brand hero must stay static: ' + JSON.stringify(reducedInfo))
      assert.ok(reducedInfo.beamAnimation === 'none' || reducedInfo.running === 0,
        'reduced-motion beam must stay static: ' + JSON.stringify(reducedInfo))
      assert.deepEqual(reducedMedia, [], 'reduced-motion gate must not request media files')
      assert.deepEqual(reducedErrors, [], 'brand hero reduced-motion pageerror: ' + reducedErrors.join(' | '))
      await reducedContext.close()
      console.log('PASS brand hero renders a static SVG under prefers-reduced-motion with zero media requests')
    }

    // ---------- 8. Negative regressions: live web auth gate stays fail-closed ----------
    {
      const noTokenContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' })
      const noTokenPage = await noTokenContext.newPage()
      noTokenPage.setDefaultTimeout(12000)
      const noTokenErrors = []
      noTokenPage.on('pageerror', (error) => noTokenErrors.push(error.message))
      await noTokenPage.addInitScript((baseUrl) => localStorage.setItem('lumina.auth.baseUrl', baseUrl), authBase)
      await noTokenPage.goto(noSecret.base + '/#/learn', { waitUntil: 'domcontentloaded' })
      await noTokenPage.locator('.auth-gate').waitFor()
      await wait(300)
      assert.equal(await noTokenPage.locator('.auth-gate').count(), 1,
        'live web without token must stay on login even when backend has no LUMINA_JWT_SECRET')
      assert.equal(await noTokenPage.locator('.shell').count(), 0, 'no token must never mount Shell')
      assert.equal(await noTokenPage.evaluate(() => localStorage.getItem('lumina_bearer_token')), null)
      assert.deepEqual(noTokenErrors, [], 'no-token gate pageerror: ' + noTokenErrors.join(' | '))
      await noTokenContext.close()
      console.log('PASS negative: no-token live web stays gated without backend JWT secret')
    }

    const checkFailClosed = async (label, { backendBase, targetBase, path, token, marker, mode }) => {
      const negContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' })
      const negPage = await negContext.newPage()
      negPage.setDefaultTimeout(12000)
      const errors = []
      negPage.on('pageerror', (error) => errors.push(error.message))
      await negPage.addInitScript(({ token, marker, authBase }) => {
        localStorage.setItem('lumina.auth.baseUrl', authBase)
        if (token) localStorage.setItem('lumina_bearer_token', token)
        if (marker) localStorage.setItem('lumina.auth.session', JSON.stringify(marker))
      }, { token, marker, authBase })
      const targetOrigin = new URL(targetBase).origin
      await negPage.route((url) => url.origin === targetOrigin && url.pathname === path, (route) => mode === 'abort'
        ? route.abort('failed')
        : route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'boom' }) }))
      await negPage.goto(backendBase + '/#/learn', { waitUntil: 'domcontentloaded' })
      await negPage.locator('.auth-gate').waitFor()
      await wait(300)
      assert.equal(await negPage.locator('.auth-gate').count(), 1, label + ' must remain on the login gate')
      assert.equal(await negPage.locator('.shell').count(), 0, label + ' must not mount Shell')
      assert.equal(await negPage.evaluate(() => localStorage.getItem('lumina_bearer_token')), token,
        label + ' must keep the retryable token')
      assert.deepEqual(errors, [], label + ' pageerror: ' + errors.join(' | '))
      await negContext.close()
      console.log('PASS negative:', label)
    }
    for (const mode of ['500', 'abort']) {
      await checkFailClosed(`/me ${mode}`, {
        backendBase: mainBase, targetBase: mainBase, path: '/me', token: freeToken, marker: null, mode,
      })
      await checkFailClosed(`marker /auth/me ${mode}`, {
        backendBase: mainBase, targetBase: authBase, path: '/auth/me', token: freeToken, marker: freeMarker, mode,
      })
    }

    // ---------- 9. Negative regression: refreshAuth(token, no marker) fails closed mid-session ----------
    for (const mode of ['500', 'abort']) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' })
      const p = await ctx.newPage()
      p.setDefaultTimeout(12000)
      const errors = []
      p.on('pageerror', (error) => errors.push(error.message))
      await p.addInitScript(({ token, authBase }) => {
        localStorage.setItem('lumina.auth.baseUrl', authBase)
        localStorage.setItem('lumina_bearer_token', token)
        const setItem = Storage.prototype.setItem
        Storage.prototype.setItem = function (key, value) {
          if (key === 'lumina.auth.session') return
          return setItem.call(this, key, value)
        }
      }, { token: freeToken, authBase })
      await p.goto(mainBase + '/#/learn', { waitUntil: 'networkidle' })
      await p.locator('.shell').waitFor()
      await p.route((url) => url.origin === new URL(mainBase).origin && url.pathname === '/me', (route) =>
        mode === 'abort' ? route.abort('failed') : route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"boom"}' }))
      await p.evaluate(() => window.dispatchEvent(new CustomEvent('attention:membership-required', { detail: { feature: 'AI 会员' } })))
      await p.locator('[data-testid="membership-modal"]').waitFor()
      await p.locator('#membership-redeem-code').fill('ATTENTION-PRO-TEST')
      await p.getByRole('button', { name: '立即激活' }).click()
      await p.locator('.auth-gate').waitFor()
      assert.equal(await p.locator('.auth-gate').count(), 1)
      assert.equal(await p.locator('.shell').count(), 0, `refreshAuth /me ${mode} must unmount Shell`)
      assert.equal(await p.evaluate(() => localStorage.getItem('lumina.auth.session')), null)
      assert.deepEqual(errors, [], `refreshAuth /me ${mode} pageerror: ` + errors.join(' | '))
      await ctx.close()
      console.log('PASS negative: refreshAuth token/no-marker /me ' + mode + ' fails closed to AuthGate')
    }
  } finally {
    await browser?.close().catch(() => {})
    await noSecret?.stop().catch(() => {})
    await app?.stop().catch(() => {})
    await auth?.stop().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
}

await main()
