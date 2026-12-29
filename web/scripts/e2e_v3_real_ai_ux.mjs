// Production Chrome + JWT Uvicorn + disposable SQLite. Only the external DashScope peer
// is controlled. No paid calls, user notes, browser request interception or standing keys.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-lumina-v3-real-ai-fix/screenshots')
await mkdir(shots, { recursive: true })
const chatModel = 'qwen3.8-flash'
const speechModel = 'qwen-audio-3.0-tts-plus'
const quote = '幂等性意味着同一笔订单重复提交，最终只产生一次发货结果。'
const cards = [
  { title: '幂等性', summary: '同一请求执行多次，最终结果保持一致。订单编号可以用来识别重复的发货请求。', tags: ['分布式系统', '可靠性'] },
  { title: '状态一致性', summary: '订单和回执需要一一对应。只有两边的记录相符，才能确认该笔订单已经交付。', tags: ['数据一致性'] },
  { title: '延迟与超时', summary: '超时表示还没有收到结果。区分等待和失败，才能避免在结果未知时重复执行。', tags: ['网络', '故障恢复'] },
]
const note = [
  '## 为什么重复请求很常见？', '',
  '闲鱼订单提交后，网络可能暂时断开。即使页面没有收到确认，服务器也可能已经完成交付。', '',
  '## 同一订单，只有一次结果', '', quote, '',
  '订单编号把请求和回执关联起来。再次收到相同的编号时，可以返回已有结果。', '',
  '## 思考题', '', '如果两位买家购买了相同的商品，仅凭商品名称能区分两次请求吗？',
].join('\n')
const articleTitle = '从一笔订单理解可靠交付'
const article = [
  '# ' + articleTitle, '', '一次点击发出了请求。如果确认消息丢失，重试会不会让买家收到两份相同的内容？', '',
  '## 重试与幂等性', '', quote, '',
  '> 超时只说明还没有收到回复，不能证明上一次请求失败了。', '',
  '### 三个观察角度', '', '- 请求如何识别同一笔订单', '- 回执能否证明这次交付', '- 结果未知时怎样核对', '',
  '~~~python', '# 用订单编号查找回执', 'receipt = deliveries.get(order_id)', '~~~', '',
  ...Array.from({ length: 58 }, (_, i) => '## 情境 ' + (i + 1) + ' · 交付记录\n\n' + cards[i % 3].summary + '\n\n' +
    '用两笔同时到达的订单举例。商品名称相同，购买人和订单编号不同。比较每一条请求对应的状态和时间，思考如何判断它是否已经得到处理。'),
].join('\n')

function peer(path, body, res, calls) {
  calls.push({ path, body })
  if (!body.stream && body.messages?.[0]?.content.includes('学习助手')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(['《订单重试与幂等性》的核心是什么？', '《请求超时》与重试有何关系？', '怎样用订单编号识别重复交付？']) } }] }))
  }
  if (path.endsWith('/SpeechSynthesizer')) {
    assert.equal(body.model, speechModel)
    const wav = Buffer.alloc(16044)
    wav.write('RIFF')
    wav.writeUInt32LE(wav.length - 8, 4)
    wav.write('WAVEfmt ', 8)
    for (const [i, n] of [[16, 16], [20, 1], [22, 1], [24, 8000], [28, 16000], [32, 2], [34, 16]]) wav.writeUInt16LE(n, i)
    wav.write('data', 36)
    wav.writeUInt32LE(wav.length - 44, 40)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ output: { audio: { data: wav.toString('base64') } } }))
    return
  }
  assert.equal(body.model, chatModel)
  assert.equal(body.enable_thinking, false)
  const data = JSON.parse(body.messages.at(-1).content.split('\n')[1])
  if (body.stream) {
    assert.ok(data.excerpt.includes(quote))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunks = [
      '想象你在快递柜连续按了两次取件键。', '第一次打开柜门，第二次只会告诉你门已经开了。',
      '你不会因此多拿到一份包裹。', '\n\n订单编号就像取件码。', '系统先核对编号和已有回执，',
      '遇到同一笔订单，只返回之前的结果。', '这就是幂等性。',
    ]
    const send = () => {
      if (!chunks.length) return res.end('data: [DONE]\n\n')
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: chunks.shift() } }] }) + '\n\n')
      setTimeout(send, 80)
    }
    send()
    return
  }
  let content
  if (body.response_format) {
    assert.equal(body.response_format.type, 'json_object')
    assert.ok(data.material.includes(quote))
    content = JSON.stringify({ concepts: cards })
  } else {
    assert.equal(Object.keys(data.excerpts).length, 8)
    content = [
      '闲鱼订单的可靠交付，关键在于让每笔订单都能找到唯一对应的回执。[1]',
      '', '为什么不能直接重试？',
      '• 网络超时只代表没有收到回复。第一次提交可能已经成功！此时要先核对原订单的交付状态。[2][3]',
      '• 如果订单已经完成，直接返回原回执。重复提交不会造成重复发货，这就是幂等性。[4]',
      '', '核对依据',
      '订单编号用于区分相同商品的不同交易。可参照资料中的示例记录 /study/orders/receipt.md。[5]',
    ].join('\n')
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ choices: [{ message: { content } }] }))
}

