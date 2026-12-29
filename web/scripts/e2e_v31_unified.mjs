// Production bundle, isolated JWT + library, Chrome, real HTTP and a loopback model peer.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const proof = join(root, '.orch/runs/run-lumina-v31-unified')
const shots = join(proof, 'screenshots')
const logs = join(proof, 'logs')
await Promise.all([shots, logs].map(path => mkdir(path, { recursive: true })))
const title = '一次 HTTP 请求的旅程'
const question = '连接复用为什么能减少等待时间？'
const nav = ['工作台', '全库 AI', '知识图谱', '今日', '复习']
const errors = []
const btn = (page, name) => page.getByRole('button', { name, exact: true })
const go = (page, label) => page.locator('nav[aria-label="主导航"]:visible').getByText(label, { exact: true }).click()

function peer(path, body, res, calls) {
  if (!body.stream && body.messages?.[0]?.content.includes('学习助手')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(['连接复用为何减少等待？', '一次握手需要多久？', '无状态协议有什么约束？']) } }] }))
  }
  calls.push({ path, body })
  if (path.endsWith('/chat/completions')) {
    const { excerpts } = JSON.parse(body.messages.at(-1).content.split('\n')[1])
    const ref = topic => Object.keys(excerpts).find(key => excerpts[key].title === topic)
    const answer = [
      '连接复用让后续请求沿用已建立的连接，省去再次握手的等待时间。' + ref('连接复用'),
      '一次握手大约需要一个往返时延，网络距离越远，节省的时间越明显。' + ref('往返时延'),
      '无状态描述的是请求语义，同一条连接上的每个请求仍需给出完整信息。' + ref('无状态协议'),
    ].join('\n')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }))
  } else if (path.endsWith('/multimodal-generation/generation')) {
    // One second of silent PCM verifies decode/playback without emitting sound.
    const wav = Buffer.alloc(16044)
    wav.write('RIFF')
    wav.writeUInt32LE(wav.length - 8, 4)
    wav.write('WAVEfmt ', 8)
    for (const [i, n] of [[16, 16], [20, 1], [22, 1], [24, 8000], [28, 16000], [32, 2], [34, 16]]) wav.writeUInt16LE(n, i)
    wav.write('data', 36)
    wav.writeUInt32LE(wav.length - 44, 40)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ output: { audio: { data: wav.toString('base64') } } }))
  } else res.writeHead(404).end()
}

async function seed({ api, read }) {
  const post = (path, body) => api('/v3/' + path, body, 'POST', 'unified')
  const video = await post('sources', { kind: 'video', title: '计算机网络 · 应用层', url: 'https://www.bilibili.com/video/BV16x411V7Qg?p=2',
    text: 'WEBVTT\n\n00:00.000 --> 12:00.000\n从域名解析到传输层握手。\n\n12:00.000 --> 25:00.000\n比较短连接和持久连接的开销。' })
  const [unit] = (await read('/v3/sources/' + video.source_id + '/units')).items
  const ann = await post('annotations', { source_id: video.source_id, node_id: unit.node_id, client_id: 'lecture',
    quote: '从域名解析到传输层握手。', anchor: { v: 1, snapshot_hash: video.snapshot_hash, type: 'video',
      start_ms: 0, end_ms: 720000, cue_index: 0, clock: 'cue' } })
  const folder = async label => (await post('documents', { kind: 'folder', title: label })).id
  const lab = await folder('实验记录')
  const reading = await folder('延伸阅读')
  const note = (title, markdown, tags, parent_id) => post('documents', { kind: 'note', title, markdown, tags, parent_id })
  await note('往返时延', '一次握手约需一个往返时延。网络距离越远，连接复用节省的等待时间越明显。参见 [[传输时延]]。', ['性能'], lab)
  await note('传输时延', '报文长度除以链路速率，得到将报文推上链路所需的时间。[[带宽与吞吐量]]', ['性能'], lab)
  await note('带宽与吞吐量', '吞吐量受最慢的链路和拥塞控制影响。[[拥塞控制]]', ['性能'], lab)
  await note('拥塞控制', '慢启动通过逐步扩大拥塞窗口探测可用带宽。[[TCP 握手]]', ['传输层'], reading)
  await note('无状态协议', '连接复用不改变无状态的请求语义。即使使用同一条连接，每个请求仍需给出完整信息。[[浏览器缓存]]', ['应用层'])
  await note('连接复用', '连接复用让后续请求沿用已经建立的连接，省去再次握手的等待时间。[[往返时延]] · [[TCP 握手]]\n\n' + ann.markdown, ['应用层', '性能'])
  await note('浏览器缓存', '缓存新鲜度决定是否发出条件请求。[[条件请求]] · [[' + title + ']]', ['应用层'], reading)
  await note('条件请求', '资源未变时，服务器用 304 告知客户端沿用缓存。[[无状态协议]]', ['应用层'], reading)
  await note('域名解析', '从本地缓存开始，逐级查询目标地址。[[浏览器缓存]]', ['应用层'])
  await note('TCP 握手', '双方交换初始序列号，确认收发能力。[[' + title + ']] · [[往返时延]]', ['传输层'])
  const doc = await note(title, [
    '在浏览器里输入一个网址，页面出现之前，时间都花在了哪里？', '',
    '## 从域名到第一行响应', '',
    '1. 通过 [[域名解析]] 找到服务器地址。',
    '2. 完成 [[TCP 握手]]，为可靠传输建立连接。',
    '3. 浏览器发出请求，服务器返回状态码、首部与正文。', '',
    '## 估算一次请求的用时', '',
    '暂时忽略解析、加密和服务器处理时间。新建连接要等一次往返，请求和响应再等一次。', '',
    '$T = 2 \\cdot RTT + L / R$', '',
    '其中，[[往返时延]] 决定开始接收数据前要等多久，文件大小与链路速率决定传输时间。', '',
    '## 两张图片，几次握手？', '',
    '比较 [[连接复用]] 与短连接的差别，再想想它们和 [[无状态协议]] 的关系。',
  ].join('\n'), ['计算机网络', '应用层'])
  return { doc: doc.id, video: video.source_id }
}

