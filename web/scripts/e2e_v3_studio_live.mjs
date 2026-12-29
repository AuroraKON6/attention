// Production build, real Chrome, JWT and private storage. Only the upstream models are fixtures.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { root, web } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-lumina-v3-studio/screenshots')
const python = join(root, '.venv/bin/python')
const title = '池水为什么看起来更浅'
const article = '折射实验记录'
const mark = '近乎垂直观察时，物体的视深约为实际深度的四分之三。'
const note = [
  '## 从池边看水底', '',
  '一枚硬币沉在水底。从岸上看，它似乎浮了起来。伸手去捡，却发现指尖还没碰到它。', '',
  '### 先画出光走过的路', '',
  '1. 光从硬币出发，到达水面。', '2. 从水进入空气时，光线偏离法线。', '3. 眼睛沿着入射光的反向延长线寻找光源。', '',
  '两条延长线在硬币上方相交。我们看到的就是那个位置的虚像。', '',
  '### 近轴条件下的估算', '', '水的折射率约为 1.33，空气的折射率约为 1。把一根直尺竖直放进池中，记录水面到尺底的距离。', '',
  '## 课后思考', '', '换成装满玻璃珠的透明杯子，这个估算还能直接使用吗？如果移动观察位置，哪一步需要重新画图？', '',
  ...Array.from({ length: 88 }, (_, i) => '### 观察记录 ' + (i + 1) + '\n\n将硬币放在水面下 ' + (i + 20) +
    ' 厘米处。沿法线附近观察，记录硬币虚像到水面的距离。移动视线，比较水面反光和虚像位置的变化。画出入射光、折射光和反向延长线。\n'),
  mark,
].join('\n')
const depth = '$h\' \\approx h/n$'
const quiz = ['光从水斜射入空气时向哪边偏折？', '虚像位于硬币的哪里？', '视深估算适用于什么角度？', '水的折射率约为多少？', '实际深度为 4 米时，视深约为多少？']
const answers = ['远离法线', '上方', '接近法线', '1.33', '3 米']
const steps = ['观察池底', '画出法线', '寻找虚像', '估算视深', '验证结果']
const facts = ['水底的硬币看起来变浅了。', '法线垂直于水面。', '反向延长线交于虚像。', '把真实深度除以折射率。', '改变观察角度，再次对照测量。']
const caption = ['池边的发现', '光线拐了弯', '眼睛的推断', '换个角度看']
const speech = ['我明明看见你在浅水里呀！', '光一出水面，方向就变了。', '原来我看到的是你的虚像。', '从正上方看，我的视深约为实际的四分之三。']
const summary = '沿着光的路径，解释水下物体为何看起来比实际位置浅。'
const models = {
  audio: { summary, duration_est_sec: 6, has_audio: false, audio_url: null,
    dialogue: speech.map((text, i) => ({ speaker: i % 2 ? '小鲤' : '翠鸟', text })) },
  slides: { subtitle: summary, slides: steps.map((title, i) => ({ title, bullets: [facts[i]], visual_note: '标注光路', speaker_note: facts[i] })) },
  video: { summary, has_audio: false, audio_url: null, scenes: steps.map((title, index) => ({
    index, title, visual_points: [facts[index]], narration: facts[index], start_sec: index * 5, end_sec: index * 5 + 5,
    accent: ['forest', 'amber', 'indigo'][index % 3],
  })) },
  mindmap: { root: { id: 'a', label: '光的折射', note: summary, children: [
    { id: 'b', label: '视深', note: depth, children: [] }, { id: 'c', label: '虚像', note: facts[2], children: [] },
  ] } },
  flashcards: { cards: [...quiz, '折射发生在哪里？'].map((front, i) => ({ front, back: answers[i] ?? '两种介质的交界处', tag: '光学' })) },
  quiz: { questions: quiz.map((question, i) => ({ id: 'q' + i, type: 'single', question, answer_index: 1,
    options: [['靠近法线', '下方', '贴近水面', '0.75', '4 米'][i], answers[i]], trap_tag: steps[i], explanation: '核对结论，答案是' + answers[i] + '。' })) },
  report: { style: 'guide', markdown: '## 视深与实深\n\n' + mark + '\n\n' + depth + '\n\n- ' + facts.join('\n- ') },
  infographic: { headline: '一眼看懂光的折射', subtitle: summary, theme: 'forest', stats: [{ label: '水的折射率', value: '1.33' }],
    sections: [{ title: '观察', icon: '◎', points: facts.slice(0, 2) }, { title: '验证', icon: '◇', points: facts.slice(2) }], takeaway: mark },
  comic: { title: '翠鸟与小鲤', characters: ['翠鸟', '小鲤'], panels: caption.map((caption, index) => ({
    index, caption, scene_desc: ['翠鸟在岸边看小鱼', '小鱼指向折射的光线', '水中出现一条浅色的虚线', '翠鸟飞到池塘上方'][index],
    dialogue: [{ speaker: index % 2 ? '小鲤' : '翠鸟', line: speech[index] }], image_url: null, asset_id: null,
  })) },
}
const graphics = []
// Draw original fixture art in a separate blank tab. The image endpoint serves PNG;
// Uvicorn downloads, decodes, re-encodes to WebP and authenticates every browser GET.
async function illustrations(browser) {
  const tab = await browser.newPage()
  for (let i = 0; i < 4; i++) {
    const url = await tab.evaluate(i => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1024
      const c = canvas.getContext('2d')
      c.scale(2, 2)
      const sky = ['#ffdd9c', '#ace3ed', '#ffd3a6', '#bbdfcd'][i]
      const water = ['#56bfc1', '#53b5c9', '#699cc5', '#5cbeac'][i]
      function oval(x, y, w, h, fill, rot = 0) {
        c.beginPath(); c.ellipse(x, y, w, h, rot, 0, 2 * Math.PI); c.fillStyle = fill; c.fill()
      }
      function shape(path, fill) { c.fillStyle = fill; c.fill(new Path2D(path)) }
      c.fillStyle = sky; c.fillRect(0, 0, 512, 512)
      oval(410 - i * 100, 217, 32, 32, '#fff6d2')
      for (const x of [30, 216, 465]) {
        oval(x, 213, 45, 6, '#fff7dc'); oval(x, 207, 16, 10, '#fff7dc')
      }
      shape('M0 214 Q85 195 175 240 T346 225 Q410 191 535 231 L535 270 H0Z', '#689d8c')
      shape('M0 222 Q110 274 190 230 T355 235 T512 218 V270 H0Z', '#35776e')
      c.fillStyle = water; c.fillRect(0, 250, 512, 270)
      c.fillStyle = '#fff9d6'; c.fillRect(0, 250, 512, 3)
      for (let n = 0; n < 24; n++) oval((n * 73 + i * 32) % 512, 258 + n * 27 % 80, 13, 1, '#ffffff66')
      for (const x of [12, 37, 59, 468, 502]) {
        oval(x, 264, 8, 62, '#225952', .27); oval(x - 6, 270, 10, 48, '#397351', -.35)
      }
      const bx = [126, 92, 165, 292][i], fx = [340, 302, 362, 336][i]
      if (i > 0) {
        c.strokeStyle = '#fff6ac'; c.lineWidth = 3
        c.beginPath(); c.moveTo(bx + 19, 214); c.lineTo(fx - (i === 3 ? 18 : 66), 251); c.lineTo(fx, 308); c.stroke()
        if (i === 2) {
          c.setLineDash([6, 4]); c.beginPath(); c.moveTo(fx - 66, 251); c.lineTo(fx, 273); c.stroke()
          oval(fx, 273, 26, 10, '#ffecb288')
        }
      }
      c.save(); c.translate(bx, 214)
      if (i !== 3) shape('M-180 27 L6 21 L22 26 L-185 49Z', '#694438')
      shape('M-3 3 L-62 15 L-52 25 L12 13Z', '#144454')
      oval(0, 0, 30, 26, '#113f52'); oval(7, 5, 22, 20, '#ffb246')
      oval(13, -12, 19, 17, '#126582'); oval(14, -6, 11, 7, '#fff6d8')
      shape('M25 -13 L60 3 L25 -5Z', '#153643')
      oval(19, -16, 5, 5, '#0e293c'); oval(20, -17, 1.7, 1.7, 'white')
      oval(-17, i === 3 ? -13 : -1, 25, 12, '#278faa', i === 3 ? .77 : -.37)
      oval(-20, i === 3 ? -11 : 3, 14, 3, '#90dfde', i === 3 ? .77 : -.37)
      c.restore()
      c.save(); c.translate(fx, 308)
      shape('M20 0 Q40 -18 53 -15 L45 0 L52 15 Q38 17 20 0Z', '#e45731')
      oval(0, 0, 34, 18, '#ed6631'); oval(-5, 6, 26, 12, '#ffbd62')
      oval(-17, -4, 4, 4, '#322536'); oval(-18, -5, 1.3, 1.3, 'white')
      oval(9, 8, 12, 6, '#e8572f', .4)
      for (const [x, y] of [[-46, -9], [-54, -24], [-44, -38]]) oval(x, y, 3, 3, '#eefef6')
      c.restore()
      return canvas.toDataURL()
    }, i)
    graphics.push(Buffer.from(url.split(',')[1], 'base64'))
  }
  await tab.close()
}