await withServer(async ({ browser, base, token, pdfFile, api, read, calls }) => {
  const post = (path, body) => api(path, body, 'POST', 'unified')
  const doc = await post('/v3/documents', { kind: 'note', title: '订单重试与幂等性', markdown: note, tags: ['可靠交付', '系统设计'] })
  const topics = ['订单与回执', '请求超时', '网络重试', '唯一标识', '状态核对', '重复消息', '可靠交付', '结果确认', '数据一致性',
    '交付记录', '异常处理', '去重策略', '请求与响应', '等待时间', '延迟确认', '并发订单', '重放与去重']
  for (const title of topics) await post('/v3/documents', {
    kind: 'note', title, markdown: '闲鱼订单需要逐笔核对回执。网络超时仍可能交付成功。' + quote +
      '订单编号区分不同交易。示例记录 /study/orders/receipt.md。',
  })
  const page = await browser.newPage({ viewport: { width: 1540, height: 960 }, deviceScaleFactor: 2, locale: 'zh-CN' })
  page.setDefaultTimeout(12000)
  const paths = [], frames = [], deltas = [], errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
  page.on('request', req => paths.push(new URL(req.url()).pathname))
  page.on('response', res => { if (res.status() >= 400) errors.push([new URL(res.url()).pathname, res.status()]) })
  page.on('websocket', ws => {
    paths.push('WS')
    ws.on('framesent', e => frames.push(JSON.parse(e.payload)))
    ws.on('framereceived', e => {
      const frame = JSON.parse(e.payload)
      if (frame.type === 'tutor_reply' && !frame.payload.final) deltas.push(frame.payload.delta)
    })
  })
  await page.addInitScript(t => localStorage.setItem('lumina_bearer_token', t), token)
  const loc = s => page.locator(s)
  const btn = (name, parent = page) => parent.getByRole('button', { name, exact: true })
  const click = (name, parent) => btn(name, parent).click()
  const wait = (path, method = 'POST') => page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === method)
  const shot = async name => {
    await page.evaluate(() => document.fonts.ready)
    await loc('.toast').first().waitFor({ state: 'hidden' })
    await page.mouse.move(1, 1)
    const bad = await loc('html,.pane-head,.ask-panel,.concept-panel,.reader-article,.index-ai').evaluateAll(elements =>
      elements.filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1).map(e => e.className))
    assert.deepEqual(bad, [])
    assert.deepEqual(errors, [])
    await page.screenshot({ path: join(shots, name + '.jpg'), quality: 94, animations: 'disabled', caret: 'hide' })
  }
  await page.goto(base + '/#/learn')
  await loc('.note-empty').waitFor()
  await page.waitForLoadState('networkidle')
  assert.deepEqual(paths.filter(p => /WS|VrmStage|OrbStage|three|katex|PdfReader|pdf\.worker|AskPanel|NoteEditor|ConceptDock|LatticeLoader/i.test(p)), [])
  assert.equal((await read('/health')).active_ws_connections, 0)
  await page.goto(base + '/#/index')
  await loc('.search-input').fill('闲鱼')
  const response = wait('/v3/search/ask')
  await click('让 AI 综合回答')
  assert.equal((await response).status(), 200)
  assert.equal((await (await response).json()).mode, 'model')
  await loc('.index-ai-ref').first().waitFor()
  assert.equal(await loc('.index-ai-ref').count(), 5)
  assert.match(await loc('.index-ai-text').innerText(), /为什么不能直接重试？/)
  await shot('01-search-ai-answer')
  console.log('PASS cold workbench, 18 notes, 8 excerpts, multi-sentence answer HTTP 200')

  const path = '/v3/documents/' + doc.id
  await page.goto(base + '/#/learn?doc=' + doc.id)
  const editor = loc('.cm-content')
  const line = loc('.cm-line').filter({ hasText: quote })
  await line.waitFor()
  assert.equal(paths.includes('WS'), false)
  const selectNote = async () => {
    await line.scrollIntoViewIfNeeded()
    const box = await line.evaluate(el => {
      const range = document.createRange()
      range.selectNodeContents(el)
      return range.getBoundingClientRect().toJSON()
    })
    const y = box.top + box.height / 2
    await page.mouse.move(box.left + 1, y)
    await page.mouse.down()
    await page.mouse.move(box.right - 1, y, { steps: 12 })
    await page.mouse.up()
    await loc('.selection-ai').waitFor()
  }
  await selectNote()
  await page.keyboard.press('ArrowLeft')
  await loc('.selection-ai').waitFor({ state: 'hidden' })
  await selectNote()
  await click('侧栏追问', loc('.selection-ai'))
  await click('用大白话讲', loc('.ask-panel'))
  await waitForAnswer()
  async function waitForAnswer() {
    await btn('停止生成').waitFor()
    await btn('一键插入笔记').waitFor()
  }
  assert.equal(frames[0].payload.doc_id, doc.id)
  assert.equal(frames[0].payload.selection, quote)
  assert.ok(deltas.length >= 3)
  assert.equal((await read(path)).markdown, note)
  await shot('02-note-selection-ai')
  const speech = wait('/v3/ai/tts')
  await click('朗读回答')
  assert.equal((await speech).headers()['content-type'], 'audio/wav')
  await btn('朗读回答').waitFor()
  const saved = wait(path, 'PATCH')
  await click('一键插入笔记')
  const updated = (await (await saved).json()).markdown
  assert.ok(updated.includes(quote + '\n> **AI 讲解**：想象'))
  const undo = async () => {
    const patch = wait(path, 'PATCH')
    await editor.focus()
    await page.keyboard.press('ControlOrMeta+z')
    assert.equal((await (await patch).json()).markdown, note)
  }
  await undo()
  await click('收起导师')
  await click('AI 助手')
  await click('总结要点')
  await waitForAnswer()
  assert.equal(frames.at(-1).payload.doc_id, doc.id)
  assert.equal(frames.at(-1).payload.selection, undefined)
  await click('收起导师')
  await click('提炼知识点', loc('.note-pane'))
  await loc('.concept-card').nth(1).click()
  const outline = wait(path, 'PATCH')
  await click('插入笔记大纲')
  const expanded = (await (await outline).json()).markdown
  assert.ok(expanded.includes('## 幂等性') && !expanded.includes('## 状态一致性'))
  await undo()
  console.log('PASS selection, real WS streaming, TTS decoding, whole-note question, selective outline, single undo')

  const file = join(dirname(pdfFile), articleTitle + '.md')
  await writeFile(file, article)
  await loc('.library-sources [aria-label="添加资料"]').click()
  await click('资料文本')
  const chooser = page.waitForEvent('filechooser')
  await click('选择本地文件')
  await (await chooser).setFiles(file)
  const imported = wait('/v3/sources')
  await click('导入')
  const source = await (await imported).json()
  assert.equal(source.kind, 'article')
  assert.ok(source.unit_count > 100)
  await loc('.reader-article pre').waitFor()
  assert.equal(await loc('.reader-article h1').count(), 1)
  assert.equal(await loc('.reader-article [data-block]').count(), source.unit_count)
  assert.doesNotMatch(await loc('.source-pane').innerText(), /盲区/)
  assert.equal((await read('/v3/graph?kind=concept')).nodes.length, 0)
  await click('提炼知识点', loc('.source-pane'))
  await loc('.concept-card').nth(2).waitFor()
  await shot('03-clean-md-reader')
  await loc('.concept-card').nth(0).click()
  const enrolled = wait('/v3/ai/concepts/review')
  await click('加入复习')
  assert.equal((await (await enrolled).json()).enrolled, 2)
  assert.deepEqual((await read('/reviews/due')).items.map(n => n.concept_key).sort(), cards.slice(1).map(c => c.title).sort())
  const paragraph = loc('.reader-article p').filter({ hasText: quote }).first()
  await paragraph.evaluate(el => window.getSelection().selectAllChildren(el))
  await click('AI 讲解', loc('.reader-selection'))
  await btn('插入讲解').waitFor()
  assert.ok(frames.at(-1).payload.annotation_id)
  const annotation = wait(path, 'PATCH')
  await click('插入讲解')
  assert.match((await (await annotation).json()).markdown, /lumina:\/\/annotation\/.*\n\n\*\*AI 讲解\*\*/)
  assert.equal((await read('/v3/entitlements')).ai_used, 8)
  assert.equal(calls.length, 8)
  console.log('PASS long local Markdown, article AI, linked insertion, explicit review, 8 metered peer calls with library suggestions')

  const graph = await read('/v3/graph?kind=concept')
  assert.equal(graph.nodes.length, 2)
  assert.deepEqual(graph.edges, [])
  await page.goto(base + '/#/graph?kind=concept')
  await loc('.graph-canvas--3d').waitFor()
  await loc('.kg-label-text').filter({ hasText: '状态一致性' }).first().waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS only selected review concepts in an edge-free 3D graph')

  const legacy = await post('/sources', { kind: 'markdown', title: '旧版讲义',
    text: '工作目录是 /STUDY/Notes 。请先阅读以下文件，再开始练习。\n\n请先读以下文件：阅读材料。' })
  await page.goto(base + '/#/learn?source=' + legacy.source_id)
  await page.reload()
  await loc('.source-pane .note-text').first().waitFor()
  assert.equal(await loc('.source-pane .note-title').count(), 0)
  assert.doesNotMatch(await loc('.source-pane').innerText(), /盲区/)
  await click('资料选项')
  const copied = wait('/v3/documents')
  await page.getByRole('menuitem', { name: '复制为笔记' }).click()
  assert.doesNotMatch((await (await copied).json()).markdown, /^## /m)
  assert.deepEqual(errors, [])
  console.log('PASS legacy prefix suppression and clean copy, no console or HTTP errors')
}, peer, { chatModel, speechModel })

