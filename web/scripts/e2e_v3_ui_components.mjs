// Production bundle + Chrome + isolated JWT/Uvicorn for the original UI components:
// PromptBar menus, the LatticeLoader timer, WebGL2 warm-glass shimmer and dictation state.
// Model replies stay on loopback; no external requests are made.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-ui-components/screenshots')
await mkdir(shots, { recursive: true })
const question = '为什么连接复用能减少等待时间？'
const endpoint = '/v3/search/ask'
const errors = []
const button = (page, name) => page.getByRole('button', { name, exact: true })
const open = (page, name) => button(page, name).click()
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function peer(path, body, response, calls) {
  const messages = body.messages ?? []
  if (!body.stream && messages[0]?.content.includes('学习助手')) {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    return response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(['连接复用为何减少等待？', '第三次握手做了什么？', '往返时延如何影响加载？']) } }] }))
  }
  calls.push(path)
  const { excerpts } = JSON.parse(body.messages.at(-1).content.split('\n')[1])
  const ref = title => Object.keys(excerpts).find(key => excerpts[key].title === title)
  const content = [
    '连接复用让后续请求沿用已建立的连接，省去重复握手的时间。' + ref('持久连接'),
    '以同一台服务器上的两张图片为例，第二次请求可以直接发送，约节省一个往返时延。' + ref('往返时延'),
    '如果往返时延为 80 毫秒，那么少握手一次就能节省 $\\Delta t \\approx 80\\,\\mathrm{ms}$。' + ref('网络实验'),
  ].join('\n')
  await wait(1350)
  response.writeHead(200, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify({ choices: [{ message: { content } }] }))
}

async function layout(page, label, archive = false) {
  await page.evaluate(() => document.fonts.ready)
  await wait(410)
  const bad = await page.evaluate(() => {
    const selectors = 'html,body,.stage,.index-page,.index-wrap,.prompt-bar,.prompt-bar__menu,.prompt-bar__bar,' +
      '.index-toolbar,.index-ai,.hit-main,.study-page,.study-quota'
    const visible = el => el.clientWidth && !el.closest('[inert]')
    const problems = [...document.querySelectorAll(selectors)].filter(el => visible(el) && el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.className, el.scrollWidth, el.clientWidth])
    const menu = document.querySelector('.prompt-bar__menu')?.getBoundingClientRect()
    if (menu && (menu.top < 0 || menu.bottom > innerHeight)) problems.push('menu clipped')
    if (matchMedia('(pointer: coarse)').matches) {
      for (const el of document.querySelectorAll('.prompt-bar button,.study-quota button')) {
        if (visible(el) && Math.min(el.offsetHeight, el.offsetWidth) < 44) problems.push([el.className, el.offsetWidth, el.offsetHeight])
      }
    }
    return problems
  })
  assert.deepEqual(bad, [], label)
  assert.deepEqual(errors, [])
  if (archive) {
    const width = page.viewportSize().width
    for (const el of await page.locator('.study-title,.study-quota,.index-hero,.prompt-bar,.index-ai,.hits').all()) {
      const bounds = await el.boundingBox()
      assert.ok(bounds && bounds.y >= 0 && bounds.x >= -1 && bounds.x + bounds.width <= width + 1,
        label + ' clipped: ' + await el.evaluate((node) => node.className + ' ' + JSON.stringify(node.getBoundingClientRect())))
    }
  }
  if (archive) await page.screenshot({ path: join(shots, label + '.jpg'), quality: 95, caret: 'hide' })
  console.log(label, page.viewportSize().width, 'no overflow')
}

async function session({ browser, base, token }, mobile = false, theme = 'light') {
  const page = await browser.newPage({
    viewport: mobile ? { width: 375, height: 812 } : { width: 1360, height: 1080 },
    isMobile: mobile, hasTouch: mobile, locale: 'zh-CN', deviceScaleFactor: 2,
  })
  page.setDefaultTimeout(8000)
  page.on('pageerror', err => errors.push(err.message))
  page.on('websocket', () => errors.push('unexpected WS'))
  await page.addInitScript(({ token, theme }) => {
    localStorage.setItem('lumina_bearer_token', token)
    localStorage.setItem('lumina.theme', theme)
  }, { token, theme })
  return page
}