async function open({ browser, token, base }, width, height, route) {
  const touch = width < 1280
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2,
    isMobile: touch, hasTouch: touch, locale: 'zh-CN',
    ...(touch ? { userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36' } : {}) })
  page.setDefaultTimeout(10000)
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
  page.on('pageerror', e => errors.push(e.message))
  page.on('websocket', () => errors.push('Unexpected WS'))
  page.on('response', r => { if (r.status() >= 400) errors.push([new URL(r.url()).pathname, r.status()]) })
  await page.addInitScript(({ base, token }) => {
    if (location.origin === base) localStorage.setItem('lumina_bearer_token', token)
  }, { base, token })
  await page.goto(base + '/#/' + route)
  return page
}

async function check(page, name, archive = false) {
  await page.locator('.toast').first().waitFor({ state: 'hidden' })
  await page.evaluate(() => document.fonts.ready)
  await page.mouse.move(1, 1)
  const state = await page.evaluate(() => {
    const visible = el => el.checkVisibility({ checkVisibilityCSS: true }) && el.clientWidth && !el.matches('.sr-only')
    const list = selectors => [...document.querySelectorAll(selectors)].filter(visible)
    const boxes = selector => list(selector).map(el => el.getBoundingClientRect())
    const bad = []
    const selectors = 'html,body,.shell,.stage,.rail,.rail-items,.rail-foot,.tabbar,.tag-bar,.workspace,.pane-head,.note-pane,.split-pane,' +
      '.reader,.dialog,.reader-import,.index-wrap,.index-toolbar,.index-ai,.hit-main,.graph-page,.graph-toolbar,.kg-panel,.study-wrap,.study-panel'
    for (const el of list(selectors)) {
      if (el.scrollWidth > el.clientWidth + 1) bad.push([el.className, el.scrollWidth, el.clientWidth])
    }
    const items = list('.rail-item,.tabbar > .tab')
    const rail = [...document.querySelectorAll('.rail')].find(visible)
    if (innerWidth >= 768) {
      if (!rail) bad.push('rail missing')
      else {
        const rr = rail.getBoundingClientRect()
        if (Math.round(rr.width) !== 200 && Math.round(rr.width) !== 60) bad.push(['rail width', rr.width])
        const parts = ['.rail-logo', '.rail-items', '.rail-foot']
          .map((sel) => [...document.querySelectorAll(sel)].find(visible)?.getBoundingClientRect())
          .filter(Boolean)
        if (parts.length !== 3) bad.push('rail parts ' + parts.length)
        else {
          for (const part of parts) {
            if (part.left < rr.left - 1 || part.right > rr.right + 1 || part.top < rr.top - 1 || part.bottom > rr.bottom + 1) {
              bad.push('rail part outside rail')
            }
          }
          for (let i = 1; i < parts.length; i += 1) {
            if (parts[i - 1].bottom > parts[i].top + 1) bad.push('rail parts overlap')
          }
        }
      }
    } else if (rail) bad.push('rail visible on phone')
    const coarse = matchMedia('(pointer:coarse)').matches
    const controls = list(coarse ? 'button,a[href],summary,select,input:not([type=hidden])'
      : '.rail button,.tab,.dialog:has(.reader-import) button')
    for (const el of controls) {
      if (el.offsetHeight < 44 || el.offsetWidth < 44) bad.push([el.className, el.offsetWidth, el.offsetHeight])
    }
    return { labels: items.map(el => el.querySelector('span:last-child:not(.focus-indicator),.rail-tip').textContent),
      controls: controls.length, bad, coarse }
  })
  const { width, height } = page.viewportSize()
  if (name) await page.screenshot({ path: join(archive ? shots : logs, 'v31-' + name + '.jpg'),
    quality: 95, animations: 'disabled', caret: 'hide' })
  console.log(name || page.url().split('#/')[1].split('?')[0], width, height, state.controls, 'controls', state.bad)
  assert.equal(state.coarse, width < 1280)
  assert.deepEqual(state.labels, nav)
  assert.deepEqual(state.bad, [])
  assert.deepEqual(errors, [])
}

async function index(page, desktop) {
  await go(page, '全库 AI')
  await page.locator('.search-input').fill(question)
  await btn(page, '让 AI 综合回答').waitFor()
  if (!desktop) return check(page)
  const response = page.waitForResponse(r => r.url().endsWith('/v3/search/ask'))
  await btn(page, '让 AI 综合回答').click()
  await page.locator('[data-outbound-preview]').waitFor()
  await page.locator('[data-outbound-summary]').waitFor()
  await page.locator('[data-outbound-confirm]').click()
  const answer = await (await response).json()
  assert.equal(answer.mode, 'model', JSON.stringify(answer))
  assert.equal(answer.provider, 'bailian')
  await btn(page, '朗读回答').waitFor()
  assert.equal(await page.locator('.index-ai-ref').count(), 3)
  await page.locator('.index-ai-sources summary').click()
  assert.equal(await page.locator('.index-ai-sources button').count(), 3)
  assert.doesNotMatch(await page.locator('.index-ai-sources').innerText(), /lumina:\/\/|\[\[/)
  await page.waitForLoadState('networkidle')
  await check(page, 'ai-search', true)
  const audio = page.waitForResponse(r => r.url().endsWith('/v3/ai/tts'))
  await btn(page, '朗读回答').click()
  await btn(page, '停止朗读').waitFor()
  assert.equal((await audio).headers()['content-type'], 'audio/wav')
  await btn(page, '朗读回答').waitFor()
  assert.equal(await page.locator('.toast').count(), 0, 'unexpected speech failure')
  await page.locator('.index-ai-ref').first().click()
  await page.locator('.cm-content').waitFor()
  assert.equal(await page.locator('.note-title-input').inputValue(), '连接复用')
}

async function graph(page, desktop) {
  await go(page, '知识图谱')
  await page.locator('.graph-canvas').waitFor()
  await btn(page, '标签聚类').click()
  await page.getByLabel('搜索节点').fill(title)
  await page.getByLabel('搜索节点').press('Enter')
  await page.locator('.kg-panel h2').getByText(title, { exact: true }).waitFor()
  await page.waitForLoadState('networkidle')
  if (page.viewportSize().width < 768) {
    await page.waitForFunction(() => parseInt(document.querySelector('.kg-zoom output').textContent) >= 55)
  }
  await check(page, desktop ? 'graph' : 'graph-' + page.viewportSize().width, desktop)
  await btn(page, '只看直接关联').click()
  await btn(page, '返回全局图谱').click()
  await btn(page, '打开笔记').click()
  await page.locator('.cm-content').waitFor()
  assert.equal(await page.locator('.note-title-input').inputValue(), title)
}

async function desktop(host, { doc, video }) {
  const page = await open(host, 1440, 900, 'learn?doc=' + doc)
  const loc = css => page.locator(css)
  const click = name => btn(page, name).click()
  await loc('.cm-content .katex').first().waitFor()
  await page.waitForLoadState('networkidle')
  await check(page, 'workspace', true)
  const add = async label => {
    await loc('.library-sources [aria-label="添加资料"]').click()
    await click(label)
  }
  await add('资料文本')
  await loc('.local-pick').waitFor()
  await check(page, 'local-import', true)
  await click('取消')
  assert.equal(host.calls.length, 0)
  await page.setViewportSize({ width: 1440, height: 864 })
  await index(page, true)
  assert.equal(host.calls.length, 2)
  assert.equal(host.calls[0].body.model, 'qwen-plus')
  assert.equal(host.calls[1].body.model, 'qwen-tts')
  assert.doesNotMatch(host.calls[1].body.input.text, /\[\d+\]/)
  assert.equal((await host.read('/v3/entitlements')).ai_used, 3)
  await page.setViewportSize({ width: 1440, height: 960 })
  await graph(page, true)
  await click('切换到深色')
  await add('资料文本')
  await check(page, 'dark-import')
  await click('取消')
  await index(page, false)
  await check(page, 'dark-index')
  await graph(page, false)
  await click('切换到浅色')
  await go(page, '今日')
  await page.getByLabel('加入计划').selectOption(video)
  await btn(page, '确认读完本段').waitFor()
  await click('45 / 10')
  assert.equal(await loc('.pomo-digits').innerText(), '45:00')
  await click('管理预设')
  await page.getByLabel('新预设专注分钟').fill('30')
  await click('添加预设')
  await click('关闭')
  await click('30 / 5')
  assert.equal(await loc('.pomo-digits').innerText(), '30:00')
  await click('25 / 5')
  await page.getByLabel('本轮目标').fill('整理一次请求的时间线，推导连接复用的收益')
  await click('开始')
  await btn(page, '暂停').waitFor()
  await go(page, '工作台')
  await loc('.rail .focus-indicator').waitFor()
  await check(page)
  await go(page, '今日')
  await page.waitForFunction(() => document.querySelector('.study-focus time') &&
    document.querySelector('.study-focus time').textContent !== '00:00:00')
  await check(page, 'today-pomodoro', true)
  await click('暂停')
  await click('继续')
  await click('停止')
  await btn(page, '开始').waitFor()
  await go(page, '复习')
  await loc('.review-page').waitFor()
  await check(page)
  await page.goto(host.base + '/#/learn?doc=' + doc)
  await loc('.cm-content').waitFor()
  await add('PDF')
  await loc('.reader-import input[type=file]').setInputFiles(host.pdfFile)
  const response = page.waitForResponse(r => r.url().endsWith('/v3/sources') && r.request().method() === 'POST')
  await click('导入')
  const pdf = await (await response).json()
  assert.equal(pdf.unit_count, 100)
  await loc('[data-page="1"][aria-busy=false]').waitFor()
  await page.close()
  return pdf.source_id
}

async function touch(host, doc, pdf, width, height) {
  const page = await open(host, width, height, 'learn?doc=' + doc + (width >= 768 ? '&source=' + pdf : ''))
  await page.locator('.cm-content').waitFor()
  if (width >= 768) {
    await page.locator('[data-page="1"][aria-busy=false]').waitFor()
    const panes = await page.locator('.split-pane:visible').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect()))
    assert.equal(panes.length, 2)
    assert.ok(panes[0].right <= panes[1].left && panes.every(p => p.width >= 320))
  }
  await page.waitForLoadState('networkidle')
  await check(page, width === 1024 ? 'tablet-split' : 'learn-' + width, width === 1024)
  await index(page, false)
  await graph(page, false)
  await go(page, '今日')
  await btn(page, '开始').waitFor()
  await check(page, 'today-' + width)
  await btn(page, '开始').click()
  await btn(page, '暂停').waitFor()
  await go(page, '复习')
  await page.locator('.review-page').waitFor()
  await page.locator('.focus-indicator:visible').waitFor()
  await check(page)
  await go(page, '今日')
  await btn(page, '停止').click()
  await btn(page, '开始').waitFor()
  await go(page, '工作台')
  await page.locator('.workspace').waitFor()
  await page.close()
}

await withServer(async host => {
  const data = await seed(host)
  const pdf = await desktop(host, data)
  const exercise = await host.api('/v3/documents', { kind: 'note', title: '请求时延的估算', tags: ['计算机网络', '性能'],
    markdown: [
      '## 建立新连接', '',
      '忽略域名解析与加密耗时，先用一个往返完成握手，再用一个往返等到首字节。', '',
      '$T = 2 \\cdot RTT + L / R$', '',
      '## 复用已有连接', '',
      '假设 [[往返时延]] 为 60 毫秒，传输文件需要 20 毫秒。', '',
      '- 新连接：120 + 20 = 140 毫秒',
      '- 复用连接：60 + 20 = 80 毫秒', '',
      '下一步，回到 [[' + title + ']] 逐项核对。',
    ].join('\n') }, 'POST', 'unified')
  for (const [w, h] of [[1024, 768], [800, 1280], [390, 844]]) await touch(host, exercise.id, pdf, w, h)
  assert.equal(host.calls.length, 2)
  assert.deepEqual(errors, [])
  console.log(`PASS v3.1, 6 screenshots, ${nav.length} destinations, citations + WAV, graph + detail, timer, 0 errors or WS`)
}, peer)
