// Production Chrome, real JWT + Uvicorn + temporary SQLite. Only the model and WAV peers are controlled.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-lumina-v3-icap/screenshots')
await mkdir(shots, { recursive: true })
const paragraph = '边际成本指再多生产一件产品所增加的总成本。决定是否接下一笔订单时，要看这笔订单带来的额外收入能否覆盖新增成本。'
const note = [
  '## 多做一件，要花多少钱？', '', paragraph, '',
  '只要厂房还能容纳新增的生产任务，已经付过的租金就不会因为多做一件而改变。', '',
  '## 从一杯咖啡算起', '', '如果空闲时段多卖出一杯咖啡，咖啡豆、牛奶和纸杯的支出会变化。店租如何处理？',
].join('\n')
const replies = {
  explain: '把两种选择并排看：接下订单和放弃订单。两边都要付的费用在相减时抵消了，剩下的差额才是这次决定真正改变的成本。',
  simpler: '想象烤箱里还空着一个位置。多烤一块饼干，只需再添一份面团，原本就要用的那一炉电，不必再算一遍。',
  example: '做 10 个杯子共花 80 元，做 11 个共花 86 元。第 11 个杯子让支出增加了 6 元，接单时就用这 6 元和报价比较。',
  deeper: '当设备已满负荷时，再多一件也可能需要加班或租用设备，新增支出会突然跳升。',
  compare: '平均成本分摊所有支出，边际成本只看产量变化导致的支出变化。',
}
const answer = '多接一单时，我会把多赚的钱和多花的钱放在一起比较。原本就要付的房租可以先放在一边。'
const grade = { verdict: 'partly', feedback: '你抓住了比较增量这一步，也解释了为什么暂时不算房租。还可以补上这个判断成立的条件。',
  follow_up: '如果这一单恰好需要再租一间厂房，哪笔费用会变？' }
let cancelled = false
function peer(path, body, res, calls) {
  calls.push(body)
  if (path.endsWith('/generation')) {
    const wav = Buffer.alloc(44 + 8000 * 2 * 5)
    wav.write('RIFF')
    wav.writeUInt32LE(wav.length - 8, 4)
    wav.write('WAVEfmt ', 8)
    for (const [at, n] of [[16, 16], [20, 1], [22, 1], [24, 8000], [28, 16000], [32, 2], [34, 16]]) wav.writeUInt16LE(n, at)
    wav.write('data', 36)
    wav.writeUInt32LE(wav.length - 44, 40)
    for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.round(700 * Math.sin(i * .17)), i)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ output: { audio: { data: wav.toString('base64') } } }))
  }
  const data = JSON.parse(body.messages.at(-1).content.split('\n')[1])
  if (!body.stream) {
    assert.equal(body.response_format.type, 'json_object')
    assert.ok(data.section_text.includes(paragraph))
    assert.ok(data.answer.startsWith(answer))
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(grade) } }] }))
  }
  assert.equal(data.selection, '边际成本')
  assert.ok(data.passage.includes(paragraph))
  if (data.mode !== 'explain') assert.ok(JSON.stringify(data.previous).includes(replies.explain))
  const chunks = replies[data.mode].match(/.{1,13}/gu)
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  let timer
  res.on('close', () => {
    clearTimeout(timer)
    if (!res.writableEnded) cancelled = true
  })
  function send() {
    if (!chunks.length) return res.end('data: [DONE]\n\n')
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: chunks.shift() } }] }) + '\n\n')
    timer = setTimeout(send, 95)
  }
  send()
}

