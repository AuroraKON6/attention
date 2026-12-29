// Production bundle + real Chrome: invitation-only password login and unlimited AI account.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { root } from './e2e_host.mjs'
const shots = join(root, '.orch/runs/run-attention-v105/screenshots')
const python = join(root, '.venv/bin/python')
const USERNAME = 'beta1'
const PASSWORD = 'InvitePass-2026!'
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
async function openGate(browser, base, authBase, theme) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
  await context.addInitScript(({ authBase, theme }) => {
    localStorage.setItem('lumina.theme', theme); localStorage.setItem('lumina.auth.baseUrl', authBase)
  }, { authBase, theme })
  const page = await context.newPage(); page.setDefaultTimeout(15000)
  const media = []
  page.on('request', (request) => { const p = new URL(request.url()).pathname; if (/\.(mp4|webm|m4a|mp3)$/i.test(p)) media.push(p) })
  await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
  await page.locator('.auth-gate').waitFor(); await page.locator('#auth-password').waitFor()
  await page.waitForFunction(() => document.querySelector('html')?.dataset.theme === 'light' || document.querySelector('html')?.dataset.theme === 'dark')
  return { context, page, media }
}
async function main() {
  await mkdir(shots, { recursive: true })
  const dir = await mkdtemp(join(tmpdir(), 'lumina-invite-e2e-'))
  const secret = randomBytes(32).toString('hex'), authDb = join(dir, 'auth', 'auth.sqlite3')
  let auth, app, browser
  try {
    const created = execFileSync(python, [join(root, 'scripts/manage_accounts.py'), '--db', authDb,
      'create', '--username', USERNAME, '--display-name', '内测同学', '--email', 'beta1@example.com',
      '--plan', 'free', '--ai-unlimited', '--password', PASSWORD], { cwd: root, encoding: 'utf8' })
    const userId = created.match(/\(([uU]_[0-9a-f]+)\)/)?.[1]
    assert.ok(userId, 'CLI create must report the account user_id: ' + created)
    assert.ok(!created.includes(PASSWORD), 'CLI must not echo an explicitly supplied password')
    auth = await startService('lumina.relay:app', {
      ATTENTION_AUTH_DB: authDb,
      ATTENTION_AUTH_DEV_OTP: '1',
      ATTENTION_AUTH_ALLOW_SELF_REGISTER: 'false',
      ATTENTION_AUTH_OTP_LOGIN: 'false',
      ATTENTION_AUTH_SEED_TEST_ACCOUNTS: 'false',
      ATTENTION_AUTH_SECRET: secret,
    }, 'auth relay')
    app = await startService('lumina.app:app', {
      LUMINA_DATABASE_URL: join(dir, 'lumina.sqlite3'),
      LUMINA_LIBRARY_DIR: join(dir, 'library'),
      LUMINA_STATIC_DIR: join(root, 'web/dist'),
      LUMINA_JWT_SECRET: secret,
      LUMINA_AUTH_USER_ID: userId,
      LUMINA_AI_UNLIMITED: '1',
    }, 'lumina backend')
    const authBase = auth.base, mainBase = app.base
    const cfg = await (await fetch(authBase + '/auth/config')).json()
    assert.deepEqual({ password: cfg.password_login_enabled, otp: cfg.otp_login_enabled, allow: cfg.allow_self_register, tests: cfg.test_accounts },
      { password: true, otp: false, allow: false, tests: [] })
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-swiftshader'] })
    const light = await openGate(browser, mainBase, authBase, 'light')
    const page = light.page
    assert.equal(await page.locator('.auth-tabs').count(), 0, 'invitation-only AuthGate must hide OTP/register tabs')
    const gateText = await page.locator('.auth-gate').innerText()
    assert.match(gateText, /内测邀请制 · 请输入管理员分配的账号与密码/)
    assert.ok(!gateText.includes('注册新账号') && !gateText.includes('获取验证码'))
    assert.equal(await page.locator('#auth-password').getAttribute('type'), 'password')
    assert.equal(await page.locator('#auth-password').getAttribute('autocomplete'), 'current-password')
    await page.locator('button[aria-label="显示密码"]').click()
    assert.equal(await page.locator('#auth-password').getAttribute('type'), 'text')
    await page.locator('button[aria-label="隐藏密码"]').click()
    assert.equal(await page.locator('#auth-password').getAttribute('type'), 'password')
    await page.evaluate(() => document.fonts.ready)
    const hero = page.locator('[data-auth-brand-visual]')
    await hero.locator('svg').waitFor()
    assert.equal(await hero.getAttribute('data-theme'), 'light')
    assert.equal(await page.locator('.auth-brand-panel video, .auth-brand-panel audio').count(), 0, 'invite gate uses the SVG brand hero')
    assert.equal(await hero.locator('.abv-prisms .abv-slat').count(), 5)
    assert.deepEqual(light.media, [], 'invite gate must not request .mp4/.webm media')
    await page.screenshot({ path: join(shots, 'auth-invite-password-light.png'), animations: 'disabled' })
    const dark = await openGate(browser, mainBase, authBase, 'dark')
    await dark.page.locator('html[data-theme="dark"]').waitFor()
    await dark.page.locator('[data-auth-brand-visual] svg').waitFor()
    assert.equal(await dark.page.locator('[data-auth-brand-visual]').getAttribute('data-theme'), 'dark')
    assert.equal(await dark.page.locator('.auth-brand-panel video, .auth-brand-panel audio').count(), 0)
    assert.deepEqual(dark.media, [], 'dark invite gate must not request .mp4/.webm media')
    await dark.page.screenshot({ path: join(shots, 'auth-invite-password-dark.png'), animations: 'disabled' })
    await dark.context.close()
    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'zh-CN' })
    await mobileContext.addInitScript(({ authBase }) => { localStorage.setItem('lumina.auth.baseUrl', authBase) }, { authBase })
    const mobile = await mobileContext.newPage()
    await mobile.goto(mainBase + '/#/learn', { waitUntil: 'networkidle' })
    await mobile.locator('#auth-password').waitFor()
    const width = await mobile.evaluate(() => ({ inner: window.innerWidth, doc: document.documentElement.scrollWidth,
      body: document.body.scrollWidth, shell: document.querySelector('.auth-form-shell')?.getBoundingClientRect().width ?? 0 }))
    assert.ok(width.doc <= width.inner + 1 && width.body <= width.inner + 1, '390px auth gate must not overflow: ' + JSON.stringify(width))
    assert.ok(width.shell > 0 && width.shell <= width.inner, 'password form must fit 390px viewport')
    await mobileContext.close()
    // Wrong password shows the uniform 401 error; correct password enters the workspace.
    await page.locator('#auth-identifier').fill(USERNAME)
    await page.locator('#auth-password').fill('Wrong-Password-1')
    await page.locator('.auth-password-form .auth-submit').click()
    const error = page.locator('.auth-banner.is-error')
    await error.waitFor()
    assert.match(await error.innerText(), /账号或密码错误/)
    await page.locator('#auth-password').fill(PASSWORD)
    await page.locator('.auth-password-form .auth-submit').click()
    await page.locator('.library-v8').waitFor()
    await page.locator('.auth-gate').waitFor({ state: 'detached' })
    const stored = await page.evaluate(() => ({ token: localStorage.getItem('lumina_bearer_token'),
      marker: JSON.parse(localStorage.getItem('lumina.auth.session') || 'null') }))
    assert.ok(stored.token && stored.marker?.user?.ai_unlimited === true, 'password login must persist the unlimited account session')
    assert.equal(stored.marker.user.user_id, userId)
    // Top account menu shows the unlimited badge without an upgrade prompt.
    await page.locator('[data-account-trigger]').click()
    const menu = page.locator('.account-menu')
    await menu.waitFor()
    const menuText = await menu.innerText()
    assert.match(menuText, /内测特权 · AI 无限额度/)
    assert.match(menuText, /无限制/)
    assert.equal(await menu.locator('.account-upgrade').count(), 0)
    await page.keyboard.press('Escape')
    // Settings usage shows unlimited AI with no 0/10 pressure bar.
    await page.goto(mainBase + '/#/settings?section=usage-account', { waitUntil: 'networkidle' })
    await page.locator('[data-settings-section="usage-account"]').waitFor()
    await page.waitForFunction(() => {
      const text = document.querySelector('[data-settings-section="usage-account"]')?.textContent || ''
      return text.includes('内测特权 · AI 无限额度') && text.includes('无限制')
    })
    const usage = page.locator('[data-settings-section="usage-account"]')
    const usageText = await usage.innerText()
    assert.match(usageText, /内测特权 · AI 无限额度/)
    assert.match(usageText, /无限制/)
    assert.doesNotMatch(usageText, /0 \/ 10/)
    assert.equal(await usage.locator('.sc-progress-track[aria-label="云端 AI 用量"]').count(), 0)
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: join(shots, 'settings-unlimited-ai.png'), animations: 'disabled' })
    // AI entry points open without the membership modal / 402 intercept.
    await page.goto(mainBase + '/#/learn', { waitUntil: 'networkidle' })
    await page.locator('.library-v8').waitFor()
    await page.locator('.note-empty').getByRole('button', { name: '新建笔记' }).click()
    await page.locator('.cm-content').waitFor()
    await page.locator('.note-ai-trigger').click()
    await page.locator('.ask-panel').waitFor()
    assert.equal(await page.locator('[data-testid="membership-modal"]').count(), 0, 'unlimited account must not see the membership modal')
    const benefits = await page.evaluate(async () => {
      const token = localStorage.getItem('lumina_bearer_token')
      const res = await fetch('/v3/entitlements', { headers: { Authorization: 'Bearer ' + token } })
      return { status: res.status, body: await res.json() }
    })
    assert.equal(benefits.status, 200)
    assert.equal(benefits.body.ai_unlimited, true)
    await light.context.close()
    // ---------- 4. Revocation broadcast immediately clears settings/met cache and Companion voice limit ----------
    {
      let revoked = false
      let meProfile = { user_id: userId, ai_unlimited: true, voice_limit_sec: 600, voice_used_sec: 600 }
      let meGate = null, resolveMeRequested = null
      const holdNextMe = () => {
        let release
        const requested = new Promise(resolve => { resolveMeRequested = resolve })
        meGate = new Promise(resolve => { release = resolve })
        return { requested, release: () => release() }
      }
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
      const bridgeUser = {
        user_id: userId, username: USERNAME, email: 'beta1@example.com', phone: null,
        display_name: '内测同学', role: 'user', plan: 'pro', plan_until: null, is_test: false, ai_unlimited: true,
      }
      await context.addInitScript(({ token, bridgeUser, authBase }) => {
        localStorage.setItem('lumina_bearer_token', token)
        localStorage.setItem('lumina.theme', 'light')
        localStorage.setItem('lumina.auth.baseUrl', authBase)
        const listeners = new Set()
        const current = { user: bridgeUser }
        let redeemWait = null, redeemSuccess = null
        window.__emitAuth = (state) => { for (const listener of listeners) listener(state) }
        window.__authUserNow = () => current.user
        window.__armRedeem = () => {
          window.__redeemCalled = false
          redeemSuccess = null
          redeemWait = new Promise(resolve => { window.__resolveRedeem = resolve })
        }
        window.__armRedeemSuccess = (user) => {
          window.__redeemCalled = false
          redeemSuccess = user
        }
        window.attentionDesktop = {
          authState: async () => ({ loggedIn: true, authServerUrl: '', user: current.user }),
          authRedeem: async () => {
            window.__redeemCalled = true
            if (redeemSuccess) {
              const user = redeemSuccess
              redeemSuccess = null
              current.user = user
              window.__emitAuth({ loggedIn: true, authServerUrl: '', user })
              return user
            }
            if (redeemWait) { const wait = redeemWait; redeemWait = null; return await wait }
            return current.user
          },
          authLogout: async () => ({ loggedIn: false, authServerUrl: '', user: null }),
          onAuthState: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
          uiPrefsLoad: async () => null,
          uiPrefsSave: async () => ({ ok: true }),
          getSettings: async () => ({
            relayUrl: '', relayToken: '', hasRelayToken: false, updateUrl: '', autoCheckUpdates: false,
            aiMode: 'relay', customProvider: 'bailian', customBaseUrl: '', customModel: '',
            dataDir: '/tmp/attention', appVersion: '1.0.4', platform: 'darwin', arch: 'arm64', packaged: false,
          }),
          saveSettings: async () => ({ ok: true, restarted: false, settings: {} }),
          getUpdateState: async () => ({ phase: 'idle', currentVersion: '1.0.4' }),
          onUpdateState: () => () => {},
        }
      }, { token: stored.token, bridgeUser, authBase })
      await context.route((url) => url.origin === new URL(mainBase).origin && (url.pathname === '/me' || url.pathname === '/v3/entitlements'), (route) => {
        const path = new URL(route.request().url()).pathname
        const profile = meProfile
        const fulfill = async () => {
          const response = await route.fetch()
          const data = await response.json()
          if (revoked) data.ai_unlimited = false
          if (path === '/me') Object.assign(data, profile)
          await route.fulfill({ response, json: data })
        }
        if (path === '/me' && meGate) {
          const gate = meGate
          meGate = null
          if (resolveMeRequested) { resolveMeRequested(); resolveMeRequested = null }
          void gate.then(fulfill)
          return
        }
        return fulfill()
      })
      const page = await context.newPage()
      page.setDefaultTimeout(15000)
      const errors = [], consoleErrors = []
      page.on('pageerror', (error) => errors.push(error.message))
      page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
      await page.goto(mainBase + '/#/learn', { waitUntil: 'networkidle' })
      await page.locator('.library-v8').waitFor()
      await page.locator('[data-tools-trigger]:visible').click()
      await page.getByRole('menuitemcheckbox', { name: '陪学模式' }).click()
      await page.locator('.dock').waitFor()
      assert.equal(await page.locator('.dock-banner').filter({ hasText: '本月语音额度已用完' }).count(), 0)
      revoked = true
      await page.evaluate((user) => {
        window.__emitAuth({ loggedIn: true, authServerUrl: '', user: { ...user, ai_unlimited: false } })
      }, bridgeUser)
      await page.locator('.dock-banner').filter({ hasText: '本月语音额度已用完' }).waitFor()
      await page.goto(mainBase + '/#/settings?section=usage-account', { waitUntil: 'networkidle' })
      await page.locator('[data-settings-section="usage-account"]').waitFor()
      await page.waitForFunction(() => {
        const text = document.querySelector('[data-settings-section="usage-account"]')?.textContent || ''
        return text.includes('云端 AI 用量') && !text.includes('内测特权 · AI 无限额度')
      })
      const revokedUsage = await page.locator('[data-settings-section="usage-account"]').innerText()
      assert.doesNotMatch(revokedUsage, /内测特权 · AI 无限额度/)
      assert.doesNotMatch(revokedUsage, /无限制/)
      assert.equal(await page.locator('[data-settings-section="usage-account"] .sc-progress-track[aria-label="云端 AI 用量"]').count(), 1)
      assert.match(revokedUsage, /600 \/ 600 秒/)
      // Cross-account switch clears old me immediately, then refills account B's real quota.
      const held = holdNextMe()
      meProfile = { user_id: 'u_other_b', plan: 'free', ai_unlimited: false, voice_limit_sec: 900, voice_used_sec: 900 }
      await page.evaluate(() => window.__emitAuth({
        loggedIn: true, authServerUrl: '',
        user: { user_id: 'u_other_b', display_name: '另一位同学', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false },
      }))
      await held.requested
      await page.waitForFunction(() => {
        const text = document.querySelector('[data-settings-section="usage-account"]')?.textContent || ''
        return !text.includes('600 / 600 秒') && !text.includes('900 / 900 秒')
      })
      held.release()
      await page.waitForFunction(() => {
        const text = document.querySelector('[data-settings-section="usage-account"]')?.textContent || ''
        return text.includes('另一位同学') && text.includes('900 / 900 秒')
      })
      assert.equal(await page.locator('[data-settings-section="usage-account"] .sc-progress-track[aria-label="云端 AI 用量"]').count(), 1)
      // Stale account A /me response arriving after switching to B must not overwrite B's profile/quota.
      const heldA = holdNextMe()
      meProfile = { user_id: userId, plan: 'free', ai_unlimited: false, voice_limit_sec: 600, voice_used_sec: 600 }
      await page.evaluate((user) => window.__emitAuth({ loggedIn: true, authServerUrl: '', user }), {
        user_id: userId, username: USERNAME, display_name: '账号甲', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false,
      })
      await heldA.requested
      meProfile = { user_id: 'u_other_b', plan: 'free', ai_unlimited: false, voice_limit_sec: 900, voice_used_sec: 900 }
      await page.evaluate(() => window.__emitAuth({
        loggedIn: true, authServerUrl: '',
        user: { user_id: 'u_other_b', display_name: '另一位同学', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false },
      }))
      await page.waitForFunction(() => {
        const text = document.querySelector('[data-settings-section="usage-account"]')?.textContent || ''
        return text.includes('另一位同学') && !text.includes('600 / 600 秒')
      })
      heldA.release()
      await page.waitForTimeout(250)
      const afterStaleA = await page.locator('[data-settings-section="usage-account"]').innerText()
      assert.match(afterStaleA, /另一位同学/)
      assert.doesNotMatch(afterStaleA, /账号甲/)
      assert.doesNotMatch(afterStaleA, /600 \/ 600 秒/)
      await page.evaluate(() => window.__emitAuth({
        loggedIn: true, authServerUrl: '',
        user: { user_id: 'u_other_b', display_name: '另一位同学', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false },
      }))
      await page.waitForFunction(() => {
        const text = document.querySelector('[data-settings-section="usage-account"]')?.textContent || ''
        return text.includes('900 / 900 秒')
      })
      // Same-account revocation: stale /me carrying ai_unlimited=true must not roll back the revocation.
      const heldRevoke = holdNextMe()
      meProfile = { user_id: 'u_other_b', plan: 'pro', ai_unlimited: true, voice_limit_sec: 600, voice_used_sec: 600 }
      await page.evaluate(() => window.__emitAuth({
        loggedIn: true, authServerUrl: '',
        user: { user_id: 'u_other_b', display_name: '另一位同学', role: 'user', plan: 'pro', plan_until: null, is_test: false, ai_unlimited: true },
      }))
      await heldRevoke.requested
      meProfile = { user_id: 'u_other_b', plan: 'free', ai_unlimited: false, voice_limit_sec: 800, voice_used_sec: 800 }
      await page.evaluate(() => window.__emitAuth({
        loggedIn: true, authServerUrl: '',
        user: { user_id: 'u_other_b', display_name: '另一位同学', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false },
      }))
      await page.waitForFunction(() => {
        const text = document.querySelector('[data-settings-section="usage-account"]')?.textContent || ''
        return text.includes('900 / 900 秒') && text.includes('云端 AI 用量')
      })
      heldRevoke.release()
      await page.waitForFunction(() => {
        const text = document.querySelector('[data-settings-section="usage-account"]')?.textContent || ''
        return text.includes('600 / 600 秒') && text.includes('云端 AI 用量') && !text.includes('无限制')
      })
      await page.waitForTimeout(150)
      const afterStaleRevoke = await page.locator('[data-settings-section="usage-account"]').innerText()
      assert.doesNotMatch(afterStaleRevoke, /内测特权 · AI 无限额度/)
      assert.doesNotMatch(afterStaleRevoke, /无限制/)
      assert.equal(await page.locator('[data-settings-section="usage-account"] .sc-progress-track[aria-label="云端 AI 用量"]').count(), 1)
      meProfile = { user_id: 'u_other_b', plan: 'free', ai_unlimited: false, voice_limit_sec: 800, voice_used_sec: 800 }
      await page.evaluate(() => window.__emitAuth({
        loggedIn: true, authServerUrl: '',
        user: { user_id: 'u_other_b', display_name: '另一位同学', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false },
      }))
      await page.waitForFunction(() => {
        const text = document.querySelector('[data-settings-section="usage-account"]')?.textContent || ''
        return text.includes('800 / 800 秒') && !text.includes('无限制')
      })
      // Desktop bridge broadcasts the same-account plan upgrade before IPC resolve; redeem must still succeed.
      meProfile = { user_id: 'u_other_b', plan: 'pro', ai_unlimited: false, voice_limit_sec: 800, voice_used_sec: 800 }
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('attention:membership-required', { detail: { feature: 'AI 会员' } })))
      await page.locator('[data-testid="membership-modal"]').waitFor()
      await page.evaluate((user) => window.__armRedeemSuccess(user), {
        user_id: 'u_other_b', display_name: '另一位同学', role: 'user', plan: 'pro', plan_until: null, is_test: false, ai_unlimited: false,
      })
      await page.locator('#membership-redeem-code').fill('PRO-UPGRADE')
      await page.getByRole('button', { name: '立即激活' }).click()
      await page.locator('.membership-success').filter({ hasText: 'Attention 会员已开通' }).waitFor()
      assert.equal(await page.locator('.membership-error').count(), 0)
      await page.locator('[data-testid="membership-modal"]').waitFor({ state: 'hidden' })
      const upgradedUsage = await page.locator('[data-settings-section="usage-account"]').innerText()
      assert.doesNotMatch(upgradedUsage, /请先登录后再激活/)
      assert.match(upgradedUsage, /Pro 会员/)
      assert.doesNotMatch(upgradedUsage, /无限制/)
      // Redeem completion arriving after logout broadcast must be discarded, staying on the auth gate.
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('attention:membership-required', { detail: { feature: 'AI 会员' } })))
      await page.locator('[data-testid="membership-modal"]').waitFor()
      await page.evaluate(() => window.__armRedeem())
      await page.locator('#membership-redeem-code').fill('LATE-REDEEM')
      await page.getByRole('button', { name: '立即激活' }).click()
      await page.waitForFunction(() => window.__redeemCalled === true)
      await page.evaluate(() => window.__emitAuth({ loggedIn: false, authServerUrl: '', user: null }))
      await page.locator('.auth-gate').waitFor()
      await page.evaluate((user) => window.__resolveRedeem(user), {
        user_id: userId, display_name: '旧兑换', role: 'user', plan: 'pro', plan_until: null, is_test: false, ai_unlimited: true,
      })
      await page.waitForTimeout(350)
      assert.equal(await page.locator('.auth-gate').count(), 1)
      assert.equal(await page.locator('.shell').count(), 0)
      assert.deepEqual(errors, [], 'revocation pageerror: ' + errors.join(' | '))
      assert.deepEqual(consoleErrors, [], 'revocation console error: ' + consoleErrors.join(' | '))
      await context.close()
      console.log('PASS revocation, stale me guards and logged-out redeem discard stay locked on auth gate with 0 errors')
    }
    // ---------- 5. Boot hydration guards: logout cannot be re-opened by late boot; A late 401 cannot kick B ----------
    {
      const bootContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' })
      await bootContext.addInitScript(({ authBase, token }) => {
        localStorage.setItem('lumina_bearer_token', token)
        localStorage.setItem('lumina.auth.baseUrl', authBase)
        const listeners = new Set()
        let releaseAuth
        window.__bootGate = new Promise(resolve => { releaseAuth = resolve })
        window.__resolveBoot = releaseAuth
        window.__bootStateCalled = false
        window.__listenerCount = () => listeners.size
        window.__emitBootAuth = (state) => { for (const listener of listeners) listener(state) }
        window.attentionDesktop = {
          authState: () => { window.__bootStateCalled = true; return window.__bootGate },
          onAuthState: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
        }
      }, { authBase, token: stored.token })
      const bootPage = await bootContext.newPage()
      bootPage.setDefaultTimeout(15000)
      const bootErrors = []
      bootPage.on('pageerror', (error) => bootErrors.push(error.message))
      await bootPage.goto(mainBase + '/#/learn', { waitUntil: 'domcontentloaded' })
      await bootPage.waitForFunction(() => window.__bootStateCalled === true && window.__listenerCount() > 0)
      await bootPage.evaluate(() => window.__emitBootAuth({ loggedIn: false, authServerUrl: '', user: null }))
      await bootPage.locator('.auth-gate').waitFor()
      await bootPage.evaluate((userId) => window.__resolveBoot({
        loggedIn: true, authServerUrl: '',
        user: { user_id: userId, display_name: '晚到甲', role: 'user', plan: 'pro', plan_until: null, is_test: false, ai_unlimited: true },
      }), userId)
      await bootPage.waitForTimeout(350)
      assert.equal(await bootPage.locator('.auth-gate').count(), 1)
      assert.equal(await bootPage.locator('.shell').count(), 0)
      assert.deepEqual(bootErrors, [], 'boot logout pageerror: ' + bootErrors.join(' | '))
      await bootContext.close()
      const hydrateContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
      const aUser = { user_id: userId, display_name: '账号甲', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false }
      await hydrateContext.addInitScript(({ authBase, aUser, token }) => {
        localStorage.setItem('lumina_bearer_token', token)
        localStorage.setItem('lumina.auth.baseUrl', authBase)
        const listeners = new Set()
        let releasePrefs
        const prefsGate = new Promise(resolve => { releasePrefs = resolve })
        window.__resolvePrefs = releasePrefs
        window.__emitHydrateAuth = (state) => { for (const listener of listeners) listener(state) }
        window.attentionDesktop = {
          authState: async () => ({ loggedIn: true, authServerUrl: '', user: aUser }),
          authRedeem: async () => aUser,
          authLogout: async () => ({ loggedIn: false, authServerUrl: '', user: null }),
          onAuthState: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
          uiPrefsLoad: () => prefsGate,
          uiPrefsSave: async () => ({ ok: true }),
          getSettings: async () => ({
            relayUrl: '', relayToken: '', hasRelayToken: false, updateUrl: '', autoCheckUpdates: false,
            aiMode: 'relay', customProvider: 'bailian', customBaseUrl: '', customModel: '',
            dataDir: '/tmp/attention', appVersion: '1.0.4', platform: 'darwin', arch: 'arm64', packaged: false,
          }),
          saveSettings: async () => ({ ok: true, restarted: false, settings: {} }),
          getUpdateState: async () => ({ phase: 'idle', currentVersion: '1.0.4' }),
          onUpdateState: () => () => {},
        }
      }, { authBase, aUser, token: stored.token })
      let meRequests = 0, releaseFirstMe, resolveFirstStarted, resolveSecondStarted
      const firstStarted = new Promise(resolve => { resolveFirstStarted = resolve })
      const secondStarted = new Promise(resolve => { resolveSecondStarted = resolve })
      const firstMeGate = new Promise(resolve => { releaseFirstMe = resolve })
      await hydrateContext.route((url) => url.origin === new URL(mainBase).origin && url.pathname === '/me', async (route) => {
        meRequests += 1
        if (meRequests === 1) {
          resolveFirstStarted()
          await firstMeGate
          await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ detail: 'expired' }) })
          return
        }
        if (meRequests === 2) resolveSecondStarted()
        const response = await route.fetch()
        const data = await response.json()
        Object.assign(data, { user_id: 'u_other_b', plan: 'free', ai_unlimited: false, voice_limit_sec: 950, voice_used_sec: 950 })
        await route.fulfill({ response, json: data })
      })
      const hydratePage = await hydrateContext.newPage()
      hydratePage.setDefaultTimeout(15000)
      const hydrateErrors = []
      hydratePage.on('pageerror', (error) => hydrateErrors.push(error.message))
      await hydratePage.goto(mainBase + '/#/learn', { waitUntil: 'domcontentloaded' })
      await firstStarted
      await hydratePage.evaluate(() => window.__emitHydrateAuth({
        loggedIn: true, authServerUrl: '',
        user: { user_id: 'u_other_b', display_name: '另一位同学', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false },
      }))
      releaseFirstMe()
      await hydratePage.waitForTimeout(350)
      assert.equal(await hydratePage.locator('.auth-gate').count(), 0, 'late A 401 must not log out B')
      await hydratePage.evaluate(() => window.__emitHydrateAuth({
        loggedIn: true, authServerUrl: '',
        user: { user_id: 'u_other_b', display_name: '另一位同学', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false },
      }))
      await secondStarted
      await hydratePage.waitForTimeout(150)
      await hydratePage.evaluate(() => window.__resolvePrefs(null))
      await hydratePage.locator('.shell').waitFor()
      await hydratePage.evaluate(() => { location.hash = '#/settings?section=usage-account' })
      await hydratePage.locator('[data-settings-section="usage-account"]').waitFor()
      await hydratePage.waitForFunction(() => {
        const text = document.querySelector('[data-settings-section="usage-account"]')?.textContent || ''
        return text.includes('另一位同学') && text.includes('950 / 950 秒')
      })
      assert.equal(await hydratePage.locator('.auth-gate').count(), 0)
      assert.deepEqual(hydrateErrors, [], 'hydrate switch pageerror: ' + hydrateErrors.join(' | '))
      await hydrateContext.close()
      console.log('PASS boot logout guard and A-late-401 account B hydration retention')
    }
    // ---------- 6. Startup 401 hydration and loadSources logout preference hydration guards ----------
    {
      const account = (userId) => ({ user_id: userId, display_name: '账号甲', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false })
      const c1 = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' }); await c1.addInitScript(({ authBase, token, userId }) => {
        localStorage.setItem('lumina_bearer_token', token); localStorage.setItem('lumina.auth.baseUrl', authBase)
        const listeners = new Set(); let releasePrefs; const prefsGate = new Promise(r => { releasePrefs = r })
        window.__resolvePrefs = releasePrefs; window.__prefsCalls = 0; window.__listeners = () => listeners.size
        window.__emit = s => { for (const l of listeners) l(s) }
        const a = { user_id: userId, display_name: '账号甲', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false }
        window.attentionDesktop = {
          authState: async () => ({ loggedIn: true, authServerUrl: '', user: a }),
          onAuthState: l => { listeners.add(l); return () => listeners.delete(l) },
          uiPrefsLoad: () => { window.__prefsCalls += 1; return prefsGate }, uiPrefsSave: async () => ({ ok: true }),
        }
      }, { authBase, token: stored.token, userId })
      let releaseMe, resolveStarted
      const started = new Promise(r => { resolveStarted = r }), meGate = new Promise(r => { releaseMe = r })
      await c1.route(url => url.origin === new URL(mainBase).origin && url.pathname === '/me', async route => {
        resolveStarted(); await meGate
        await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ detail: 'expired' }) })
      })
      const p1 = await c1.newPage(); p1.setDefaultTimeout(15000); const e1 = []; p1.on('pageerror', e => e1.push(e.message))
      await p1.goto(mainBase + '/#/learn', { waitUntil: 'domcontentloaded' }); await started
      await p1.waitForFunction(() => window.__listeners() > 0)
      await p1.evaluate((userId) => window.__emit({ loggedIn: true, authServerUrl: '', user: {
        user_id: userId, display_name: '账号甲', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false } }), userId)
      await p1.waitForFunction(() => window.__prefsCalls === 1); releaseMe()
      await p1.locator('.auth-gate').waitFor(); await p1.evaluate(() => window.__resolvePrefs({ version: 1, settings: { defaultSpace: 'today' } }))
      await p1.waitForTimeout(350)
      assert.equal(await p1.locator('.auth-gate').count(), 1); assert.equal(await p1.locator('.shell').count(), 0)
      assert.deepEqual(e1, [], '401 hydrate pageerror: ' + e1.join(' | ')); await c1.close()
      const c2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' }); await c2.addInitScript(({ authBase, token, userId }) => {
        localStorage.setItem('lumina_bearer_token', token); localStorage.setItem('lumina.auth.baseUrl', authBase)
        const listeners = new Set(); window.__prefsCalls = 0; window.__prefsUser = ''
        window.__emit = s => { for (const l of listeners) l(s) }
        const a = { user_id: userId, display_name: '账号甲', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false }
        window.attentionDesktop = {
          authState: async () => ({ loggedIn: true, authServerUrl: '', user: a }),
          authRedeem: async () => a, authLogout: async () => ({ loggedIn: false, authServerUrl: '', user: null }),
          onAuthState: l => { listeners.add(l); return () => listeners.delete(l) },
          uiPrefsLoad: u => { window.__prefsCalls += 1; window.__prefsUser = u; return Promise.resolve({ version: 1, settings: { defaultSpace: 'today' } }) },
          uiPrefsSave: async () => ({ ok: true }),
          getSettings: async () => ({ relayUrl: '', relayToken: '', hasRelayToken: false, updateUrl: '', autoCheckUpdates: false, aiMode: 'relay', customProvider: 'bailian', customBaseUrl: '', customModel: '', dataDir: '/tmp/attention', appVersion: '1.0.4', platform: 'darwin', arch: 'arm64', packaged: false }),
          saveSettings: async () => ({ ok: true, restarted: false, settings: {} }), getUpdateState: async () => ({ phase: 'idle', currentVersion: '1.0.4' }), onUpdateState: () => () => {},
        }
      }, { authBase, token: stored.token, userId })
      let releaseSources, resolveSources
      const sourcesStarted = new Promise(r => { resolveSources = r }), sourcesGate = new Promise(r => { releaseSources = r })
      await c2.route(url => url.origin === new URL(mainBase).origin && (url.pathname === '/me' || url.pathname === '/v3/sources'), async route => {
        if (route.request().url().includes('/v3/sources')) { resolveSources(); await sourcesGate }
        const response = await route.fetch(), data = await response.json()
        if (route.request().url().includes('/me')) Object.assign(data, { voice_limit_sec: 700, voice_used_sec: 700 })
        await route.fulfill({ response, json: data })
      })
      const p2 = await c2.newPage(); p2.setDefaultTimeout(15000); const e2 = []; p2.on('pageerror', e => e2.push(e.message))
      await p2.goto(mainBase + '/#/learn', { waitUntil: 'domcontentloaded' }); await sourcesStarted
      await p2.evaluate(() => window.__emit({ loggedIn: false, authServerUrl: '', user: null })); await p2.locator('.auth-gate').waitFor(); releaseSources()
      await p2.waitForTimeout(350)
      assert.equal(await p2.evaluate(() => window.__prefsCalls), 0, 'logout during loadSources must skip preference hydration'); assert.equal(await p2.locator('.auth-gate').count(), 1)
      await p2.evaluate((userId) => window.__emit({ loggedIn: true, authServerUrl: '', user: {
        user_id: userId, display_name: '账号甲', role: 'user', plan: 'free', plan_until: null, is_test: false, ai_unlimited: false } }), userId)
      await p2.locator('.shell').waitFor(); await p2.locator('.auth-gate').waitFor({ state: 'detached' })
      await p2.waitForFunction((userId) => {
        const raw = localStorage.getItem('attention.settings.v1:' + userId)
        return window.__prefsCalls === 1 && window.__prefsUser === userId && raw && JSON.parse(raw).defaultSpace === 'today'
      }, userId)
      assert.deepEqual(e2, [], 'loadSources logout pageerror: ' + e2.join(' | ')); await c2.close()
      console.log('PASS startup 401 hydration guard and loadSources logout preference reload')
    }
    console.log('PASS v105 invite-only password auth + unlimited AI UI + 3 screenshots + 390px zero-overflow')
  } finally {
    await browser?.close().catch(() => {})
    await app?.stop().catch(() => {})
    await auth?.stop().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
}
await main()