await withServer(async ({ browser, base, token, api, read, calls }) => {
  const doc = await api('/v3/documents', {
    kind: 'note', title: '本机学习', markdown: '# 介质与光速\n\n光进入不同介质时传播速度会发生变化。\n\n~~~\n## 示例代码\n~~~',
  }, 'POST', 'unified')
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' })
  phone.setDefaultTimeout(10000)
  const errors = []
  phone.on('pageerror', e => errors.push(e.message))
  phone.on('response', r => { if (r.status() >= 400 || r.url().endsWith('/ai/tts')) errors.push(r.status()) })
  await phone.addInitScript(t => {
    localStorage.setItem('lumina_bearer_token', t)
    // Observe browser speech fallback without producing sound on the host.
    speechSynthesis.speak = utterance => { window.spoken = utterance.text; utterance.onend?.() }
  }, token)
  await phone.goto(base + '/#/learn?doc=' + doc.id)
  await phone.locator('.cm-content').waitFor()
  const tap = name => phone.getByRole('button', { name, exact: true }).tap()
  await tap('提炼知识点')
  await phone.locator('.concept-card').waitFor()
  assert.equal(await phone.locator('.concept-card').count(), 1)
  await tap('关闭知识点')
  assert.equal((await read('/health')).active_ws_connections, 0)
  await tap('AI 助手')
  await tap('用大白话讲')
  await phone.locator('.ask-reply small').getByText('本地提示').waitFor()
  await tap('朗读回答')
  await phone.waitForFunction(() => window.spoken?.includes('介质与光速'))
  assert.equal((await read('/v3/entitlements')).ai_used, 0)
  assert.deepEqual(calls, [])
  assert.deepEqual(errors, [])
  console.log('PASS phone emulation, offline headings, local note tutor and browser speech dispatch, zero AI quota')
}, undefined, { localOnly: true })

