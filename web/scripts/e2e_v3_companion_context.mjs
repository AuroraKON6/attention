// Production build, Chrome, real JWT HTTP/WS, disposable SQLite. Only the model is on loopback.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-lumina-v3-companion-context/screenshots')
const example = '小林骑车去图书馆，12 分钟骑了 3 千米。'
const question = '这个笔记是什么意思'
const note = [
  '## 从骑车去图书馆说起', '', example,
  '如果用同样的速度继续骑，1 小时能骑多远？',
  '', '## 先把单位换成小时', '',
  '12 分钟是 1 小时的五分之一。要算出一小时的路程，可以把 3 千米乘以 5。',
  '', '平均速度等于总路程除以总时间。', '',
  '## 留给自己的问题', '', '回程还是 3 千米，中途等了两次红灯，一共用时 15 分钟。平均速度会怎么变？',
].join('\n')
const second = '光从空气斜射入水中时，传播方向会发生改变。'
const article = '白光经过三棱镜后会分散成不同颜色的光。'
const forbidden = /barge_in|concept|excerpt|study_data|note_title|note_content|source_title|source_content/i

function model(path, body, res, calls) {
  const { messages } = body
  const data = JSON.parse(messages.at(-1).content.split('\n')[1])
  const { question: q, note_title: title, note_content: text } = data
  let answer
  if (q === question && text?.includes(example)) {
    answer = [
      '### ' + title, '', text.split('\n')[2], '这里问的是按这个速度，一小时能骑多远。',
      '', '- 把 12 分钟换成 **0.2 小时**。', '- 平均速度 $v=\\frac{3}{0.2}=15$ 千米/时。',
      '', '回程多等了两次红灯，你觉得平均速度会变大还是变小？',
    ].join('\n')
  } else if (text === second) {
    answer = q === '这个呢' && messages.at(-2)?.content.includes('折射')
      ? '举个例子，插进水里的筷子看起来像折弯了一样。' : '《' + title + '》讲的是折射。' + text
  } else if (data.source_content) {
    answer = '《' + data.source_title + '》写道，' + data.source_content
  } else if (q === '再讲一遍') {
    answer = '由于提供的学习资料中 "concept" 和 "excerpt" 字段均为空，无法读取 <study_data>。'
  } else {
    answer = '我们来看一个新问题。'
  }
  calls.push({ messages, data, answer })
  if (q === '模拟失败') return res.writeHead(503).end()
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const emit = content => res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
  if (q === '中途打断') {
    emit('正在讲解，请打断我。')
    return
  }
  for (let i = 0; i < answer.length; i += 11) emit(answer.slice(i, i + 11))
  res.end('data: [DONE]\n\n')
}

