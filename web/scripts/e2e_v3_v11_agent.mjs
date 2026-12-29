// Wave-2 Lane-A production Chrome E2E: agent streaming on #/index and Vibe with real engine + sidecar.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { root } from './e2e_host.mjs'

const runDir = join(root, '.orch/runs/run-attention-v11-wave2')
const shots = join(runDir, 'screenshots')
const python = join(root, '.venv/bin/python')
const platformDir = `${process.platform}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
const agentBin = join(root, 'dist/attention-agent', platformDir,
  process.platform === 'win32' ? 'attention-agent.exe' : 'attention-agent')
const agentRg = join(root, 'dist/attention-agent', platformDir, process.platform === 'win32' ? 'rg.exe' : 'rg')
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

function issue(secret, sub, extra = {}) {
  const signed = [encode({ alg: 'HS256', typ: 'JWT' }),
    encode({ sub, exp: Math.floor(Date.now() / 1000) + 3600, ...extra })].join('.')
  return signed + '.' + createHmac('sha256', secret).update(signed).digest('base64url')
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function userFor(plan = 'pro', until = '2030-01-01T00:00:00Z') {
  return { user_id: 'u_e2e', username: 'e2e', email: 'e2e@attention.app', phone: null,
    display_name: 'E2E 学员', role: 'user', is_test: true, plan,
    plan_until: plan === 'pro' ? until : null, ai_unlimited: false }
}

const SVG = '<svg viewBox="0 0 120 60"><rect x="4" y="4" width="112" height="52" rx="8" ' +
  'fill="var(--accent-soft)"/><text x="60" y="34" text-anchor="middle" font-size="14">光路图解</text></svg>'

async function main() {
  await mkdir(shots, { recursive: true })
  const dir = await mkdtemp(join(tmpdir(), 'lumina-v11-agent-'))
  const secret = randomBytes(36).toString('hex')
  const folder = join(dir, '我的资料')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, '物理.md'), '# 物理\n折射定律描述光路与折射角。\n', 'utf8')
  const center = {
    accounts: { 'local-token': userFor(), 'token-upstream': userFor() },
    meHits: 0, calls: [], gate: null, slow: false, afterGate: null,
  }
  let releaseGate = null
  center.armGate = (predicate) => {
    center.gate = { predicate, promise: new Promise((resolve) => { releaseGate = resolve }) }
  }
  center.releaseGate = () => {
    const gate = center.gate
    center.gate = null
    releaseGate?.()
    return gate
  }
  const model = createServer(async (req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      Vary: 'Origin',
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors)
      res.end()
      return
    }
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '')
    const body = raw ? JSON.parse(raw) : null
    if (req.url === '/auth/me') {
      center.meHits += 1
      const user = center.accounts[token]
      res.writeHead(user ? 200 : 401, { 'Content-Type': 'application/json', ...cors })
      res.end(JSON.stringify(user ? { user } : { detail: 'unauthorized' }))
      return
    }
    if (req.url === '/relay/capabilities') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ chat_models: [{ id: 'qwen-e2e' }] }))
      return
    }
    if (req.url === '/relay/compatible-mode/v1/chat/completions' && body) {
      center.calls.push({ token, body })
      await answer(body, res)
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const centerOrigin = `http://127.0.0.1:${model.address().port}`

  function send(res, obj) {
    if (res.writableEnded || res.destroyed) return
    res.write('data: ' + JSON.stringify(obj) + '\n\n')
  }
  function toolCall(res, id, name, args) {
    const cut = Math.max(1, Math.floor(args.length / 2))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    send(res, { choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function',
      function: { name, arguments: args.slice(0, cut) } }] } }] })
    send(res, { choices: [{ delta: { tool_calls: [{ index: 0,
      function: { arguments: args.slice(cut) } }] } }] })
    send(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
    res.end('data: [DONE]\n\n')
  }
  function textFrames(text) {
    const frames = []
    for (let i = 0; i < text.length; i += Math.max(6, Math.ceil(text.length / 3))) {
      frames.push(text.slice(i, i + Math.max(6, Math.ceil(text.length / 3))))
    }
    return frames.length ? frames : ['']
  }
  async function answer(body, res) {
    const messages = body.messages ?? []
    const tools = Array.isArray(body.tools) ? body.tools.map((tool) => tool.function?.name) : []
    const prompt = messages.find((msg) => msg.role === 'user' && typeof msg.content === 'string')?.content ?? ''
    const toolMsgs = messages.filter((msg) => msg.role === 'tool')
    const roots = [...prompt.matchAll(/^- (upload\d+|folder\d+)（/gm)].map((match) => match[1])
    if (tools.includes('Glob') && roots.length && toolMsgs.length === 0) {
      return toolCall(res, 'call_glob', 'Glob', JSON.stringify({ pattern: '**/*', path: roots[0] }))
    }
    if (tools.includes('Read') && roots.length && toolMsgs.length === 1) {
      const file = String(toolMsgs[0].content ?? '').split('\n').find((line) => line.includes('/'))
      if (file) return toolCall(res, 'call_read', 'Read', JSON.stringify({ file_path: file.trim() }))
    }
    if (center.gate && center.gate.predicate(body, prompt, toolMsgs)) {
      await center.gate.promise
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    let reply
    const serial = center.calls.length
    if (prompt.includes('VIBE')) {
      reply = JSON.stringify({ t: 'text', md: '图解说明：折射让光路转弯。[1]' }) + '\n' +
        JSON.stringify({ t: 'view', kind: 'draw', title: '光路图解', alt: '空气进入水', svg: SVG }) + '\n'
    } else if (prompt.includes('本地资料') || toolMsgs.length >= 2) {
      reply = `已阅读本地资料并完成回答。[1]（#${serial}）`
    } else if (body.enable_search === true) {
      reply = `已结合联网结果回答。[1]（#${serial}）`
    } else {
      reply = `这是全库 AI 的综合回答。[1]（#${serial}）`
    }
    const frames = center.slow ? [reply.slice(0, Math.ceil(reply.length / 2))] : textFrames(reply)
    send(res, { choices: [{ delta: { content: frames[0] } }] })
    if (center.chunkGate) {
      const gate = center.chunkGate
      center.chunkGate = null
      await gate.promise
    }
    if (center.slow) {
      await sleep(4000)
      if (!res.writableEnded && !res.destroyed) {
        send(res, { choices: [{ delta: { content: reply.slice(Math.ceil(reply.length / 2)) } }] })
      }
    } else {
      for (const frame of frames.slice(1)) {
        await sleep(180)
        send(res, { choices: [{ delta: { content: frame } }] })
      }
    }
    send(res, { choices: [{ delta: {}, finish_reason: 'stop' }] })
    res.end('data: [DONE]\n\n')
  }

  const cleanEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(LUMINA_|OPENAI_|LIVEKIT_|BAILIAN_|DASHSCOPE_|PG|ATTENTION_)|proxy/i.test(key)))
  const env = {
    ...cleanEnv,
    LUMINA_DB: join(dir, 'lumina.sqlite3'),
    LUMINA_LIBRARY_DIR: join(dir, 'library'),
    LUMINA_STATIC_DIR: join(root, 'web/dist'),
    LUMINA_JWT_SECRET: secret,
    ATTENTION_AGENT_CONTROL_SECRET: secret,
    ATTENTION_AGENT_UPSTREAM_URL: centerOrigin,
    ATTENTION_AGENT_UPSTREAM_TOKEN: 'token-upstream',
    ATTENTION_AGENT_BIN: agentBin,
    ATTENTION_AGENT_RG: agentRg,
    ATTENTION_RELAY_URL: centerOrigin,
    ATTENTION_RELAY_TOKEN: 'token-browser',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  }
  const child = spawn(python, ['-m', 'uvicorn', 'lumina.app:app', '--host', '127.0.0.1', '--port', '0',
    '--no-use-colors', '--no-access-log'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] })
  let log = ''
  let browser
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Uvicorn timeout\n' + log)), 30000)
      child.stderr.on('data', (chunk) => {
        log = (log + chunk).slice(-6000)
        const url = log.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
        if (url) { clearTimeout(timer); resolve(url) }
      })
      child.once('exit', () => { clearTimeout(timer); reject(Error(log)) })
      child.once('error', reject)
    })
    const localToken = issue(secret, 'u_e2e')
    center.accounts[localToken] = userFor()
    const controlToken = issue(secret, 'u_e2e', { scope: 'agent_control' })
    async function api(path, body, method = body === undefined ? 'GET' : 'POST', token = localToken) {
      const response = await fetch(base + path, {
        method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      if (!response.ok) throw Error(`${method} ${path} -> ${response.status} ${await response.text().catch(() => '')}`)
      return response.json()
    }
    await api('/sources', { kind: 'markdown', title: '光学讲义',
      text: '折射定律描述了入射角与折射角的关系，光路在介质界面发生偏折。' })
    const grant = await api('/v3/agent/grants', { path: folder }, 'POST', controlToken)
    assert.equal(grant.label, '我的资料')
    console.log('Agent E2E server', base, 'center', centerOrigin, 'grant', grant.grant_id)

    browser = await chromium.launch({ channel: 'chrome', headless: true,
      args: ['--enable-unsafe-swiftshader'] })
    console.log('Chrome', browser.version())
    const marker = { user: { ...userFor(), is_test: true }, server: centerOrigin }
    async function makePage({ theme = 'light' } = {}) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: theme })
      await context.addInitScript(({ token, theme, marker }) => {
        localStorage.setItem('lumina_bearer_token', token)
        localStorage.setItem('lumina.theme', theme)
        localStorage.setItem('lumina.auth.session', JSON.stringify(marker))
      }, { token: localToken, theme, marker })
      const page = await context.newPage()
      page.setDefaultTimeout(15000)
      const errors = { page: [], console: [] }
      page.on('pageerror', (error) => errors.page.push(error.message))
      page.on('console', (msg) => {
        if (msg.type() === 'error' && !/^Failed to load resource:/.test(msg.text())) errors.console.push(msg.text())
      })
      return { context, page, errors }
    }
    const mode = (page, key) => page.locator(`.prompt-agent-sources__mode[data-mode="${key}"]`).click()
    const askIndex = async (page, question) => {
      await page.locator('textarea.search-input').fill(question)
      const ask = page.locator('.index-ai').getByRole('button', { name: '让 AI 综合回答' })
      await ask.waitFor()
      await ask.click()
    }
    const waitDone = (page, text) => page.locator('.index-ai-text').filter({ hasText: text }).waitFor()

    // ---------- 1. Library streaming on #/index ----------
    const light = await makePage()
    const page = light.page
    await page.goto(base + '/#/index', { waitUntil: 'networkidle' })
    await page.locator('[data-testid="prompt-agent-sources"]').waitFor()
    assert.equal(await page.locator('.prompt-agent-sources__mode[data-mode="library"]').getAttribute('aria-pressed'), 'true')
    assert.equal(await page.locator('.prompt-agent-sources__mode[data-mode="folder"]').count(), 0,
      'web renders no local-folder entry')
    assert.equal(await page.locator('.prompt-bar__pick').count() > 0, true)
    assert.equal(await page.locator('.prompt-bar__send').count(), 1)
    const callsBefore = center.calls.length
    let releaseChunk
    center.chunkGate = { promise: new Promise((resolve) => { releaseChunk = resolve }) }
    const askResponse = page.waitForResponse((res) => res.url().endsWith('/v3/agent/ask/stream') && res.request().method() === 'POST')
    await askIndex(page, '折射定律是什么')
    const ask = await askResponse
    assert.equal(ask.status(), 200)
    const firstBody = ask.request().postDataJSON()
    assert.equal(firstBody.question, '折射定律是什么')
    assert.equal(firstBody.source, 'library')
    assert.equal(firstBody.web_search, false)
    assert.equal(firstBody.scope, 'all')
    assert.equal(firstBody.effort, 1)
    assert.ok(typeof firstBody.model === 'string' && firstBody.model !== 'local')
    await page.locator('.index-ai-text').filter({ hasText: '这是全库 AI' }).waitFor()
    await page.locator('.lattice-loader[data-status="working"]').waitFor()
    releaseChunk()
    await waitDone(page, '这是全库 AI 的综合回答。[1]（#1）')
    await page.locator('.lattice-loader[data-status="done"]').waitFor()
    await page.locator('.index-ai-sources summary').click()
    const sourceText = await page.locator('.index-ai-sources').innerText()
    assert.match(sourceText, /光学讲义|折射定律/)
    const libCall = center.calls.at(-1)
    assert.equal(libCall.body.model, 'qwen-e2e')
    assert.equal(libCall.body.enable_search, undefined)
    assert.equal(libCall.token, 'token-upstream')
    assert.ok(center.meHits > 0 && center.calls.length > callsBefore)
    console.log('PASS #/index library agent streaming, status/delta, citations and real auth/me')

    // ---------- 2. Uploaded file + tool statuses + file citation ----------
    await mode(page, 'upload')
    await page.locator('[data-testid="agent-upload-input"]').setInputFiles({
      name: '笔记.md', mimeType: 'text/markdown', buffer: Buffer.from('# 笔记\n折射定律描述光路。\n'),
    })
    await page.locator('[data-testid="agent-upload-chip"]').filter({ hasText: '笔记.md' }).waitFor()
    center.armGate((body, prompt, toolMsgs) => toolMsgs.length >= 2)
    await askIndex(page, '本地资料里的折射定律')
    await page.locator('.lattice-loader__text[data-active]')
      .filter({ hasText: '正在读取 笔记.md…' }).waitFor()
    center.releaseGate()
    await waitDone(page, '已阅读本地资料并完成回答。[1]（#4）')
    await page.locator('.index-ai-sources summary').click()
    assert.match(await page.locator('.index-ai-sources').innerText(), /笔记\.md/)
    assert.equal((await page.locator('body').innerText()).includes(dir), false, 'absolute path must stay hidden')
    const uploadFrames = center.calls.slice(-3).map((call) => call.body.tools?.map((tool) => tool.function?.name))
    assert.ok(uploadFrames[0].includes('Glob') && uploadFrames.some((names) => names?.includes('Read')))
    console.log('PASS upload source runs Glob -> Read -> tool_result with status, citation and no path leak')

    // ---------- 3. Local folder via native IPC mock grant ----------
    await page.evaluate(({ grantId, label }) => {
      window.__picked = 0
      window.attentionDesktop = {
        agentPickDirectory: async () => { window.__picked += 1; return { grantId, label } },
      }
      window.dispatchEvent(new Event('resize'))
    }, { grantId: grant.grant_id, label: grant.label })
    await page.locator('textarea.search-input').fill(' ')
    await page.locator('.prompt-agent-sources__mode[data-mode="folder"]').click()
    await page.locator('[data-testid="agent-grant-chip"]').filter({ hasText: '我的资料' }).waitFor()
    assert.equal(await page.evaluate(() => window.__picked), 1)
    await askIndex(page, '看看我的本地物理资料')
    await waitDone(page, '已阅读本地资料并完成回答。[1]（#7）')
    await page.locator('.index-ai-sources summary').click()
    assert.match(await page.locator('.index-ai-sources').innerText(), /物理\.md/)
    assert.equal((await page.locator('body').innerText()).includes(folder), false)
    await page.locator('.index-ai').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(shots, 'index-agent-prompt-sources.png'), animations: 'disabled' })
    console.log('PASS desktop folder grant mock IPC, folder file citation and screenshot')

    // ---------- 4. Web search toggle ----------
    await mode(page, 'library')
    await page.locator('[data-testid="agent-web-search"]').click()
    assert.equal(await page.locator('[data-testid="agent-web-search"]').getAttribute('aria-pressed'), 'true')
    await askIndex(page, '联网查折射定律的新进展')
    await waitDone(page, '已结合联网结果回答。[1]（#8）')
    assert.equal(center.calls.at(-1).body.enable_search, true)
    await page.locator('[data-testid="agent-web-search"]').click()
    assert.equal(await page.locator('[data-testid="agent-web-search"]').getAttribute('aria-pressed'), 'false')
    await askIndex(page, '折射定律再回答')
    await waitDone(page, '这是全库 AI 的综合回答。[1]（#9）')
    assert.equal(center.calls.at(-1).body.enable_search, undefined)
    console.log('PASS web search toggle maps enable_search true/false')

    // ---------- 4b. Library fallback on 503 / agent_unavailable ----------
    const fallbackRequests = []
    await page.route('**/v3/agent/ask/stream', async (route) => {
      const body = route.request().postDataJSON()
      if (body?.question?.includes('回退验证')) {
        if (body.question.includes('SSE')) {
          return route.fulfill({
            status: 200, contentType: 'text/event-stream',
            body: 'event: meta\ndata: {"mode":"model","model":"qwen-test","citations":[]}\n\n' +
              'event: error\ndata: {"detail":"agent_unavailable"}\n\n',
          })
        }
        return route.fulfill({ status: 503, contentType: 'application/json',
          body: JSON.stringify({ detail: 'agent_unavailable' }) })
      }
      return route.continue()
    })
    await page.route('**/v3/search/ask', async (route) => {
      const body = route.request().postDataJSON()
      if (body?.query?.includes('回退验证')) {
        fallbackRequests.push(body)
        const sse = body.query.includes('SSE')
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({
            answer: sse ? '回退SSE答案 [1]' : '回退答案 [1]', mode: 'model', provider: 'bailian',
            model: 'qwen3.8-flash', hits: [],
            citations: [{ index: 1, title: '回退来源', snippet: '回退片段', channel: 'document',
              target: { doc_id: 'doc_1', offset: 0 } }],
          }),
        })
      }
      return route.continue()
    })
    await askIndex(page, '回退验证 折射定律')
    await waitDone(page, '回退答案 [1]')
    assert.equal(fallbackRequests.length, 1)
    assert.match(fallbackRequests[0].query, /回退验证/)
    await askIndex(page, '回退验证SSE 折射定律')
    await waitDone(page, '回退SSE答案 [1]')
    assert.equal(fallbackRequests.length, 2)
    await page.locator('[data-testid="agent-web-search"]').click()
    assert.equal(await page.locator('[data-testid="agent-web-search"]').getAttribute('aria-pressed'), 'true')
    await askIndex(page, '回退验证联网 折射定律')
    await page.locator('.index-ai [role="alert"]').filter({ hasText: '暂时无法生成回答' }).waitFor()
    assert.equal(fallbackRequests.length, 2, 'web_search=true must not fall back to ai.ask')
    await page.locator('[data-testid="agent-web-search"]').click()
    console.log('PASS library 503/agent_unavailable fallback to ai.ask; web_search never falls back')

    // ---------- 5. Stop cancels the active stream ----------
    center.slow = true
    await askIndex(page, '停止测试 折射定律')
    await page.locator('.index-ai-text').filter({ hasText: '这是全库 AI' }).waitFor()
    await page.locator('.prompt-bar__send').click()
    await page.locator('.index-ai .lattice-loader').waitFor({ state: 'detached' })
    await page.locator('.index-ai').getByRole('button', { name: '让 AI 综合回答' }).waitFor()
    center.slow = false
    console.log('PASS stop aborts active agent stream and clears loader')

    // ---------- 6. Membership error from live /auth/me -> modal ----------
    const fallbackBeforeMembership = fallbackRequests.length
    center.accounts['token-upstream'] = userFor('free')
    await askIndex(page, '折射定律会员拦截')
    await page.locator('[data-testid="membership-modal"]').waitFor()
    assert.match(await page.locator('[data-testid="membership-modal"]').innerText(), /会员/)
    assert.equal(fallbackRequests.length, fallbackBeforeMembership, '402 must never fall back to ai.ask')
    await page.locator('.membership-close').click()
    await page.locator('[data-testid="membership-modal"]').waitFor({ state: 'detached' })
    center.accounts['token-upstream'] = userFor()
    await page.locator('textarea.search-input').fill('')
    const pageErrors = await light.errors.page
    const consoleErrors = await light.errors.console
    assert.deepEqual(pageErrors, [], 'pageerror: ' + pageErrors.join(' | '))
    assert.deepEqual(consoleErrors, [], 'console error: ' + consoleErrors.join(' | '))
    await light.context.close()
    console.log('PASS 402 membership interception and zero pageerror/console error')

    // ---------- 7. Vibe dark workspace reuses the same source accessory ----------
    const dark = await makePage({ theme: 'dark' })
    const dpage = dark.page
    await dpage.goto(base + '/#/index', { waitUntil: 'networkidle' })
    await dpage.locator('[data-testid="prompt-agent-sources"]').waitFor()
    await mode(dpage, 'upload')
    await dpage.locator('[data-testid="agent-upload-input"]').setInputFiles({
      name: '光路.md', mimeType: 'text/markdown', buffer: Buffer.from('# 光路\n折射定律与光路图解。\n'),
    })
    await dpage.locator('[data-testid="agent-upload-chip"]').filter({ hasText: '光路.md' }).waitFor()
    await dpage.locator('textarea.search-input').fill('VIBE 请用图解解释折射定律')
    await dpage.locator('textarea.search-input').press('Enter')
    await dpage.waitForURL(base + '/#/index?topic=*')
    await dpage.locator('.vibe-qa').waitFor()
    await dpage.locator('.vibe-qa svg').first().waitFor()
    assert.equal(await dpage.locator('.vibe-prompt [data-testid="prompt-agent-sources"]').count(), 1)
    await dpage.locator('.vibe-prompt [data-testid="agent-upload-chip"]').filter({ hasText: '光路.md' }).waitFor()
    assert.match(await dpage.locator('.vibe-qa').innerText(), /图解说明/)
    assert.equal(await dpage.locator('html').getAttribute('data-theme'), 'dark')
    await dpage.evaluate(() => window.scrollTo(0, 0))
    await dpage.screenshot({ path: join(shots, 'vibe-agent-sources-dark.png'), animations: 'disabled' })
    assert.deepEqual(dark.errors.page, [], 'vibe pageerror: ' + dark.errors.page.join(' | '))
    assert.deepEqual(dark.errors.console, [], 'vibe console error: ' + dark.errors.console.join(' | '))
    await dark.context.close()
    console.log('PASS Vibe dark agent run preserves source state across topic transition + screenshot')

    assert.doesNotMatch(log, /Traceback/)
    console.log('PASS e2e_v3_v11_agent: 0 pageerror, 0 console error')
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (!child.killed) {
      child.kill('SIGTERM')
      await Promise.race([once(child, 'exit'), sleep(3000)])
    }
    model.close()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