const dockDir = join(root, '.orch/runs/run-lumina-v3-concept-dock/screenshots')
await mkdir(dockDir, { recursive: true })
const dockCards = [
  { title: '幂等性', summary: '同一请求执行多次，最终结果保持一致。', tags: ['可靠性'] },
  { title: '唯一编号', summary: '订单编号用来认出重复的发货请求。', tags: ['标识'] },
  { title: '超时未知', summary: '超时只说明还没有收到回复。', tags: ['故障'] },
]
const plans = []
let extractDone = 0
function dockPeer(path, body, res, calls) {
  calls.push({ path, body })
  if (!body?.response_format) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: '不使用' } }] }))
    return
  }
  const plan = plans.shift() || { kind: 'cards' }
  return (async () => {
    const started = Date.now()
    if (plan.gate) await Promise.race([plan.gate, new Promise(r => setTimeout(r, 15000))])
    const left = (plan.minMs || 0) - (Date.now() - started)
    if (left > 0) await new Promise(r => setTimeout(r, left))
    const concepts = plan.kind === 'empty' ? [] : plan.kind === 'late'
      ? [{ title: '迟到概念', summary: '这条结果不应写回界面。', tags: ['隔离'] }]
      : plan.kind === 'fail' ? null : dockCards
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: concepts ? JSON.stringify({ concepts }) : '{}' } }] }))
    extractDone += 1
  })()
}
function hold(kind) {
  let release
  const gate = new Promise(r => { release = r })
  plans.push({ kind, gate, minMs: 800 })
  return release
}