await withServer(async ({ browser, base, api, token, calls, read }) => {
  const post = (path, data) => api(path, data, 'POST', 'unified')
  const doc = await post('/v3/documents', { kind: 'note', title: '决策中的成本与收益', markdown: note, tags: ['微观经济学', '课堂笔记'] })
  const other = await post('/v3/documents', { kind: 'note', title: '课后练习', markdown: '核对成本变化。' })
  const source = await post('/v3/sources', { kind: 'article', title: '经济学原理 · 生产成本',
    text: ['# 如何做出生产决策', '## 产量和成本', paragraph, '## 短期与长期',
      '短期内，工厂的规模通常保持不变。企业可以调整原料的投入，也可以增加班次。',
      '长期看，管理者还能决定是否扩建厂房、购入设备或改变生产工艺。', '## 课堂讨论',
      '一条已经满载的生产线需要增加产量，哪些成本会改变？'].join('\n\n') })
  const url = base + '/#/learn?doc=' + doc.id
  const path = '/v3/documents/' + doc.id
  const errors = [], paths = [], patches = []
  async function open(tablet = false) {
    const viewport = tablet ? { width: 1024, height: 768 } : { width: 1440, height: 900 }
    const page = await browser.newPage({ viewport, deviceScaleFactor: 1.5, hasTouch: tablet, locale: 'zh-CN' })
    page.setDefaultTimeout(8000)
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
    page.on('response', r => { if (r.status() >= 400) errors.push([new URL(r.url()).pathname, r.status()]) })
    page.on('request', r => {
      paths.push(new URL(r.url()).pathname)
      if (r.method() === 'PATCH' && r.url().endsWith(path)) patches.push(r.postDataJSON())
    })
    page.on('websocket', () => paths.push('WS'))
    await page.addInitScript(t => {
      localStorage.setItem('lumina_bearer_token', t)
      const play = HTMLMediaElement.prototype.play
      const revoke = URL.revokeObjectURL
      window.revoked = []
      HTMLMediaElement.prototype.play = function () {
        window.clip = this
        window.clipURL = this.src
        return play.call(this)
      }
      URL.revokeObjectURL = url => { window.revoked.push(url); return revoke.call(URL, url) }
    }, token)
    return page
  }
  let page = await open()
  const loc = s => page.locator(s)
  const btn = (name, parent = page) => parent.getByRole('button', { name, exact: true })
  const click = (name, parent) => btn(name, parent).click()
  const line = text => loc('.cm-line').filter({ hasText: text }).first()
  const wait = (url, method = 'POST') => page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === method)
  async function layout(name) {
    await page.evaluate(() => document.fonts.ready)
    await loc('.toast').first().waitFor({ state: 'hidden' })
    if (name === 'recall-veil' || name === 'gloss-kept') {
      await line('多做一件').evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }))
    }
    await page.mouse.move(1, 1)
    const bad = await loc('html,.note-scroll,.pane-head,.cm-content,.icap,.icap-actions,.cm-callout,.icap textarea').evaluateAll(els =>
      els.filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1).map(e => [e.className, e.scrollWidth, e.clientWidth]))
    assert.deepEqual(bad, [])
    assert.deepEqual(errors, [])
    if (name) await page.screenshot({ path: join(shots, 'icap-' + name + '.jpg'), quality: 94, animations: 'disabled', caret: 'hide' })
  }
  async function select() {
    await line('边际成本指').click({ position: { x: 2, y: 10 } })
    await page.keyboard.press('Home')
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowRight')
    await loc('.selection-ai').waitFor()
    assert.equal(await page.evaluate(() => getSelection().toString()), '边际成本')
  }
  async function gloss() {
    await select()
    await click('原位解释', loc('.selection-ai'))
    await loc('.icap-gloss[aria-busy=true] .icap-layer').first().waitFor()
    await loc('.icap-gloss[aria-busy=false]').waitFor()
    assert.equal(await loc('.ask-panel').count(), 0)
    assert.equal(await loc('.cm-icap-term').textContent(), '边际成本')
    assert.ok((await loc('.icap-gloss').innerText()).includes(replies.explain))
  }
  async function save(action) {
    const patch = wait(path, 'PATCH')
    await action()
    return (await (await patch).json()).markdown
  }
  async function undo(markdown) {
    await loc('.cm-content').focus()
    assert.equal(await save(() => page.keyboard.press('ControlOrMeta+z')), markdown)
  }
  await page.goto(base + '/#/learn')
  await loc('.note-empty').waitFor()
  await page.waitForLoadState('networkidle')
  assert.deepEqual(paths.filter(p => /WS|VrmStage|OrbStage|three|graphcanvas|katex|pdf|labs|AskPanel|NoteEditor|icap/i.test(p)), [])
  assert.equal((await read('/health')).active_ws_connections, 0)
  console.log('PASS cold learn', paths.filter(p => p.startsWith('/assets/')))
  await page.goto(url)
  await gloss()
  const g = loc('.icap-gloss')
  for (const [label, count] of [['更通俗', 2], ['举个例子', 3]]) {
    await click(label, g)
    await loc('.icap-gloss[aria-busy=false]').waitFor()
    assert.equal(await loc('.icap-layer').count(), count)
    assert.ok((await g.innerText()).includes(replies.explain))
  }
  assert.deepEqual(patches, [])
  assert.equal((await read(path)).markdown, note)
  assert.equal(await loc('.save-state').innerText(), '已保存')
  await layout('gloss-inline')
  await click('切换到深色')
  await layout()
  const speech = wait('/v3/ai/tts')
  await click('朗读', g)
  assert.equal((await speech).headers()['content-type'], 'audio/wav')
  await page.waitForFunction(() => window.clip?.currentTime > .05 && !window.clip.paused)
  await click('关闭', g)
  await page.waitForFunction(() => window.clip.paused && !window.clip.hasAttribute('src') && window.revoked.includes(window.clipURL))
  assert.deepEqual(patches, [])
  await click('切换到浅色')
  await gloss()
  await line('多做一件').click()
  await page.keyboard.press('End')
  const edited = await save(() => page.keyboard.insertText('（短期）'))
  assert.equal(edited, note.replace('多少钱？', '多少钱？（短期）'))
  assert.equal(await loc('.cm-icap-term').innerText(), '边际成本')
  assert.ok(await g.evaluate(el => el.previousElementSibling.textContent.includes('边际成本指')))
  await click('更通俗', g)
  await loc('.icap-gloss[aria-busy=false]').waitFor()
  const kept = await save(() => click('保留进笔记', g))
  assert.ok(kept.includes(paragraph + '\n\n> [!gloss] 边际成本\n> ' + replies.explain + '\n> **更通俗**：' + replies.simpler))
  await loc('.cm-callout-gloss').first().waitFor()
  assert.doesNotMatch(await loc('.cm-content').innerText(), /\[!gloss\]/)
  await layout('gloss-kept')
  await line('想象烤箱').click()
  assert.match(await loc('.cm-content').innerText(), /> \[!gloss\] 边际成本/)
  await undo(edited)
  console.log('PASS SSE layers, no saves, TTS playback + release, anchor mapping, Markdown preview + single undo')

  await select()
  await click('遮罩复述', loc('.selection-ai'))
  const veil = loc('.icap-recall')
  const draft = veil.locator('textarea')
  const blur = () => line('边际成本指').evaluate(el => getComputedStyle(el).filter)
  assert.equal(await blur(), 'blur(6px)')
  await click('偷看原文', veil)
  assert.equal(await blur(), 'none')
  await click('遮住原文', veil)
  await draft.fill('还没有写完')
  await click('退出', veil)
  assert.equal(await blur(), 'none')
  assert.equal((await read(path)).markdown, edited)
  await click('遮罩复述', loc('.pane-actions'))
  await draft.fill(answer)
  const before = calls.length
  await draft.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true })
  await page.waitForTimeout(120)
  assert.equal(calls.length, before)
  await click('提交点评', veil)
  await loc('.icap-verdict').waitFor()
  assert.match(await veil.innerText(), /≈ 对了一半/)
  assert.equal(await draft.inputValue(), answer)
  assert.equal((await read('/reviews/due')).items.length, 0)
  await click('切换到深色')
  await layout('recall-veil')
  await draft.fill(answer + '前提是产能足够。')
  await click('重新点评', veil)
  await loc('.icap-verdict').waitFor()
  const total = (await read('/v3/entitlements')).ai_used
  await click('加入复习', veil)
  await btn('已加入复习', veil).waitFor()
  assert.equal((await read('/reviews/due')).items.length, 1)
  assert.equal((await read('/v3/entitlements')).ai_used, total)
  assert.equal((await read(path)).markdown, edited)
  const feedback = await save(() => click('留存进笔记', veil))
  assert.ok(feedback.includes(answer + '前提是产能足够。\n\n> [!feedback] '))
  assert.match(feedback, / · \d{4}-\d\d-\d\d · ≈\n> 你抓住/)
  assert.equal(await blur(), 'none')
  await loc('.cm-callout-feedback').first().waitFor()
  await undo(edited)
  await select()
  await click('原位解释', loc('.selection-ai'))
  await loc('.icap-layer').first().waitFor()
  await page.goto(base + '/#/learn?doc=' + other.id)
  await line('核对成本变化').waitFor()
  await page.goto(url)
  await line('边际成本指').waitFor()
  assert.equal(await loc('.icap,.cm-icap-term,.cm-recall-veiled').count(), 0)
  assert.ok(cancelled)
  assert.deepEqual(errors, [])
  console.log('PASS IME, peek + exit, grade + regrade, free FSRS, feedback + undo, switch cancels upstream')
  await page.close()

  page = await open(true)
  await page.goto(url + '&source=' + source.source_id)
  await loc('.reader-article').waitFor()
  await gloss()
  assert.equal(await loc('.icap-actions button').evaluateAll(els => els.every(el => el.offsetHeight >= 40)), true)
  await layout('tablet')
  await click('切换到深色')
  await layout()
  assert.equal(paths.includes('WS'), false)
  assert.equal(calls.length, 10)
  console.log('PASS desktop + tablet, light + dark, no overflow/errors, 0 WS, 10 metered calls')
}, peer)