await withServer(async host => {
  const { api, base, read, calls } = host
  const post = (path, body) => api('/v3/' + path, body, 'POST', 'unified')
  for (const [title, markdown] of [
    ['持久连接', '连接复用允许后续请求沿用已建立的 TCP 连接，减少握手次数和等待时间。'],
    ['往返时延', '两张图片位于同一台服务器时，连接复用能省去第二次握手，约节省一个往返时延。'],
    ['网络实验', '实验中往返时延为 80 毫秒。采用连接复用后，第二次请求的等待时间缩短了约 80 毫秒。'],
  ]) await post('documents', { kind: 'note', title, markdown })
  const page = await session(host)
  const paths = []
  page.on('request', request => paths.push(new URL(request.url()).pathname))
  const loc = s => page.locator(s)
  const input = loc('textarea.search-input')
  const key = k => page.keyboard.press(k)
  const pick = name => page.getByRole('option', { name }).click()
  const running = loc('.lattice-loader[data-status=working]')
  const complete = loc('.lattice-loader[data-status=done]')
  const timer = loc('.lattice-loader__timer')
  await page.goto(base + '/#/learn')
  await loc('.note-empty').waitFor()
  await page.waitForLoadState('networkidle')
  assert.deepEqual(paths.filter(p => /IndexView|TodayView|PromptBar|LatticeLoader|ContextMeter/i.test(p)), [])
  const loaded = await page.evaluate(async () => {
    const urls = performance.getEntriesByType('resource').map(r => r.name).filter(p => /\.(js|css)$/.test(p))
    return (await Promise.all(urls.map(async url => /prompt-bar__|lattice-loader__|context-meter__/.test(await (await fetch(url)).text())))).some(Boolean)
  })
  assert.equal(loaded, false)
  console.log('learn cold start: no component JS or CSS or WS')
  await page.goto(base + '/#/index')
  await loc('.search-input').waitFor()
  assert.equal(await input.count(), 1, 'PromptBar textarea missing')
  await loc('.prompt-bar__pick').getByText('qwen-plus').waitFor()
  await open(page, '选择模型')
  await wait(220)
  await mkdir(join(root, '.orch/runs/run-lumina-v3-polish/screenshots'), { recursive: true })
  await page.screenshot({ path: join(root, '.orch/runs/run-lumina-v3-polish/screenshots/index-multi-models.jpg'), quality: 96, caret: 'hide' })
  await open(page, '选择模型')
  await layout(page, 'index-promptbar-light', true)
  await input.evaluate(el => el.blur())
  await key('/')
  assert.ok(await input.evaluate(el => el === document.activeElement))
  await input.fill('第一行')
  await key('Shift+Enter')
  assert.equal(await input.inputValue(), '第一行\n')
  await input.fill('多行文字\n'.repeat(6))
  assert.equal(await input.evaluate(el => el.clientHeight), 110)
  await key('Meta+k')
  assert.ok(await input.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length))
  await input.fill('')
  await open(page, '选择范围')
  await pick('仅笔记')
  assert.match(await loc('.prompt-bar__chip').textContent(), /仅笔记/)
  await loc('.prompt-bar__chip-x').click()
  assert.equal(await loc('.prompt-bar__chip').count(), 0)
  await input.fill('@')
  const firstGlow = await loc('.prompt-bar__glow').evaluate(el => el.style.top)
  await key('ArrowDown')
  assert.notEqual(await loc('.prompt-bar__glow').evaluate(el => el.style.top), firstGlow)
  await key('ArrowDown')
  await key('Tab')
  assert.match(await loc('.prompt-bar__chip').textContent(), /仅资料/)
  assert.equal(await input.inputValue(), '')
  await loc('.prompt-bar__chip-x').click()
  await input.fill('连接复用 /')
  await key('ArrowDown')
  await key('Enter')
  assert.match(await input.inputValue(), /连接复用.*易错点/)
  await input.fill('连接复用')
  await button(page, '让 AI 综合回答').waitFor()
  assert.equal(new URLSearchParams(page.url().split('#/index?')[1]).get('q'), '连接复用')
  assert.equal(calls.length, 0)
  const aiBeforeLocal = (await read('/v3/entitlements')).ai_used
  await open(page, '选择模型')
  await pick('本地提炼')
  await open(page, '让 AI 综合回答')
  await complete.waitFor()
  assert.match(await loc('.index-ai-model').innerText(), /本地提炼/)
  assert.ok(await loc('.index-ai-ref').count() > 0)
  assert.equal(paths.filter(p => p === endpoint).length, 0)
  assert.equal((await read('/v3/entitlements')).ai_used, aiBeforeLocal)
  await open(page, '选择模型')
  const offered = await page.getByRole('option').allInnerTexts()
  for (const name of ['qwen-plus', 'qwen-max', 'qwen-turbo', 'deepseek-v3', '本地提炼']) {
    assert.ok(offered.some(text => text.includes(name)), offered.join(' | '))
  }
  await pick('qwen-max')
  await open(page, '选择范围')
  await pick('仅笔记')
  await input.fill(question)
  await button(page, '让 AI 综合回答').waitFor()
  await open(page, '思考深度')
  const slider = page.getByRole('slider')
  await slider.press('Home')
  await slider.press('ArrowRight')
  assert.equal(await slider.getAttribute('aria-valuetext'), '标准')
  const track = await slider.boundingBox()
  await page.mouse.move(track.x + 30, track.y + 20)
  await page.mouse.down()
  await page.mouse.move(track.x + track.width - 8, track.y + 20, { steps: 8 })
  await page.mouse.up()
  assert.equal(await slider.getAttribute('aria-valuetext'), '极致')
  await loc('.prompt-bar[data-max] canvas[data-on]').waitFor()
  await page.waitForFunction(() => {
    const gl = document.querySelector('canvas.prompt-bar__light').getContext('webgl2')
    return !!gl?.getParameter(gl.CURRENT_PROGRAM)
  })
  await page.mouse.move(1, 1)
  await layout(page, 'index-promptbar-max-effort', true)
  await key('Escape')
  await page.evaluate(() => {
    const canvas = document.querySelector('canvas.prompt-bar__light')
    const ext = canvas.getContext('webgl2').getExtension('WEBGL_lose_context')
    canvas.addEventListener('webglcontextlost', () => setTimeout(() => ext.restoreContext(), 100), { once: true })
    ext.loseContext()
  })
  await loc('canvas.prompt-bar__light:not([data-ready])').waitFor()
  await loc('canvas.prompt-bar__light[data-ready]').waitFor()
  const power = () => loc('canvas.prompt-bar__light').evaluate(el => {
    const gl = el.getContext('webgl2')
    const program = gl.getParameter(gl.CURRENT_PROGRAM)
    return gl.getUniform(program, gl.getUniformLocation(program, 'power'))
  })
  const idle = await power()
  await key('End')
  await key('Space')
  await wait(160)
  assert.ok(await power() > idle)
  await key('Backspace')
  const request = page.waitForRequest(r => r.url().endsWith(endpoint))
  await open(page, '让 AI 综合回答')
  await loc('[data-outbound-preview]').waitFor()
  await loc('[data-outbound-confirm]').click()
  const payload = (await request).postDataJSON()
  assert.equal(payload.scope, 'document')
  assert.equal(payload.model, 'qwen-max')
  await running.waitFor()
  const tick = await timer.textContent()
  await wait(350)
  assert.notEqual(await timer.textContent(), tick)
  await complete.waitFor()
  const frozen = await timer.textContent()
  assert.ok(parseFloat(frozen) >= 1.3)
  await loc('.index-ai-text .katex').first().waitFor()
  assert.match(await loc('.index-ai-model').innerText(), /qwen-max/)
  assert.equal(await loc('.index-ai-ref').count(), 3)
  await layout(page, 'index-lattice-loader', true)
  assert.equal(await timer.textContent(), frozen)
  const failed = page.waitForEvent('requestfailed', r => r.url().endsWith(endpoint))
  await input.fill(question + ' ')
  await open(page, '让 AI 综合回答')
  await loc('[data-outbound-preview]').waitFor()
  await loc('[data-outbound-confirm]').click()
  await running.waitFor()
  await wait(320)
  assert.match(await loc('.prompt-bar__glyph path').getAttribute('d'), /18\.00 18\.00/)
  await open(page, '停止')
  assert.match((await failed).failure().errorText, /ABORTED/)
  await button(page, '发送').waitFor()
  await wait(1450)
  assert.equal(await loc('.lattice-loader').count(), 0, 'late answer after abort')
  await page.route('**' + endpoint, route => route.fulfill({ status: 429, json: { detail: 'ai_quota' } }), { times: 1 })
  await open(page, '让 AI 综合回答')
  await loc('[data-outbound-preview]').waitFor()
  await loc('[data-outbound-confirm]').click()
  await loc('.lattice-loader[data-status=error]').waitFor()
  assert.match(await loc('.index-ai [role=alert]').innerText(), /额度已达上限|次数已用完/)
  await open(page, '重试')
  await loc('[data-outbound-preview]').waitFor()
  await loc('[data-outbound-confirm]').click()
  await complete.waitFor()
  await open(page, '切换到深色')
  await page.mouse.move(1, 1)
  await layout(page, 'index-promptbar-dark', true)
  const glass = await loc('canvas.prompt-bar__light').elementHandle()
  await page.goto(base + '/#/today')
  await loc('.study-quota').waitFor()
  assert.equal(await glass.evaluate(el => el.getContext('webgl2').getParameter(WebGL2RenderingContext.CURRENT_PROGRAM)), null)
  assert.equal(await page.locator('.context-meter').count(), 0, 'Today keeps the standalone ContextMeter unmounted')
  await page.close()

  for (const theme of ['light', 'dark']) {
    const phone = await session(host, true, theme)
    await phone.emulateMedia({ reducedMotion: 'reduce' })
    await phone.addInitScript(() => {
      Object.defineProperty(window, 'SpeechRecognition', { value: undefined })
      Object.defineProperty(window, 'webkitSpeechRecognition', { value: undefined })
    })
    await phone.goto(base + '/#/index')
    await phone.locator('.search-input').fill(question)
    await button(phone, '让 AI 综合回答').waitFor()
    assert.equal(await button(phone, '语音口述').count(), 0)
    await open(phone, '思考深度')
    await phone.getByRole('slider').press('End')
    await layout(phone, 'phone-index-' + theme)
    assert.equal(await phone.locator('.prompt-bar').evaluate(el => el.getAnimations({ subtree: true }).length), 0)
    await phone.keyboard.press('Escape')
    await open(phone, '选择范围')
    await layout(phone, 'phone-menu-' + theme)
    await phone.goto(base + '/#/today')
    await phone.locator('.study-quota').waitFor()
    await phone.close()
  }
  assert.deepEqual(errors, [])
  console.log('PASS prompt menus, scoped ask, WebGL2, timer, abort, retry, local cost, desktop/mobile + both themes')
}, peer)