function sound(text) {
  const frames = text === facts[0] ? 14000 : text === facts[1] ? 15000 : 12000
  const b = Buffer.alloc(44 + frames * 2)
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8)
  for (const [offset, v] of [[16, 16], [20, 1], [22, 1], [24, 8000], [28, 16000], [32, 2], [34, 16]]) b.writeUInt16LE(v, offset)
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40)
  for (let j = 0; j < frames; j++) b.writeInt16LE(Math.round(1400 * Math.sin(j * 240 * Math.PI / 4000)), 44 + j * 2)
  return b
}

const turns = [], images = [], tts = []
const a1 = '光从水进入空气时偏离法线。眼睛沿直线反向寻找光源，看到的是硬币上方的虚像。'
const a2 = '近乎垂直观察时，用真实深度除以水的折射率，即 ' + depth + '。'
function peer(path, body, res, calls, req) {
  const json = data => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
  if (path.startsWith('/panel/')) {
    assert.equal(req.method, 'GET')
    assert.ok(!req.headers.authorization)
    res.writeHead(200, { 'Content-Type': 'image/png' })
    return res.end(graphics[Number(path.split('/').pop())])
  }
  if (req.method !== 'POST') { res.writeHead(404); return res.end() }
  assert.ok(req.headers.authorization?.startsWith('Bearer sk-sp-'))
  if (path.endsWith('/SpeechSynthesizer')) {
    assert.equal(body.model, 'qwen-audio-3.0-tts-plus')
    tts.push(body.input.text)
    return json({ output: { audio: { data: sound(body.input.text).toString('base64') } } })
  }
  if (path.endsWith('/multimodal-generation/generation')) {
    assert.equal(body.model, 'qwen-image-3.0-pro')
    assert.equal(body.parameters.size, '1024*1024')
    const i = images.push(body.input.messages[0].content[0].text) - 1
    return json({ output: { choices: [{ message: { content: [{ image: 'http://127.0.0.1:' + res.socket.localPort + '/panel/' + i }] } }] } })
  }
  assert.equal(path, '/compatible-mode/v1/chat/completions')
  assert.equal(body.model, 'qwen3.8-flash')
  const messages = body.messages
  const data = JSON.parse(messages.at(-1).content.split('\n')[1])
  if (body.response_format) {
    const kind = messages[0].content.match(/（([a-z]+)）/)[1]
    assert.ok(models[kind])
    assert.deepEqual(Object.keys(data.sources), ['[1] ' + title, '[2] ' + article])
    calls.push(kind)
    return json({ choices: [{ message: { content: JSON.stringify(models[kind]) } }] })
  }
  const first = messages.length === 2
  const reply = data.excerpt ? (first ? [a1, '\n\n近轴时，' + depth + '。'] : [a2, '代入 $h=4$ 米与 $n=1.33$，得到约 $3$ 米。'])
    : first ? ['### 3. 虚像怎么形成\n\n光线在水面转向。[1]\n\n* **易错点**：把虚像当成实物。\n  * 反向延长线交于虚像。\n', '  * 视深可估算为 ' + depth + '。[2]\n\n---'] : ['根据前面的光路图，', '代入折射率可得 $h\' \\approx 3$ 米。[1][2]']
  turns.push({ messages, data, reply: reply.join('') })
  if (!body.stream) return json({ choices: [{ message: { content: reply.join('') } }] })
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  if (data.question === '测试上游中断') return res.end('data: {"error":"interrupted"}\n\n')
  const send = () => {
    if (!reply.length) return res.end('data: [DONE]\n\n')
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: reply.shift() } }] }) + '\n\n')
    setTimeout(send, 240)
  }
  send()
}