await withServer(async ({ browser, base, api, token, read, calls }) => {
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' })
  const doc = await api('/v3/documents', { kind: 'note', title: '成本', markdown: note }, 'POST', 'unified')
  phone.setDefaultTimeout(8000)
  const errors = []
  phone.on('pageerror', e => errors.push(e.message))
  phone.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  phone.on('websocket', () => errors.push('WS'))
  phone.on('request', r => {
    if (r.method() === 'PATCH' || r.url().endsWith('/ai/tts')) errors.push(new URL(r.url()).pathname)
  })
  phone.on('response', r => { if (r.status() >= 400) errors.push(r.status()) })
  await phone.addInitScript(t => {
    localStorage.setItem('lumina_bearer_token', t)
    speechSynthesis.speak = utterance => { window.spoken = utterance.text }
    speechSynthesis.cancel = () => { window.spoken = null }
  }, token)
  await phone.goto(base + '/#/learn?doc=' + doc.id)
  const tap = (name, parent = phone) => parent.getByRole('button', { name, exact: true }).tap()
  const line = phone.locator('.cm-line').filter({ hasText: '边际成本指' })
  await line.tap({ position: { x: 2, y: 10 } })
  await phone.keyboard.press('Home')
  for (let i = 0; i < 4; i++) await phone.keyboard.press('Shift+ArrowRight')
  await tap('原位解释', phone.locator('.selection-ai'))
  const gloss = phone.locator('.icap-gloss')
  const layers = gloss.locator('.icap-layer')
  await layers.first().waitFor()
  for (const [idx, mode] of ['更通俗', '更深一层', '举个例子', '对比一下'].entries()) {
    await tap(mode, gloss)
    await layers.nth(idx + 1).waitFor()
  }
  assert.equal(await layers.count(), 5)
  assert.ok(await phone.locator('html,.pane-head,.note-scroll,.icap,.icap-actions').evaluateAll(els =>
    els.every(e => e.scrollWidth <= e.clientWidth + 1)))
  await tap('朗读', gloss)
  await phone.waitForFunction(() => window.spoken?.includes('本地提示'))
  await tap('关闭', gloss)
  await phone.waitForFunction(() => window.spoken === null)
  await tap('遮罩复述', phone.locator('.pane-actions'))
  const draft = phone.locator('.icap-draft')
  await draft.fill(answer)
  await draft.press('Control+Enter')
  await phone.locator('.icap-verdict').waitFor()
  assert.match(await phone.locator('.icap-feedback').innerText(), /未接入云端/)
  assert.equal(await draft.inputValue(), answer)
  await tap('退出', phone.locator('.icap-recall'))
  assert.equal((await read('/v3/entitlements')).ai_used, 0)
  assert.equal((await read('/v3/documents/' + doc.id)).markdown, note)
  assert.deepEqual(calls, [])
  assert.deepEqual(errors, [])
  console.log('PASS phone taps, 4 follow-ups, browser speech dispatch + cancel, local grade, no PATCH or AI charge')
}, undefined, { localOnly: true })

