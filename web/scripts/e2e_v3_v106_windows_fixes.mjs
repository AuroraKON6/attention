// Real production Chrome + JWT + SQLite. Controls only the external model peer.
// Covers: Vibe stream survives view switches, PDF marquee transparency and temporary
// Ask-AI highlight cleanup, note screenshot lightbox, and zero page/console errors.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v106-win-fixes/screenshots')
await mkdir(shots, { recursive: true })

const question = '慢流式问答测试'
const first = '第一段：沿负梯度方向可以降低损失函数。'
const second = '第二段：学习率决定每一步迈多远。'
let releaseVibe
let released = false
let firstSent
const firstReady = new Promise(resolve => { firstSent = resolve })
let vibeClosed = false
const logoutQuestion = '登出中止流测试'
const logoutFirst = '登出前第一段。'
const switchQuestion = '切号中止流测试'
const switchFirst = '切号前第一段。'
let logoutFirstSent
const logoutReady = new Promise(resolve => { logoutFirstSent = resolve })
let switchFirstSent
const switchReady = new Promise(resolve => { switchFirstSent = resolve })
let logoutClosed = false
let switchClosed = false
async function waitUntil(check, message, timeout = 4000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail(message)
}

async function peer(path, body, res, calls) {
  const { messages, stream } = body
  const system = messages[0]?.content ?? ''
  if (!stream) {
    const content = system.includes('学习助手')
      ? JSON.stringify(['这份讲义的核心公式是什么？', '学习率如何影响收敛？', '为什么每一步都要重算梯度？'])
      : JSON.stringify({ concepts: [{ title: '梯度下降', summary: '沿负梯度迭代更新参数。', tags: ['优化'] }] })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  }
  calls.push({ path, stream, system })
  const material = JSON.parse(messages.at(-1).content.split('\n')[1])
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const send = content => res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
  const block = obj => {
    const line = JSON.stringify(obj) + '\n'
    send(line.slice(0, 17))
    send(line.slice(17))
  }
  if (material.question === question) {
    block({ t: 'text', md: first })
    firstSent()
    await new Promise(resolve => {
      releaseVibe = () => { released = true; resolve() }
      res.once('close', () => { if (!released) vibeClosed = true; resolve() })
    })
    if (vibeClosed || res.destroyed) return
    block({ t: 'text', md: second })
    block({ t: 'meta', title: '慢流式主题', scope: '测试范围', starters: ['继续追问'] })
    return res.end('data: [DONE]\n\n')
  }
  if (material.question === logoutQuestion) {
    block({ t: 'text', md: logoutFirst })
    logoutFirstSent()
    await new Promise(resolve => res.once('close', () => { logoutClosed = true; resolve() }))
    return
  }
  if (material.question === switchQuestion) {
    block({ t: 'text', md: switchFirst })
    switchFirstSent()
    await new Promise(resolve => res.once('close', () => { switchClosed = true; resolve() }))
    return
  }
  block({ t: 'text', md: '普通回答。' })
  res.end('data: [DONE]\n\n')
}

function openPage(browser, base, token) {
  const errors = []
  return browser.newContext({
    viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN',
    storageState: { cookies: [], origins: [{ origin: base, localStorage: [{ name: 'lumina_bearer_token', value: token }] }] },
  }).then(async context => {
    const page = await context.newPage()
    page.setDefaultTimeout(18000)
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
    page.on('response', r => { if (r.status() >= 400) errors.push(`${new URL(r.url()).pathname} ${r.status()}`) })
    return { context, page, errors }
  })
}