await withServer(async ({ browser, base, token, api, read, calls, issue }) => {
  const post = (path, data) => api('/v3/' + path, data, 'POST', 'unified')
  const first = await post('documents', { kind: 'note', title: '骑车时的平均速度', markdown: note })
  const other = await post('documents', { kind: 'note', title: '观察光的折射', markdown: second })
  const source = await post('sources', { kind: 'article', title: '光的色散', text: article })
  const page = await browser.newPage({ viewport: { width: 1540, height: 960 }, deviceScaleFactor: 2, locale: 'zh-CN' })
  page.setDefaultTimeout(10000)
  const paths = [], errors = [], frames = [], sockets = [], finals = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('request', req => paths.push(new URL(req.url()).pathname))
  page.on('response', res => { if (res.status() >= 400) errors.push([new URL(res.url()).pathname, res.status()]) })
  page.on('websocket', ws => {
    sockets.push(ws)
    ws.on('framesent', e => {
      const frame = JSON.parse(e.payload)
      if (frame.type === 'user_utterance') frames.push(frame)
    })
    ws.on('framereceived', e => {
      const frame = JSON.parse(e.payload)
      if (frame.type === 'tutor_reply' && frame.payload.final) finals.push(frame)
    })
  })
  const loc = s => page.locator(s)
  const go = params => page.goto(base + '/#/learn' + (params ? '?' + params : ''))
  async function toggle() {
    await loc('[data-tools-trigger]:visible').click()
    await page.getByRole('menuitemcheckbox', { name: '陪学模式' }).click()
  }
  async function ask(text) {
    const i = calls.length
    const reply = loc('.msg-tutor').nth(await loc('.msg-tutor').count())
    await loc('.composer-input').fill(text)
    await loc('.composer button[type=submit]').click()
    await reply.waitFor()
    if (text === '中途打断') {
      await loc('.barge-btn').click()
      await reply.locator('.msg-tag').waitFor()
      await loc('.barge-latency').filter({ hasText: /上次打断 \d+ ms/ }).waitFor()
    } else {
      await loc('.barge-btn:disabled').waitFor()
      await reply.locator('.caret').waitFor({ state: 'detached' })
      assert.equal(finals.at(-1)?.turn_id, frames.at(-1).turn_id)
      assert.equal(finals.at(-1).payload.error, text === '模拟失败' ? 'upstream_failed' : undefined)
    }
    assert.equal(calls.length, i + 1)
    const payload = frames.at(-1).payload
    assert.equal(payload.text, text)
    assert.ok(payload.seconds > 0)
    assert.equal(calls[i].data.question, text)
    assert.doesNotMatch(await loc('body').innerText(), forbidden)
    return { ...calls[i], payload, reply }
  }

  await page.addInitScript(t => {
    if (!localStorage.getItem('lumina_bearer_token')) localStorage.setItem('lumina_bearer_token', t)
  }, token)
  await go()
  await loc('.note-empty').waitFor()
  await page.waitForLoadState('networkidle')
  assert.deepEqual(paths.filter(p => /CompanionMode|OrbStage|VrmStage|three\.module/i.test(p)), [])
  assert.equal(sockets.length, 0)
  assert.equal((await read('/health')).active_ws_connections, 0)
  console.log('PASS cold #/learn with 0 companion assets and 0 WebSockets')

  await go('doc=' + first.id)
  await loc('.cm-line').filter({ hasText: example }).waitFor()
  assert.equal(sockets.length, 0)
  await toggle()
  await loc('.stage-status.is-open').waitFor()
  assert.equal(await loc('.stage-name').innerText(), '林溪')
  const one = await ask(question)
  assert.equal(one.payload.doc_id, first.id)
  assert.equal(one.data.note_title, first.title)
  assert.equal(one.data.note_content, note)
  assert.match(one.messages[0].content, /林溪/)
  assert.match(one.messages[0].content, /严禁.*内部字段名/)
  assert.match(await loc('.dock').innerText(), /已同步当前笔记/)
  assert.equal(await loc('.barge-latency').innerText(), '支持随时打断')
  await one.reply.locator('.rich-md .katex').waitFor()
  assert.equal(await one.reply.locator('h3').innerText(), first.title)
  assert.equal(await one.reply.locator('li').count(), 2)
  assert.equal(await one.reply.locator('br').count(), 1)
  assert.ok((await one.reply.innerText()).includes(example))
  assert.doesNotMatch(await one.reply.innerText(), /###|\$/)
  await page.evaluate(() => document.fonts.ready)
  await page.mouse.move(2, 2)
  await loc('.toast').first().waitFor({ state: 'hidden' })
  assert.deepEqual(await loc('html,.dock,.chat,.msg-tutor,.rich-md').evaluateAll(els =>
    els.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)), [])
  await mkdir(shots, { recursive: true })
  await page.screenshot({ path: join(shots, 'companion-reads-note.jpg'), quality: 95, animations: 'disabled', caret: 'hide' })
  console.log('PASS 林溪 received saved title and Markdown, rendered heading, list, line break and KaTeX')

  await go('doc=' + other.id)
  await loc('.cm-line').filter({ hasText: second }).waitFor()
  const two = await ask('这篇讲的是什么？')
  assert.equal(two.payload.doc_id, other.id)
  assert.deepEqual(two.data, { question: two.payload.text, note_title: other.title, note_content: second })
  assert.ok((await two.reply.innerText()).includes(second))
  const follow = await ask('这个呢')
  const pair = [{ role: 'user', content: two.payload.text }, { role: 'assistant', content: two.answer }]
  assert.deepEqual(follow.payload.history.slice(-2), pair)
  assert.deepEqual(follow.messages.slice(1, -1), follow.payload.history.slice(-8))
  assert.match(await follow.reply.innerText(), /筷子/)
  assert.equal(sockets.length, 1)
  console.log('PASS route switch in same WS and follow-up with paired history at loopback model')

  await go('source=' + source.source_id)
  await loc('.reader-article').waitFor()
  await loc('.dock').getByText('已同步当前资料').waitFor()
  const reading = await ask('讲义呢？')
  assert.equal(reading.payload.source_id, source.source_id)
  assert.equal(reading.payload.doc_id, undefined)
  assert.deepEqual(reading.data, { question: '讲义呢？', source_title: source.title, source_content: article })
  await ask('中途打断')
  await ask('模拟失败')
  const retry = await ask('举个例子')
  assert.doesNotMatch(JSON.stringify(retry.payload.history), /中途打断|正在讲解|模拟失败/)
  assert.equal(retry.payload.history.at(-1).content, reading.answer)
  assert.equal(sockets.length, 1)
  console.log('PASS article context and exclusion of interrupted and failed turns')

  await go()
  await loc('.dock').getByText('打开笔记后可直接针对内容提问').waitFor()
  const plain = await ask('问个新问题')
  assert.deepEqual(plain.data, { question: '问个新问题' })
  const long = '例'.repeat(1199) + '📘'
  await ask(long + '结尾')
  const echo = await ask('再讲一遍')
  assert.equal(echo.payload.history.length, 12)
  assert.equal(echo.payload.history[0].content, two.payload.text)
  assert.equal(echo.payload.history.at(-2).content, long)
  assert.deepEqual(echo.messages.slice(1, -1), echo.payload.history.slice(-8))
  assert.match(await echo.reply.innerText(), /最想弄懂哪一句/)
  console.log('PASS 6 complete pairs, 1200 code points, 8 model messages, streamed model label echo hidden')
  await toggle()
  await loc('.dock').waitFor({ state: 'detached' })
  await page.evaluate(t => localStorage.setItem('lumina_bearer_token', t), issue('another-user'))
  await page.reload()
  await loc('.note-empty').waitFor()
  await toggle()
  await loc('.stage-status.is-open').waitFor()
  assert.equal(await loc('.msg-user,.msg-tutor').count(), 0)
  const fresh = await ask('你好')
  assert.deepEqual(fresh.payload.history, [])
  assert.equal(fresh.messages.length, 2)
  assert.notEqual(frames.at(-2).session_id, frames.at(-1).session_id)
  await toggle()
  await loc('.dock').waitFor({ state: 'detached' })
  await page.waitForLoadState('networkidle')
  assert.equal((await read('/health')).active_ws_connections, 0)
  assert.deepEqual(errors, [])
  console.log('PASS question-only payload, new JWT session without old chat, no page errors, 0 WS after close')
}, model)