// A block widget's spacing must be measured by CodeMirror. Vertical margins displace
// the caret on the next line, especially in long notes with a virtualized viewport.
let aborted = 0
function delayed(_path, body, res, calls) {
  calls.push(body)
  const data = JSON.parse(body.messages[1].content.split('\n')[1])
  if (body.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '在相同条件下，' + data.selection } }] }) + '\n\n')
    const timer = setTimeout(() => res.end('data: [DONE]\n\n'), calls.length === 1 ? 10000 : 100)
    res.on('close', () => {
      clearTimeout(timer)
      if (!res.writableEnded) aborted++
    })
  } else {
    const content = JSON.stringify({ verdict: 'holds', feedback: '反馈：' + data.answer, follow_up: null })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    setTimeout(() => res.end(JSON.stringify({ choices: [{ message: { content } }] })), 650)
  }
}

await withServer(async ({ browser, base, token, api, read, calls }) => {
  const markdown = '## 边际产出\n\n劳动投入每增加一单位，产出将怎样变化？\n\n资本投入是另一种可变要素。\n\n## 练习\n\n' +
    '独立思考。\n\n'.repeat(150) + '练习结束。'
  const doc = await api('/v3/documents', { kind: 'note', title: '经济学', markdown }, 'POST', 'unified')
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.setDefaultTimeout(6000)
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', r => { if (r.method() === 'PATCH') errors.push('PATCH') })
  page.on('response', r => { if (r.status() >= 400) errors.push(r.status()) })
  await page.addInitScript(t => localStorage.setItem('lumina_bearer_token', t), token)
  await page.goto(base + '/#/learn?doc=' + doc.id)
  const loc = s => page.locator(s)
  const click = (name, parent = page) => parent.getByRole('button', { name, exact: true }).click()
  for (const term of ['劳动投入', '资本投入']) {
    await loc('.cm-line').filter({ hasText: term }).first().click({ position: { x: 12, y: 14 } })
    await page.keyboard.press('Home')
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowRight')
    assert.equal(await page.evaluate(() => getSelection().toString()), term)
    await click('原位解释', loc('.selection-ai'))
    await loc('.icap-layer').filter({ hasText: term }).first().waitFor()
  }
  assert.equal(await loc('.icap-gloss').count(), 2)
  await click('关闭', loc('.icap-gloss').first())
  await loc('.icap-gloss[aria-busy=false]').waitFor()
  assert.equal(await loc('.cm-icap-term').innerText(), '资本投入')
  await click('遮罩复述', loc('.pane-actions'))
  const input = loc('.icap-draft')
  await input.fill('第一次')
  await click('提交点评')
  for (let i = 0; calls.length < 3 && i < 40; i++) await page.waitForTimeout(10)
  assert.equal(calls.length, 3)
  await input.fill('第二次')
  await page.waitForTimeout(800)
  assert.equal(await loc('.icap-verdict').count(), 0)
  await click('重新点评')
  await loc('.icap-verdict').waitFor()
  assert.match(await loc('.icap-feedback').innerText(), /反馈：第二次/)
  await click('偷看原文')
  assert.equal(await input.inputValue(), '第二次')
  await loc('.note-scroll').evaluate(el => { el.scrollTop = el.scrollHeight })
  // CodeMirror also keeps the selection in the DOM until the caret moves away.
  await loc('.cm-line').filter({ hasText: '练习结束' }).click()
  await input.waitFor({ state: 'detached' })
  await loc('.note-scroll').evaluate(el => { el.scrollTop = 0 })
  assert.equal(await input.inputValue(), '第二次')
  await click('退出', loc('.icap-recall'))
  await click('关闭', loc('.icap-gloss'))
  assert.equal(await loc('.icap').count(), 0)
  assert.equal((await read('/v3/documents/' + doc.id)).markdown, markdown)
  assert.equal(aborted, 1)
  assert.deepEqual(errors, [])
  console.log('PASS two gloss anchors, independent cancellation, no stale grades, virtualized draft restored, no saves')
}, delayed)