function audit(dir, count) {
  const report = JSON.parse(execFileSync(python, ['scripts/reconcile_library_blobs.py', '--db', join(dir, 'empty.sqlite'),
    '--library', join(dir, 'library')], { cwd: root }))
  assert.ok(report.ok)
  assert.equal(report.totals.delta_bytes, 0)
  assert.deepEqual(report.storage_drift, [])
  assert.equal(report.totals.files, count)
}
await withServer(async ({ browser, base, token, api, read, calls, dir }) => {
  await Promise.all([shots, join(root, '.orch/runs/run-lumina-v3-polish/screenshots')].map(dir => mkdir(dir, { recursive: true })))
  await illustrations(browser)
  const post = (path, data) => api(path, data, 'POST', 'unified')
  const doc = await post('/v3/documents', { kind: 'note', title, markdown: note, tags: ['光学', '实验笔记'] })
  const src = await post('/v3/sources', { kind: 'article', title: article, text: '观察硬币的虚像。' + mark + '\n\n' + facts.join('\n\n') })
  assert.ok(note.length > 7000)
  // This one run needs more than ten calls. Give the isolated user a real pro entitlement.
  execFileSync(python, ['-c', [
    'import sys', 'from datetime import timedelta', 'from lumina import db',
    'conn = db.connect(sys.argv[1])', 'with db.tx(conn, "unified"):',
    '    conn.execute("UPDATE users SET plan=?,plan_until=? WHERE id=?", ("pro_month", db.fmt(db.now()+timedelta(days=1)), "unified"))',
    'conn.close()',
  ].join('\n'), join(dir, 'empty.sqlite')], { cwd: root })
  assert.equal((await read('/v3/entitlements')).ai_limit, 200)
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: 'zh-CN', colorScheme: 'light' })
  page.setDefaultTimeout(10000)
  const errors = [], paths = [], frames = [], media = new Map(), netAbort = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => {
    if (m.type() !== 'error') return
    if (/ERR_ABORTED/.test(m.text())) return
    errors.push(m.text())
  })
  page.on('requestfailed', req => {
    const path = new URL(req.url()).pathname
    if (/^\/v3\/studio\/(assets\/|artifacts\/[^/]+\/media)/.test(path)) netAbort.push((req.failure()?.errorText || 'failed') + ' ' + path)
  })
  page.on('request', req => {
    const p = new URL(req.url()).pathname
    paths.push(p)
    if (p.startsWith('/v3/studio/') && req.headers().authorization !== 'Bearer ' + token) errors.push('missing JWT ' + p)
  })
  page.on('response', res => {
    const p = new URL(res.url()).pathname
    if (res.status() >= 400) errors.push([p, res.status()])
    if (/^\/v3\/studio\/(assets\/|artifacts\/[^/]+\/media)/.test(p)) media.set(p, res)
  })
  page.on('websocket', ws => {
    paths.push('WS')
    ws.on('framesent', e => { const f = JSON.parse(e.payload); if (f.type === 'study_ask') frames.push(f.payload) })
  })
  await page.addInitScript(t => localStorage.setItem('lumina_bearer_token', t), token)
  const loc = s => page.locator(s)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const click = (name, scope) => button(name, scope).click()
  const wait = (path, method = 'POST') => page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === method)
  async function layout(label, shot) {
    await page.mouse.move(1, 1)
    await page.evaluate(() => document.fonts.ready)
    await loc('.toast').first().waitFor({ state: 'hidden' })
    const leaks = await page.evaluate(() => {
      const roots = 'html,body,.shell,.rail,.tabbar,.split-pane,.note-pane,.pane-head,.ask-panel,.studio-root,.studio,.studio-side,.studio-side-scroll,.studio-source-list,.studio-log,.studio-sheet,.studio-sheet-body'
      return [...document.querySelectorAll(roots)].filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        .map(el => [el.className, el.scrollWidth, el.clientWidth])
    })
    assert.deepEqual(leaks, [], label + ' ' + JSON.stringify(leaks))
    assert.deepEqual(errors, [])
    if (shot) await page.screenshot({ path: join(shots, 'studio-live-' + shot + '.jpg'), animations: 'disabled', caret: 'hide', quality: 96 })
    console.log('PASS layout', label, page.viewportSize())
  }
  await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
  await loc('.note-empty').waitFor()
  assert.deepEqual(paths.filter(p => /WS|studio|katex|pdf|three|GraphCanvas3D|OrbStage|VrmStage|AskPanel|NoteEditor|ConceptDock|LatticeLoader/i.test(p)), [])
  assert.equal((await read('/health')).active_ws_connections, 0)
  const chunks = [...new Set(paths)].filter(p => /\.(m?js|css)$/.test(p)).map(p => [p, gzipSync(readFileSync(join(web, 'dist', p))).length])
  const openNote = async () => {
    await page.goto(base + '/#/learn?doc=' + doc.id)
    await loc('.cm-content').waitFor()
  }
  await openNote()
  await click('AI 助手')
  await page.getByText('当前笔记 · 长上下文多轮对话（最高 6 万字）').waitFor()
  assert.doesNotMatch(await loc('.ask-panel').innerText(), /6,?000|6 千/)
  const ask = async text => {
    await page.getByLabel('提问内容').fill(text)
    await click('发送提问')
    await loc('.ask-panel > .ask-reply small').waitFor()
    await loc('.ask-panel > .ask-reply .katex').first().waitFor()
  }
  await ask('为什么硬币看起来变浅了？')
  await ask('如果水深 4 米，从岸上看大约多深？')
  assert.equal(frames.length, 2)
  assert.ok(!('history' in frames[0]))
  assert.deepEqual(frames[1].history, [{ role: 'user', content: frames[0].text }, { role: 'assistant', content: turns[0].reply }])
  assert.deepEqual(turns[1].messages.slice(1, -1), frames[1].history)
  assert.ok(turns.slice(0, 2).every(t => t.data.excerpt === note))
  assert.ok(await page.evaluate(() => document.querySelector('.note-pane').getBoundingClientRect().right <=
    document.querySelector('.ask-panel').getBoundingClientRect().left), 'desktop note must stay readable next to AI')
  await layout('two note turns ' + note.length, 'workbench-ai')
  await click('打开 Studio 创作台 →')
  await page.waitForURL(base + '/#/studio?doc=' + doc.id)
  await loc('.studio-source input:checked').waitFor()
  assert.deepEqual(await loc('.studio-source input:checked').evaluateAll(els => els.map(e => e.getAttribute('aria-label'))), [title])
  await page.getByRole('checkbox', { name: article }).check()
  await click('长文对话')
  const box = page.getByLabel('向资料提问')
  async function chat(text) {
    const result = wait('/v3/studio/chat')
    await box.fill(text)
    await box.press('Enter')
    const response = await result
    assert.equal(response.status(), 200)
    assert.match(response.headers()['content-type'], /text\/event-stream/)
    await page.waitForFunction(() => document.querySelector('.studio-bubble.is-assistant:last-child .studio-cite') &&
      !document.querySelector('.studio-bubble.is-assistant:last-child .studio-actions'))
    await loc('.studio-bubble.is-assistant:last-child .studio-actions').waitFor()
    await loc('.studio-bubble.is-assistant:last-child .katex').first().waitFor()
    const bubble = loc('.studio-bubble.is-assistant').last()
    if (await bubble.locator('h3').count()) {
      assert.doesNotMatch(await bubble.locator('.rich-md').innerText(), /###|---/)
      assert.ok(await bubble.locator('ul ul').count() && await bubble.locator('.studio-cite').count() && await bubble.locator('hr.rich-md-hr').count())
      assert.equal(await bubble.locator('.studio-meta').evaluate(el => getComputedStyle(el).display), 'block')
      await bubble.screenshot({ path: join(root, '.orch/runs/run-lumina-v3-polish/screenshots/studio-chat-markdown.jpg'), type: 'jpeg', quality: 96 })
    }
    const stream = await response.text()
    assert.deepEqual([...stream.matchAll(/^event: (\w+)/gm)].map(m => m[1]), ['meta', 'delta', 'delta', 'done'])
    const meta = JSON.parse(stream.split('\n')[1].slice(6))
    assert.equal(meta.sources_used, 2)
    assert.ok(meta.context_chars > note.length)
    assert.deepEqual(meta.citations.map(c => c.ref), ['doc:' + doc.id, 'src:' + src.source_id])
    assert.equal(turns.at(-1).data.sources['[1] ' + title], note)
    return response.request().postDataJSON()
  }
  const one = await chat('结合实验记录，解释虚像是怎么形成的。')
  const two = await chat('沿用上面的例子，怎样估算视深？')
  assert.deepEqual(two.messages.slice(0, 2), [one.messages[0], { role: 'assistant', content: turns[2].reply }])
  assert.deepEqual(turns[3].messages.slice(1, -1), two.messages.slice(0, 2))
  await layout('desktop light')
  await click('切换到深色')
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await layout('desktop dark')
  await click('切换到浅色')
  const saved = []
  for (const bar of await loc('.studio-actions').all()) {
    const created = wait('/v3/documents')
    await click('保存到笔记', bar)
    const r = await created
    assert.equal(r.status(), 201, 'save each answer as a separate note')
    const item = await r.json()
    assert.equal((await read('/v3/documents/' + item.id)).markdown, turns[saved.length + 2].reply)
    saved.push(item.id)
  }
  assert.equal(new Set(saved).size, 2)
  await page.getByRole('button', { name: /^打开引用 1 / }).first().click()
  await page.waitForURL(base + '/#/learn?doc=' + doc.id)
  await loc('.cm-content').waitFor()
  await loc('.cm-line').first().click()
  await page.keyboard.press('ControlOrMeta+a')
  await loc('.note-scroll').evaluate(e => { e.scrollTop = e.scrollHeight })
  await loc('.selection-ai').waitFor()
  await click('侧栏追问')
  await ask('选文末尾的观察结论是什么？')
  assert.equal(frames.at(-1).selection.length, note.length)
  assert.equal(turns.at(-1).data.excerpt, note)
  await click('打开 Studio 创作台 →')
  await page.getByRole('checkbox', { name: title }).waitFor()
  await page.getByRole('checkbox', { name: article }).check()
  const art = '/v3/studio/artifacts'
  const sheet = loc('.studio-sheet')
  async function view(kind, label) {
    await click('创作台')
    await click(label)
    const generated = wait(art)
    await click('生成')
    const response = await generated
    assert.equal(response.status(), 201)
    const data = await response.json()
    assert.equal(data.studio_kind, kind)
    assert.equal(data.mode, 'model')
    assert.deepEqual(data.source_refs, ['doc:' + doc.id, 'src:' + src.source_id])
    const opened = wait(art + '/' + data.id, 'GET')
    await click('打开' + data.title)
    assert.deepEqual(await (await opened).json(), data)
    await loc('.studio-sheet[data-kind="' + kind + '"]').waitFor()
    return data
  }
  async function close() {
    await page.keyboard.press('Escape')
    await sheet.waitFor({ state: 'hidden' })
  }
  async function checkMedia(url, mime) {
    const r = media.get(url)
    assert.ok(r && r.status() === 200 && r.request().headers().authorization === 'Bearer ' + token)
    assert.equal(r.headers()['cache-control'], 'private, no-store')
    assert.equal(r.headers()['content-type'], mime)
    return r.body()
  }
  const made = []
  for (const [kind, name] of [['audio', '音频概览'], ['video', '视频概览']]) {
    const data = await view(kind, name)
    made.push(data)
    const { content } = data
    await page.waitForFunction(() => document.querySelector('.studio-media audio')?.readyState >= 1)
    const bytes = await checkMedia(content.audio_url, 'audio/wav')
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
    await click('播放', sheet)
    await page.waitForFunction(() => {
      const a = document.querySelector('.studio-media audio')
      return a && !a.paused && a.currentTime > 0.1
    })
    if (kind === 'video') {
      assert.equal(content.scenes[1].start_sec, 1.75)
      await loc('.studio-stage h3').getByText(steps[1]).waitFor()
      const t = await loc('.studio-media audio').evaluate(a => a.currentTime)
      assert.ok(t >= 1.75 && t < 3.625)
    }
    await click('暂停', sheet)
    if (kind === 'video') {
      await click('下镜', sheet)
      await page.waitForFunction(() => {
        const a = document.querySelector('.studio-media audio')
        return !a.seeking && a.currentTime === 3.625
      })
      await loc('.studio-stage h3').getByText(steps[2]).waitFor()
    }
    await close()
    if (kind === 'audio') {
      await page.getByRole('button', { name: '停止并关闭', exact: true }).click()
      await loc('.mini-audio').waitFor({ state: 'hidden' })
    }
  }
  await page.evaluate(() => {
    const bag = (window.__stop = { pauses: 0, cancels: 0 })
    window.__aborted = []
    const pause = HTMLMediaElement.prototype.pause
    HTMLMediaElement.prototype.pause = function () { bag.pauses += 1; return pause.call(this) }
    const cancel = SpeechSynthesis.prototype.cancel
    SpeechSynthesis.prototype.cancel = function () { bag.cancels += 1; return cancel.call(this) }
    const orig = window.fetch
    window.fetch = (input, init) => {
      const task = orig(input, init)
      task.then(null, err => { if (err && err.name === 'AbortError') window.__aborted.push(String(input)) })
      return task
    }
  })
  const mediaRoute = /\/v3\/studio\/(?:assets\/[^/?#]+|artifacts\/[^/]+\/media)(?:[?#]|$)/
  async function abortInFlight(data, want) {
    let release = () => {}
    const held = new Promise(resolve => { release = resolve })
    let arrivals = 0
    let dropped = 0
    let routeErr = ''
    let mark = () => {}
    const ready = new Promise(resolve => { mark = resolve })
    const handler = async route => {
      arrivals += 1
      if (arrivals >= want) mark()
      try { await held; await route.continue() } catch (err) { dropped += 1; routeErr = String(err && err.message || err) }
    }
    await page.route(mediaRoute, handler)
    const failed = netAbort.length
    try {
      const before = await page.evaluate(() => window.__aborted.length)
      const from = paths.length
      await click('打开' + data.title)
      await loc('.studio-sheet[data-kind="' + data.studio_kind + '"]').waitFor()
      await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(Error(data.studio_kind + ' arrivals=' + arrivals + ' ' + paths.slice(from).filter(p => /studio|blob|asset|media/i.test(p)).join(','))), 8000))])
      await close()
      release()
      const start = Date.now()
      while (dropped < want && netAbort.length < failed + want && Date.now() - start < 3000) {
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      await page.waitForFunction(n => window.__aborted.length >= n, before + want)
      const added = netAbort.slice(failed)
      assert.ok(dropped >= want || added.length >= want, data.studio_kind + ' dropped=' + dropped + ' ' + routeErr + ' | ' + added.join(' | '))
    } finally {
      release()
      await page.unroute(mediaRoute, handler)
    }
  }
  async function closeWhilePlaying(data) {
    await click('打开' + data.title)
    await loc('.studio-sheet[data-kind="' + data.studio_kind + '"]').waitFor()
    await page.waitForFunction(() => document.querySelector('.studio-media audio')?.readyState >= 1)
    await click('播放', sheet)
    await page.waitForFunction(() => {
      const a = document.querySelector('.studio-media audio')
      return a && !a.paused && a.currentTime > 0.05
    })
    const before = await page.evaluate(() => ({ ...window.__stop }))
    await close()
    await page.waitForFunction(([pauses, cancels]) => window.__stop.pauses > pauses && window.__stop.cancels > cancels, [before.pauses, before.cancels])
    const live = await page.evaluate(() => [...document.querySelectorAll('audio,video')].some(a => !a.paused && a.currentTime > 0))
    assert.equal(live, false, data.studio_kind)
  }
  await abortInFlight(made[1], 1)
  await closeWhilePlaying(made[1])
  assert.deepEqual(errors, [])
  await view('slides', '演示文稿')
  await click('下一页', sheet)
  await sheet.getByText('第 2 / 5 页').waitFor()
  await close()
  const report = await view('report', '报告')
  await loc('.studio-md .katex').waitFor()
  const reportSaved = wait(art + '/' + report.id + '/save-note')
  await click('保存到笔记', sheet)
  const reportResponse = await reportSaved
  assert.equal(reportResponse.status(), 201)
  const id = (await reportResponse.json()).doc_id
  assert.ok((await read('/v3/documents/' + id)).markdown.includes(mark))
  await close()
  async function enroll(data, label, count) {
    const done = wait(art + '/' + data.id + '/enroll-fsrs')
    await click(label, sheet)
    const r = await done
    assert.equal(r.status(), 201)
    const enrollment = await r.json()
    assert.equal(enrollment.enrolled, count)
    const due = (await read('/reviews/due')).items.filter(n => n.source_id === enrollment.source_id)
    assert.equal(due.length, count)
    await button('已加入复习', sheet).waitFor()
    return r.request().postDataJSON()
  }
  const cards = await view('flashcards', '闪卡')
  await loc('.studio-flip').click()
  await loc('.studio-flip-inner.is-flipped').waitFor()
  await page.waitForFunction(() => {
    const back = document.querySelector('.studio-face.is-back')
    return back.clientWidth > 300 && getComputedStyle(back).opacity === '1' && back.innerText.includes('远离法线')
  })
  await enroll(cards, '全部加入遗忘曲线复习', 6)
  await close()
  const quizData = await view('quiz', '测验')
  await click('靠近法线', sheet)
  await loc('.studio-option.is-wrong').waitFor()
  await click('下一题', sheet)
  await click('上方', sheet)
  await sheet.getByText(/得分 1 \/ 5/).waitFor()
  assert.deepEqual(await enroll(quizData, '错题加入复习', 1), { indices: [0] })
  await close()
  await view('infographic', '信息图')
  await loc('.studio-poster h3').getByText('一眼看懂光的折射').waitFor()
  await close()
  await view('mindmap', '思维导图')
  await loc('.studio-node').filter({ hasText: '视深' }).click()
  const follow = wait('/v3/studio/chat')
  await click('就这个节点追问', sheet)
  assert.ok((await follow).request().postDataJSON().messages.at(-1).content.includes('「视深」'))
  await page.waitForFunction(() => document.querySelectorAll('.studio-actions').length >= 3)
  const comic = await view('comic', '漫画')
  await page.waitForFunction(() => [...document.querySelectorAll('.studio-panel img')].length === 4)
  await close()
  await abortInFlight(comic, 4)
  await click('打开' + comic.title)
  await loc('.studio-sheet[data-kind="comic"]').waitFor()
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('.studio-panel img')]
    return imgs.length === 4 && imgs.every(img => img.naturalWidth > 0 && img.src.startsWith('blob:'))
  })
  for (const p of comic.content.panels) {
    const bytes = await checkMedia(p.image_url, 'image/webp')
    assert.equal(bytes.toString('ascii', 8, 12), 'WEBP')
  }
  assert.equal(await loc('.studio-say').count(), 4)
  assert.doesNotMatch(await sheet.innerText(), /##|\*\*/)
  assert.ok(await loc('.studio-sheet-body').evaluate(e => e.scrollHeight <= e.clientHeight + 1), 'show all four captions and bubbles')
  await layout('WebP comic', 'audio-comic')
  assert.equal(new Set(calls).size, 9)
  assert.equal(tts.length, 9)
  assert.equal(images.length, 4)
  assert.equal((await read(art)).items.length, 9)
  audit(dir, 6)
  await click('删除', sheet)
  const removed = wait(art + '/' + comic.id, 'DELETE')
  await click('确认删除')
  assert.equal((await removed).status(), 204)
  await sheet.waitFor({ state: 'hidden' })
  assert.equal((await read(art)).items.length, 8)
  audit(dir, 2)
  await click('长文对话')
  const failed = wait('/v3/studio/chat')
  await box.fill('测试上游中断')
  await box.press('Enter')
  assert.match(await (await failed).text(), /event: error/)
  await loc('.studio-log [role="alert"]').getByText('生成服务暂不可用，请稍后重试。').waitFor()
  for (const [width, height] of [[1024, 768], [390, 844]]) {
    await page.setViewportSize({ width, height })
    const tabs = page.getByRole('group', { name: 'Studio 分区' })
    const pick = page.getByRole('button', { name: '选择来源', exact: true })
    if (await pick.count()) await pick.click()
    await layout('来源' + width)
    for (const pane of ['长文对话', '创作台']) { await click(pane, tabs); await layout(pane + width) }
  }
  assert.equal((await read('/v3/entitlements')).ai_used, 16)
  const nonstream = await post('/v3/studio/chat', { ...one, stream: false })
  assert.equal(nonstream.mode, 'model')
  assert.equal(nonstream.reply, turns[2].reply)
  assert.equal(nonstream.sources_used, 2)
  assert.deepEqual(nonstream.citations.map(c => c.ref), one.source_refs)
  const extra = await import('./e2e_v3_studio_extra.mjs')
  await extra.proveQueue({ page, errors })
  await extra.proveAudio({ page, note: title, audioTitle: made[0].title })
  await page.setViewportSize({ width: 1440, height: 900 })
  for (let i = 0; i < 46; i++) await post('/v3/documents', { kind: 'note', title: '补充笔记 ' + i, markdown: '光路' })
  await page.reload({ waitUntil: 'networkidle' })
  if (await loc('.studio-sheet').count()) await page.keyboard.press('Escape')
  await loc('.studio-sheet').waitFor({ state: 'hidden' })
  if (await page.getByRole('button', { name: '选择来源', exact: true }).count()) await click('选择来源')
  await click('全选')
  assert.equal(await loc('.studio-source input:checked').count(), 50)
  assert.ok(await loc('.studio-source input:disabled').count() > 0)
  assert.equal(await box.getAttribute('maxlength'), '4000')
  await page.setViewportSize({ width: 800, height: 1280 })
  await page.goto(base + '/#/learn?doc=' + doc.id + '&source=' + src.source_id, { waitUntil: 'networkidle' })
  assert.equal(await loc('.split-pane:visible').count(), 2)
  await loc('.note-pane .note-studio-trigger').waitFor()
  await layout('portrait split toolbar')
  assert.deepEqual(errors, [])
  console.log('PASS live Studio, all nine artifacts, JWT media, FSRS, error event, zero console/page/HTTP errors')
}, peer, { chatModel: 'qwen3.8-flash', tokenPlan: true })