async function openDesktopSession(browser, base, token) {
  const errors = []
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN',
    storageState: { cookies: [], origins: [{ origin: base, localStorage: [{ name: 'lumina_bearer_token', value: token }] }] },
  })
  const page = await context.newPage()
  page.setDefaultTimeout(18000)
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
  page.on('response', r => { if (r.status() >= 400) errors.push(`${new URL(r.url()).pathname} ${r.status()}`) })
  await page.route('**/auth/config', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      auth_required: true, channels: ['email', 'phone'], dev_otp: false,
      smtp_configured: false, sms_configured: false, password_login_enabled: true,
      otp_login_enabled: true, allow_self_register: true, test_accounts: [],
    }),
  }))
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__emitAuth = state => { listeners.forEach(listener => listener(state)) }
    window.attentionDesktop = {
      authLogout: async () => ({ loggedIn: false, user: null }),
      onAuthState: listener => { listeners.add(listener); return () => listeners.delete(listener) },
      uiPrefsLoad: async () => null,
      uiPrefsSave: async () => ({ ok: true }),
      getUpdateState: async () => ({ phase: 'idle', currentVersion: '1.0.5' }),
      onUpdateState: () => () => {},
      getSettings: async () => ({}),
      saveSettings: async () => ({ ok: true }),
      setTitleBarTheme: async () => {},
    }
  })
  return { context, page, errors }
}