const term = '导数描述函数在某一点的瞬时变化率，它把一段区间上的平均变化率收成一个极限，用来刻画函数图像在该点切线的倾斜程度'.repeat(2)
const mathReply = [
  '导数本质是极限过程 $\\lim_{\\Delta x \\to 0} \\frac{\\Delta y}{\\Delta x}$。作者称其为 **瞬时变化率**，也可记作 \\(f\'(x)\\)。',
  '\\[\\lim_{\\Delta x \\to 0} \\frac{\\Delta y}{\\Delta x}\\]',
  '代码 `f\'(x)` 与金额 $10 到 $20 保持原样。<img src=x onerror=alert(1)>',
].join('\n')
function mathPeer(_path, body, res, calls) {
  calls.push(body)
  const data = JSON.parse(body.messages.at(-1).content.split('\n')[1])
  assert.equal(data.selection, term)
  const chunks = mathReply.match(/.{1,9}/gu) ?? []
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  let timer
  res.on('close', () => clearTimeout(timer))
  const send = () => {
    if (!chunks.length) return res.end('data: [DONE]\n\n')
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: chunks.shift() } }] }) + '\n\n')
    timer = setTimeout(send, 35)
  }
  send()
}
await withServer(async ({ browser, base, api, token }) => {
  const note = ['## 瞬时变化', '', term + '。', '', '平均变化率先看一段区间，再把区间不断缩小。'].join('\n')
  const doc = await api('/v3/documents', { kind: 'note', title: '导数', markdown: note }, 'POST', 'unified')
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, locale: 'zh-CN' })
  const errors = []
  page.setDefaultTimeout(12000)
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  page.on('dialog', d => { errors.push('dialog ' + d.message()); return d.dismiss() })
  page.on('response', r => { if (r.status() >= 400) errors.push([new URL(r.url()).pathname, r.status()]) })
  await page.addInitScript(t => localStorage.setItem('lumina_bearer_token', t), token)
  const loc = s => page.locator(s)
  const visible = selector => loc(selector).evaluate(el => {
    const hidden = [...el.querySelectorAll('.katex-mathml, annotation')]
    let out = ''
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (hidden.some(item => item.contains(node))) continue
      out += node.nodeValue
    }
    return out
  })
  async function shot(name) {
    await page.evaluate(() => document.fonts.ready)
    await page.waitForFunction(() => document.fonts.check('16px KaTeX_Main'))
    await page.mouse.move(1, 1)
    await page.screenshot({ path: join(shots, name), quality: 94, animations: 'disabled', caret: 'hide' })
  }
  await page.goto(base + '/#/learn?doc=' + doc.id)
  const line = loc('.cm-line').filter({ hasText: '导数描述' }).first()
  await line.click({ position: { x: 8, y: 12 } })
  await page.keyboard.press('Home')
  for (let i = 0; i < [...term].length; i++) await page.keyboard.press('Shift+ArrowRight')
  assert.equal(await page.evaluate(() => getSelection().toString()), term)
  await page.getByRole('button', { name: '原位解释', exact: true }).click()
  const gloss = loc('.icap-gloss')
  await gloss.waitFor()
  await page.evaluate(() => { document.querySelector('.icap-gloss .icap-actions button').dataset.live = 'stay' })
  await page.waitForFunction(() => document.querySelector('.icap .katex') && document.querySelector('[data-live="stay"]'))
  await loc('.icap-gloss[aria-busy=false]').waitFor()
  const shown = await visible('.icap-gloss')
  assert.ok(await loc('.icap-gloss .katex').count() >= 3)
  assert.match(shown, /瞬时变化率/)
  assert.match(shown, /\$10 到 \$20/)
  assert.doesNotMatch(shown, /\\lim_|\\frac\{|\*\*|`/)
  assert.equal(await loc('.icap-gloss img, .icap-gloss script').count(), 0)
  assert.equal(await loc('.rich-strong').innerText(), '瞬时变化率')
  assert.equal(await loc('.rich-code').innerText(), "f'(x)")
  const frame = await page.evaluate(() => {
    const icap = document.querySelector('.icap-gloss')
    const title = document.querySelector('.icap-title')
    const a = icap.getBoundingClientRect()
    const b = title.getBoundingClientRect()
    const style = getComputedStyle(title)
    return { over: icap.scrollWidth > icap.clientWidth + 1 || document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      titleOut: b.right > a.right + 1, ellipsis: style.textOverflow, nowrap: style.whiteSpace,
      clipped: title.scrollWidth > title.clientWidth + 8, title: [title.scrollWidth, title.clientWidth], icap: [icap.scrollWidth, icap.clientWidth] }
  })
  assert.equal(frame.over, false)
  assert.equal(frame.titleOut, false)
  assert.equal(frame.ellipsis, 'ellipsis')
  assert.equal(frame.nowrap, 'nowrap')
  assert.equal(frame.clipped, true, JSON.stringify(frame))
  await gloss.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest' }))
  await shot('icap-gloss-math.jpg')
  await page.getByRole('button', { name: '切换到深色', exact: true }).click()
  await shot('icap-gloss-math-dark.jpg')
  await page.getByRole('button', { name: '切换到浅色', exact: true }).click()
  const patch = page.waitForResponse(r => r.url().endsWith('/v3/documents/' + doc.id) && r.request().method() === 'PATCH')
  await page.getByRole('button', { name: '保留进笔记', exact: true }).click()
  const saved = await (await patch).json()
  assert.match(saved.markdown, /\$\\lim_\{\\Delta x \\to 0\} \\frac\{\\Delta y\}\{\\Delta x\}\$/)
  assert.match(saved.markdown, /\$f'\(x\)\$/)
  assert.match(saved.markdown, /\$\$\\lim_\{\\Delta x \\to 0\}/)
  assert.match(saved.markdown, /\*\*瞬时变化率\*\*/)
  assert.match(saved.markdown, /\$10 到 \$20/)
  assert.doesNotMatch(saved.markdown, /\\\(|\\\[/)
  await loc('.cm-line').filter({ hasText: '先看一段区间' }).click()
  await loc('.cm-math .katex').nth(2).waitFor()
  const preview = await visible('.cm-content')
  assert.doesNotMatch(preview, /\\lim_|\\frac\{|\[!gloss\]|\*\*瞬时变化率\*\*/)
  assert.match(await loc('.cm-strong').innerText(), /瞬时变化率/)
  await loc('.cm-callout-gloss').first().evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest' }))
  await shot('icap-gloss-math-kept.jpg')
  assert.deepEqual(errors, [])
  console.log('PASS inline and display KaTeX, kept preview, currency, no script')
}, mathPeer)