await withServer(async host => {
  const { api, base, read } = host
  await api('/v3/documents', { kind: 'note', title: '持久连接', markdown: '先回顾昨天的实验。连接复用可以省去握手。[11]' }, 'POST', 'unified')
  const page = await session(host, true)
  await page.setViewportSize({ width: 320, height: 680 })
  // Exercise the Web Speech API contract without permission prompts or an actual microphone.
  await page.addInitScript(() => {
    window.SpeechRecognition = class {
      start() {
        this.timer = setTimeout(() => {
          this.onresult({ results: [[{ transcript: '连接复用' }]] })
          this.onend()
        }, 650)
      }
      abort() {
        clearTimeout(this.timer)
        window.recognitionStopped = true
        this.onend()
      }
    }
  })
  const input = page.locator('.search-input')
  await page.goto(base + '/#/index')
  await open(page, '选择模型')
  const narrowOptions = await page.getByRole('option').allInnerTexts()
  assert.equal(narrowOptions.length, 2)
  assert.ok(narrowOptions.some(text => text.includes('本地提炼')))
  assert.ok(narrowOptions.some(text => text.includes('连接 AI 中转服务')))
  await page.keyboard.press('Escape')
  await layout(page, 'phone-narrow-speech')
  await open(page, '语音口述')
  await page.locator('.prompt-bar__eq').waitFor()
  assert.equal(await page.locator('.prompt-bar__eq i').count(), 3)
  await open(page, '停止口述')
  assert.ok(await page.evaluate(() => window.recognitionStopped))
  await open(page, '语音口述')
  await page.waitForFunction(() => document.querySelector('.search-input').value === '连接复用')
  const created = page.waitForResponse(r => r.url().endsWith('/v3/vibe/topics') && r.request().method() === 'POST')
  await input.press('Enter')
  const { topic } = await (await created).json()
  await page.waitForURL('**/#/index?topic=' + topic.id)
  await page.locator('.vibe-cites button').waitFor()
  assert.equal((await read('/v3/entitlements')).ai_used, 0)
  assert.match(await page.locator('.vibe-answer .vibe-prose').innerText(), /连接复用可以省去握手/)
  await layout(page, 'phone-narrow-local')
  await page.locator('.vibe-cites button').click()
  await page.locator('.cm-content').first().waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS unconfigured server, simulated recognition start/abort/result, instant local answer, citation navigation')
}, undefined, { localOnly: true })