await withServer(async host => {
  const { browser, base, token, read, api, pdfFile } = host
  const noteDoc = await api('/v3/documents', {
    kind: 'note', title: 'v106 验收笔记', markdown: '# v106 验收笔记\n\n用来验证笔记裁图灯箱与 PDF 框选。',
  }, 'POST', 'unified')
  console.log('Created note', noteDoc.id)

  // ---------- 1. Vibe streaming survives switching to #/today and back ----------
  {
    const { context, page, errors } = await openPage(browser, base, token)
    await page.goto(base + '/#/index')
    const box = page.locator('textarea.search-input')
    await box.waitFor()
    await box.fill(question)
    await box.press('Enter')
    await page.waitForURL(u => u.hash.includes('topic='))
    await firstReady
    const pendingText = page.locator('.vibe-pending .vibe-prose').filter({ hasText: first })
    await pendingText.waitFor()
    console.log('PASS Vibe stream is rendering while still open')

    await page.locator('.rail').getByRole('button', { name: '今日 · 学习计划', exact: true }).click()
    await page.locator('.study-page').waitFor()
    await page.waitForTimeout(350)
    assert.equal(vibeClosed, false, 'leaving the view must not abort the Vibe SSE request')

    await page.locator('.rail').getByRole('button', { name: '全库 AI · 全库检索 (⌘ K)', exact: true }).click()
    await page.locator('.vibe-topic-open').first().waitFor()
    await page.locator('.vibe-topic-open').first().click()
    await page.waitForURL(u => u.hash.includes('topic='))
    await page.locator('.vibe-pending').waitFor()
    assert.ok((await page.locator('.vibe-pending').innerText()).includes(first), 'pending stream must resume in full')
    assert.doesNotMatch(await page.locator('body').innerText(), /这段回答中断了/, 'stream must not be marked interrupted')

    releaseVibe()
    await page.locator('.vibe-pending').waitFor({ state: 'detached' })
    const answer = page.locator('.vibe-qa .vibe-prose').filter({ hasText: second })
    await answer.first().waitFor()
    const bodyText = await page.locator('body').innerText()
    assert.ok(bodyText.includes(first) && bodyText.includes(second), 'both paragraphs must finish after returning')
    assert.doesNotMatch(bodyText, /这段回答中断了/)
    const topicId = new URLSearchParams(page.url().split('?').at(-1)).get('topic')
    const topic = (await read('/v3/vibe/topics/' + topicId)).topic
    assert.equal(topic.qas.length, 1)
    assert.equal(topic.qas[0].interrupted, false)
    assert.equal(vibeClosed, false)
    assert.deepEqual(errors, [])
    await context.close()
    console.log('PASS Vibe stream continues across #/today and restores complete answer without interruption')
  }

  // ---------- 2. PDF marquee transparency, Ask-AI temp highlight cleanup, note lightbox ----------
  {
    const { context, page, errors } = await openPage(browser, base, token)
    await page.goto(base + '/#/learn?doc=' + noteDoc.id)
    await page.locator('.cm-content').waitFor()
    await page.locator('.library-sources [aria-label="添加资料"]').click()
    await page.locator('.reader-import').waitFor()
    await page.getByRole('button', { name: 'PDF', exact: true }).click()
    await page.locator('.reader-import input[type=file]').setInputFiles(pdfFile)
    const created = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/v3/sources')
    await page.getByRole('button', { name: '导入', exact: true }).click()
    const pdf = await (await created).json()
    assert.equal(pdf.kind, 'pdf')
    await page.waitForURL(u => u.hash.includes(pdf.source_id))
    await page.locator('.page-number').fill('18')
    await page.locator('.page-number').press('Enter')
    await page.locator('[data-page="18"][aria-busy=false]').waitFor()
    const formula = page.locator('[data-page="18"] .textLayer span').filter({ hasText: 'T = 2 RTT' }).first()
    await formula.waitFor()
    const box = await formula.boundingBox()
    const pageBox = await page.locator('[data-page="18"]').boundingBox()

    const drag = async () => {
      await page.mouse.move(box.x - 8, box.y - 8)
      await page.mouse.down()
      await page.mouse.move(pageBox.x + pageBox.width - 24, Math.min(pageBox.y + pageBox.height - 24, box.y + 132), { steps: 6 })
    }

    await page.getByRole('button', { name: '框选公式/图表', exact: true }).click()
    await drag()
    const marquee = await page.locator('.pdf-box span').evaluate(el => {
      const style = getComputedStyle(el)
      const parts = style.backgroundColor.match(/rgba?\(([^)]+)\)/)?.[1].split(',').map(Number) ?? []
      return {
        background: style.backgroundColor,
        alpha: parts.length === 4 ? parts[3] : 1,
        borderStyle: style.borderTopStyle,
      }
    })
    assert.ok(marquee.alpha <= 0.2, `marquee must be translucent, got ${JSON.stringify(marquee)}`)
    assert.equal(marquee.borderStyle, 'dashed')
    await page.screenshot({ path: join(shots, 'pdf-selection-transparent.png') })
    await page.mouse.up()
    await page.locator('img[alt="仅本地裁图预览"]').waitFor()
    await page.getByRole('button', { name: '确认并问 AI', exact: true }).click()
    await page.locator('.ask-panel').waitFor()
    assert.equal(await page.locator('[data-page="18"] .pdf-mark').count(), 0,
      'temporary Ask-AI box must not stay as a yellow PDF mark')
    await page.keyboard.press('Escape')
    await page.locator('.ask-panel').waitFor({ state: 'detached' })
    assert.equal(await page.locator('[data-page="18"] .pdf-mark').count(), 0)

    // Insert a permanent screenshot into the note for the lightbox check.
    await page.getByRole('button', { name: '框选公式/图表', exact: true }).click()
    await drag()
    await page.mouse.up()
    await page.locator('img[alt="仅本地裁图预览"]').waitFor()
    await page.getByRole('button', { name: '确认并插入当前笔记', exact: true }).click()
    const thumb = page.locator('.citation-thumb')
    await thumb.locator('img').waitFor()
    const caption = page.locator('.citation-card').filter({ hasText: '第 18 页' })
    await caption.waitFor()
    assert.ok((await caption.innerText()).includes('出处'))

    await thumb.dblclick()
    const lightbox = page.locator('.citation-lightbox')
    await lightbox.waitFor()
    await lightbox.locator('img').waitFor()
    const zoom = lightbox.locator('.citation-lightbox-zoom')
    assert.equal(await zoom.innerText(), '100%')
    await lightbox.getByRole('button', { name: '放大', exact: true }).click()
    assert.equal(await zoom.innerText(), '125%')
    await lightbox.getByRole('button', { name: '放大', exact: true }).click()
    assert.equal(await zoom.innerText(), '150%')
    await page.screenshot({ path: join(shots, 'note-image-lightbox.png') })
    await lightbox.getByRole('button', { name: '原始比例', exact: true }).click()
    assert.equal(await zoom.innerText(), '1:1')
    assert.equal(await lightbox.locator('img').evaluate(el => el.classList.contains('is-actual')), true)
    await page.keyboard.press('Escape')
    await lightbox.waitFor({ state: 'detached' })
    assert.deepEqual(errors, [])
    await context.close()
    console.log('PASS PDF translucent marquee, Ask-AI highlight cleanup, note screenshot lightbox and Esc close')
  }

  // ---------- 3. Cold-start logout aborts in-flight Vibe SSE and drops account A state ----------
  {
    const { context, page, errors } = await openDesktopSession(browser, base, token)
    await page.goto(base + '/#/index')
    const box = page.locator('textarea.search-input')
    await box.waitFor()
    await box.fill(logoutQuestion)
    await box.press('Enter')
    await page.waitForURL(u => u.hash.includes('topic='))
    const topicId = new URLSearchParams(page.url().split('?').at(-1)).get('topic')
    await logoutReady
    await page.locator('.vibe-pending .vibe-prose').filter({ hasText: logoutFirst }).waitFor()
    assert.equal(logoutClosed, false, 'Vibe SSE must still be in flight before logout')

    await page.locator('[data-account-trigger]').click()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    await page.locator('.auth-gate').waitFor()
    await waitUntil(() => logoutClosed, 'first logout must abort the in-flight Vibe SSE immediately')
    assert.equal(await page.evaluate(() => localStorage.getItem('lumina_bearer_token')), null)

    // Re-login the same account without reloading: no stale pending stream may resume.
    await page.evaluate(() => window.__emitAuth({
      loggedIn: true,
      user: { user_id: 'unified', display_name: 'Unified', role: 'user', plan: 'pro' },
    }))
    await page.locator('.shell').waitFor()
    await page.locator('.vibe-crumbs').waitFor()
    await page.waitForTimeout(500)
    assert.equal(await page.locator('.vibe-pending').count(), 0, 're-login must not resume a stale stream entry')
    const topic = (await read('/v3/vibe/topics/' + topicId)).topic
    assert.ok(!topic.qas.some(qa => qa.q === logoutQuestion && !qa.interrupted), 'logout partial answer must not complete')

    // A second slow stream as A, then switch to account B while it is pending.
    const prompt = page.locator('.vibe-prompt textarea')
    await prompt.fill(switchQuestion)
    await prompt.press('Enter')
    await switchReady
    await page.locator('.vibe-pending .vibe-prose').filter({ hasText: switchFirst }).waitFor()
    assert.equal(switchClosed, false, 'second Vibe SSE must still be in flight before switch')
    await page.evaluate(() => window.__emitAuth({
      loggedIn: true,
      user: { user_id: 'account-b', display_name: 'Account B', role: 'user', plan: 'free' },
    }))
    await waitUntil(() => switchClosed, 'switching to account B must abort account A SSE')
    await page.waitForTimeout(400)
    assert.match(await page.locator('[data-account-trigger]').getAttribute('title') ?? '', /Account B/)
    assert.equal(await page.locator('.vibe-pending').count(), 0, 'account B must not see account A pending answer')

    // Switching back to A must still have no pending entry left in the store.
    await page.evaluate(() => window.__emitAuth({
      loggedIn: true,
      user: { user_id: 'unified', display_name: 'Unified', role: 'user', plan: 'pro' },
    }))
    await page.locator('.vibe-crumbs').waitFor()
    await page.waitForTimeout(400)
    assert.equal(await page.locator('.vibe-pending').count(), 0, 'account A store entry must stay cleared')
    assert.deepEqual(errors, [])
    await context.close()
    console.log('PASS cold-start logout and account switch abort in-flight Vibe SSE and drop account A state')
  }
}, peer)