await withServer(async ({ browser, base, token, api }) => {
  const post = (path, body) => api(path, body, 'POST', 'unified')
  const paras = Array.from({ length: 24 }, (_, i) => `第 ${i + 1} 段。同一订单重复提交，最终只保留一次发货结果。`).join('\n\n')
  const origin = await post('/v3/documents', { kind: 'note', title: '原笔记', markdown: paras })
  const otherBody = ['另一篇笔记的正文，切换后仍可继续阅读和滚动。',
    ...Array.from({ length: 16 }, (_, i) => `切换后的第 ${i + 1} 段。右侧仍在提炼，这里可以继续上下滚动阅读。`)].join('\n\n')
  const other = await post('/v3/documents', { kind: 'note', title: '另一篇笔记', markdown: otherBody })
  await post('/v3/documents', { kind: 'note', title: '短笔记', markdown: '1111' })
  await post('/v3/documents', { kind: 'note', title: '失败笔记', markdown: '这里用来观察提炼失败后的中文提示。' })
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2, locale: 'zh-CN' })
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('console', msg => {
    if (msg.type() !== 'error' || /extract-concepts|502|Failed to load resource/.test(msg.text())) return
    errors.push(msg.text())
  })
  page.on('response', res => {
    if (res.status() < 400 || new URL(res.url()).pathname.endsWith('/ai/extract-concepts')) return
    errors.push([new URL(res.url()).pathname, res.status()])
  })
  await page.addInitScript(t => localStorage.setItem('lumina_bearer_token', t), token)
  const click = name => page.getByRole('button', { name, exact: true }).click()
  const shot = async (name, animate) => {
    await page.evaluate(() => document.fonts.ready)
    await page.locator('.toast').first().waitFor({ state: 'hidden' }).catch(() => {})
    await page.mouse.move(4, 4)
    const bad = await page.locator('html,.pane-head,.concept-dock,.concept-panel').evaluateAll(elements =>
      elements.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.className))
    assert.deepEqual(bad, [])
    await page.screenshot({ path: join(dockDir, name), quality: 94, animations: animate ? 'allow' : 'disabled', caret: 'hide' })
  }
  const release = hold('cards')
  await page.goto(base + '/#/learn?doc=' + origin.id)
  await page.locator('.cm-line', { hasText: /^第 1 段。/ }).waitFor()
  await page.locator('.tree-main[title="另一篇笔记"]').waitFor()
  const pending = page.waitForResponse(r => r.url().endsWith('/v3/ai/extract-concepts'))
  const before = extractDone
  await click('提炼知识点')
  await page.locator('.concept-dock').waitFor()
  assert.equal(await page.locator('.concept-overlay, [aria-modal="true"]').count(), 0)
  const scroll = page.locator('.note-pane .note-scroll')
  await scroll.evaluate(el => { el.scrollTop = 0 })
  await page.locator('.note-pane .cm-content').hover()
  await page.mouse.wheel(0, 720)
  assert.ok(await scroll.evaluate(el => el.scrollTop) > 40)
  const box = await page.locator('.cm-content').boundingBox()
  await page.mouse.click(box.x + 28, box.y + 36)
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.cm-content')), true)
  assert.equal(await page.evaluate(() => {
    const el = document.querySelector('.cm-content')
    const rect = el.getBoundingClientRect()
    return !document.elementFromPoint(rect.left + 24, rect.top + 28)?.closest('.concept-overlay, .concept-dock')
  }), true)
  await page.locator('.tree-main[title="另一篇笔记"]').click()
  await page.waitForURL(url => url.hash.includes(other.id))
  await page.locator('.cm-content').getByText('另一篇笔记的正文').waitFor()
  await page.locator('.note-pane .note-scroll').evaluate(el => { el.scrollTop = 320 })
  assert.ok(await page.locator('.note-pane .note-scroll').evaluate(el => el.scrollTop) > 40)
  assert.equal(extractDone, before)
  await page.locator('.concept-source').filter({ hasText: '《原笔记》' }).waitFor()
  await page.locator('.lattice-loader[data-status="working"]').waitFor()
  await page.getByText('可自由切换笔记或滚动阅读，完成后自动展示').waitFor()
  await shot('concept-dock-running-while-switched.jpg', true)
  release()
  assert.equal((await pending).status(), 200)
  await page.locator('.concept-card').nth(2).waitFor()
  await page.getByRole('button', { name: '回到原笔记', exact: true }).click()
  await page.locator('.cm-line', { hasText: /^第 24 段。/ }).waitFor()
  await shot('concept-dock-done.jpg', false)
  console.log('PASS non-blocking dock: scroll and switch notes before extract finishes')

  plans.push({ kind: 'empty' })
  await page.locator('.tree-main[title="短笔记"]').click()
  await page.locator('.cm-content').getByText('1111', { exact: true }).waitFor()
  const emptyWait = page.waitForResponse(r => r.url().endsWith('/v3/ai/extract-concepts'))
  await click('提炼知识点')
  const empty = await emptyWait
  assert.equal(empty.status(), 200)
  assert.deepEqual((await empty.json()).concepts, [])
  await page.getByText('这篇材料内容较少，暂未提炼出独立知识点。补充更多正文后再试即可。').waitFor()
  assert.equal(await page.getByText('upstream_failed').count(), 0)
  await shot('concept-dock-empty-short-note.jpg', false)
  console.log('PASS short note returns HTTP 200 and a Chinese empty state')

  plans.push({ kind: 'fail' })
  await page.locator('.tree-main[title="失败笔记"]').click()
  await page.locator('.cm-content').getByText('中文提示').waitFor()
  const failedWait = page.waitForResponse(r => r.url().endsWith('/v3/ai/extract-concepts'))
  await click('提炼知识点')
  assert.equal((await failedWait).status(), 502)
  await page.locator('.concept-dock [role="alert"]').getByText('AI 提炼服务暂时不可用，请稍后重试。').waitFor()
  assert.equal(await page.locator('.concept-dock').getByText('upstream_failed').count(), 0)
  plans.push({ kind: 'cards' })
  const retryWait = page.waitForResponse(r => r.url().endsWith('/v3/ai/extract-concepts'))
  await click('重试')
  assert.equal((await retryWait).status(), 200)
  await page.locator('.concept-card').first().waitFor()
  assert.equal(await page.locator('.concept-dock').getByText('upstream_failed').count(), 0)
  console.log('PASS 502 shows Chinese copy and retry recovers')
  await page.locator('.toast').first().waitFor({ state: 'hidden' })

  await page.route(/\/me$/, async route => {
    const json = await (await route.fetch()).json()
    json.user_id = 'other-user'
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) })
  })
  const releaseLate = hold('late')
  await page.locator('.tree-main[title="原笔记"]').click()
  await page.locator('.cm-line', { hasText: /^第 1 段。/ }).waitFor()
  await page.locator('.concept-dock').waitFor()
  const lateReq = page.waitForRequest(r => r.url().endsWith('/v3/ai/extract-concepts') && r.method() === 'POST')
  const lateDone = extractDone
  await click('提炼知识点')
  await lateReq
  await page.locator('.rail-user[title^="other-user"]').waitFor()
  await page.locator('.concept-dock').waitFor({ state: 'hidden' })
  assert.equal(extractDone, lateDone)
  releaseLate()
  const deadline = Date.now() + 5000
  while (extractDone === lateDone && Date.now() < deadline) await new Promise(r => setTimeout(r, 40))
  assert.ok(extractDone > lateDone)
  await page.waitForTimeout(300)
  assert.equal(await page.locator('.concept-dock').count(), 0)
  assert.equal(await page.getByText('迟到概念').count(), 0)
  assert.deepEqual(errors, [])
  console.log('PASS account switch clears the dock and drops the late response')
}, dockPeer, { chatModel })
