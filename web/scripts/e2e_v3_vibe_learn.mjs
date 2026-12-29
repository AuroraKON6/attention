// Production Chrome / JWT / SQLite. Only the external model speaks from a local HTTP peer.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = process.env.VIBE_OUT_DIR || join(root, '.orch/runs/run-lumina-v3-vibe/screenshots')
await mkdir(shots, { recursive: true })
const topics = '/v3/vibe/topics'
const title = '梯度下降的三步循环'
const question = '梯度下降到底在下降什么？'
const starters = ['学习率太大会怎样？', '为什么要重新算梯度？', '怎么判断该停下了？']
const meta = { t: 'meta', title, scope: '沿着损失曲线，看看参数往哪里走、每次走多远。', starters }
const paragraph = md => ({ t: 'text', md })
const board = {
  t: 'view', kind: 'steps', title: '从斜坡走向谷底', alt: '参数改变后，损失沿曲线下降。',
  steps: ['先找到当前参数的位置。', '沿负梯度方向走一小步。', '重新计算斜率，再走一步。'].map(say => ({ say })),
  svg: '<svg viewBox="0 0 600 258" onload="window.badVibe=true">' +
    '<script>window.badVibe=true</script><foreignObject><div>不应显示</div></foreignObject>' +
    '<use href="https://invalid.test/bad.svg#x"/><image href="https://invalid.test/bad.png"/>' +
    '<path d="M0 0h1" fill="u\\72l(https://evil.test/css-escape)" stroke="u/**/rl(https://evil.test/css-comment)"/>' +
    '<path d="M45 20V214H565" fill="none" stroke="var(--rule)" stroke-width="2"/>' +
    '<text x="4" y="25" font-size="16">损失</text><text x="533" y="240" font-size="16">参数</text>' +
    '<path d="M74 34 Q332 346 548 37" stroke="var(--accent)" stroke-width="4" fill="none"/>' +
    '<circle cx="99" cy="63" r="7" fill="var(--accent)"/><text data-say="1" x="125" y="50" font-size="19">① 读出斜率</text>' +
    '<g data-step="2"><path d="M108 73L199 148M183 147L199 148L195 132" stroke="var(--ink-2)" stroke-width="2" fill="none"/>' +
    '<circle cx="207" cy="157" r="7" fill="var(--accent)"/></g>' +
    '<text data-say="2" x="212" y="121" font-size="19">② 向右走</text>' +
    '<g data-step="3"><circle cx="305" cy="190" r="7" fill="var(--accent)"/>' +
    '<path d="M220 162L290 188M276 192L290 188L283 175" stroke="var(--ink-2)" stroke-width="2" fill="none"/></g>' +
    '<circle data-step="3-3" cx="305" cy="190" r="15" stroke="var(--marker)" stroke-width="5" fill="none"/>' +
    '<text data-say="3" x="363" y="85" font-size="19">③ 再算一次</text></svg>',
}
const draw = fixed => ({
  t: 'view', kind: 'draw', title: fixed ? '改好的模型' : '你讲的模型', alt: '每次调整参数后需要重新计算梯度。',
  svg: '<svg viewBox="0 0 300 214">' +
    '<rect x="36" y="12" width="228" height="44" rx="12" fill="var(--accent-soft)"/>' +
    '<text x="150" y="40" font-size="17" text-anchor="middle">计算当前位置的梯度</text>' +
    '<path d="M150 60v22m-6 -7 6 7 6-7 M150 136v20m-6 -7 6 7 6-7" stroke="var(--ink-2)" stroke-width="2" fill="none"/>' +
    '<rect x="36" y="88" width="228" height="44" rx="12" fill="var(--accent-soft)"/>' +
    '<text x="150" y="116" font-size="17" text-anchor="middle">沿负梯度更新参数</text>' +
    '<rect x="36" y="162" width="228" height="44" rx="12" fill="none" stroke-width="2" stroke="' +
    (fixed ? 'var(--accent)"' : 'var(--r-contrast)" stroke-dasharray="6 4"') + '/>' +
    '<text x="150" y="190" font-size="17" text-anchor="middle">' + (fixed ? '重算梯度，再决定下一步' : '保持方向，一直走下去') + '</text></svg>',
})
const release = new Map()
const closed = new Set()
const hold = (q, response) => new Promise(resolve => {
  release.set(q, resolve)
  response.once('close', () => { closed.add(q); resolve() })
})
async function peer(path, body, res, calls) {
  const { messages, stream, model } = body
  if (!stream && messages[0]?.content.includes('学习助手')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(['梯度下降有什么用？', '学习率怎样影响训练？', '为什么要反向传播？']) } }] }))
  }
  const material = JSON.parse(messages.at(-1).content.split('\n')[1])
  const { question: q } = material
  calls.push({ path, stream, model, material, system: messages[0].content })
  if (!stream) {
    const ref = Object.keys(material.excerpts)[0]
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ choices: [{ message: { content: '笔记中的梯度下降。' + ref } }] }))
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const send = content => res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
  const block = obj => {
    const line = JSON.stringify(obj) + '\n'
    send(line.slice(0, 17))
    send(line.slice(17))
  }
  if (q === question) {
    block(paragraph('下降的是**损失函数**的值。梯度指向局部上升最快的方向，所以我们沿着反方向调整参数。'))
    block(board)
    await hold(q, res)
    block(paragraph('学习率决定每次迈多大一步。接近谷底时，斜率往往也会变小。'))
    block(meta)
  } else if (q.startsWith('暂停') || q.startsWith('切换')) {
    block(paragraph('已完成的第一段。'))
    await hold(q, res)
    return
  } else if (q.startsWith('断流')) {
    block(paragraph('保留完整段落。'))
    send('{"t":"text","md":"未写完')
    return res.end()
  } else if (material['原问答']) {
    block(paragraph('方向选对了。走到新的位置后，斜率可能变化，所以每一步都要重新计算梯度。'))
    block(draw(false))
    block(draw(true))
  } else if (material['备注选段与来路']) {
    block(paragraph(q.includes('负梯度') ? '负梯度给出局部下降方向，步长决定走多远。' : '步长过大可能越过谷底，导致损失反而增大。'))
  } else block(paragraph('走得太远就可能越过谷底。'))
  res.end('data: [DONE]\n\n')
}

const button = (p, name) => p.getByRole('button', { name, exact: true })
const click = (p, name) => button(p, name).click()
const errors = []
async function session({ browser, base, token }, mobile = false) {
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1480, height: 950 },
    deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile, locale: 'zh-CN',
    storageState: { cookies: [], origins: [{ origin: base, localStorage: [{ name: 'lumina_bearer_token', value: token }] }] },
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(6000)
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
  page.on('request', req => { if (req.url().startsWith('http') && new URL(req.url()).origin !== base) errors.push(req.url()) })
  page.on('websocket', ws => errors.push(ws.url()))
  return page
}
async function check(page, label) {
  await page.evaluate(() => document.fonts.ready)
  await page.mouse.move(0, 0)
  await page.waitForTimeout(420)
  const issues = await page.evaluate(() => {
    const issues = []
    const selectors = 'html,body,.stage,.index-page,.index-wrap,.vibe-scope,.vibe-body,.vibe-main,.vibe-rail,.vibe-qa,.vibe-fig,.vibe-st,.vibe-top,.vibe-card,.vibe-compose,.prompt-bar,.vibe-pop,.vibe-swatches'
    for (const el of document.querySelectorAll(selectors)) {
      if (el.clientWidth && el.scrollWidth > el.clientWidth + 1) issues.push([el.className, el.clientWidth, el.scrollWidth])
    }
    if (innerWidth === 390) {
      if (!matchMedia('(pointer: coarse)').matches) issues.push('not coarse')
      for (const el of document.querySelectorAll('.index-page :is(button,textarea)')) {
        const r = el.getBoundingClientRect()
        if (r.width && r.height && Math.min(r.width, r.height) < 44) issues.push([el.className, r.width, r.height])
      }
    }
    if (window.badVibe) issues.push('active SVG')
    return issues
  })
  assert.deepEqual(issues, [], label)
  assert.deepEqual(errors, [])
  if (label) await page.screenshot({ path: join(shots, label + '.jpg'), quality: 95, caret: 'hide' })
}
async function select(page, text) {
  const bounds = await page.locator('.vibe-qa .vibe-prose,.vibe-qa .vibe-plain').filter({ hasText: text }).first().evaluate((root, text) => {
    root.scrollIntoView({ block: 'nearest' })
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n; (n = walker.nextNode());) {
      const at = n.data.indexOf(text)
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(n, at)
      range.setEnd(n, at + text.length)
      const r = range.getBoundingClientRect()
      return [r.left + 1, r.right - 1, r.y + r.height / 2]
    }
    throw Error(text)
  }, text)
  const [left, right, y] = bounds
  await page.mouse.move(left, y)
  await page.mouse.down()
  await page.mouse.move(right, y, { steps: 6 })
  await page.mouse.up()
  await page.locator('.vibe-sel').waitFor()
  assert.equal(await page.evaluate(() => getSelection().toString()), text)
}
async function frames(response, end = 'done') {
  assert.equal(response.status(), 200)
  assert.match(response.headers()['cache-control'], /private, no-store/)
  const events = (await response.text()).trim().split('\n\n').map(raw => {
    const [type, data] = raw.split('\n')
    return [type.slice(7), JSON.parse(data.slice(6))]
  })
  assert.equal(events[0][0], 'meta')
  assert.equal(events[1][0], 'status')
  assert.ok(events[1][1].text)
  assert.ok(events.slice(2, -1).every(([e, d]) => e === 'delta' && d.text))
  assert.equal(events.at(-1)[0], end)
  const intro = events[0][1], result = events.at(-1)[1]
  for (const key of ['model', 'mode', 'thread', 'citations']) assert.deepEqual(intro[key], result.qa[key])
  return result
}

await withServer(async host => {
  const { read, base, issue, calls } = host
  const page = await session(host)
  const loc = s => page.locator(s)
  const open = name => click(page, name)
  const paths = []
  page.on('request', req => paths.push(new URL(req.url()).pathname))
  const ask = () => page.waitForResponse(r => r.url().includes(topics + '/') && r.url().endsWith('/ask'))
  const create = () => page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(topics))
  const confirm = async (action, method = 'PATCH') => {
    const pending = page.waitForResponse(r => r.request().method() === method && r.url().includes(topics))
    await action()
    const response = await pending
    assert.ok(response.ok(), response.url() + ' ' + response.status())
    if (response.status() !== 204) return response.json()
  }
  const enter = async q => {
    const box = loc('.vibe-prompt textarea')
    await box.fill(q)
    await box.press('Enter')
  }
  const home = async () => {
    await open('主页')
    await loc('.vibe-home .vibe-topic-open').first().waitFor()
  }
  await page.goto(base + '/#/learn')
  await loc('.note-empty').waitFor()
  await page.waitForLoadState('networkidle')
  assert.deepEqual(paths.filter(path => /vibe|IndexView|KaTeX|PromptBar/i.test(path)), [])
  assert.equal(await page.evaluate(async () => {
    const urls = performance.getEntriesByType('resource').map(r => r.name).filter(p => /\.(js|css)$/.test(p))
    return (await Promise.all(urls.map(async url => /prompt-bar__|vibe-workspace|vibe-scope|katex-display/.test(await (await fetch(url)).text())))).some(Boolean)
  }), false)
  assert.deepEqual(errors, [])
  console.log('PASS cold learn, no WS, Vibe, IndexView, KaTeX or PromptBar')
  await page.goto(base + '/#/index')
  await loc('.prompt-bar__pick').getByText('qwen-plus').waitFor()
  await loc('.vibe-suggest-empty').waitFor()
  assert.equal(await loc('.vibe-pill').count(), 0)
  await check(page, '01-vibe-home-light')
  const creating = create(), first = ask()
  await loc('textarea.search-input').fill(question)
  await loc('textarea.search-input').press('Enter')
  const { topic } = await (await creating).json()
  const path = topics + '/' + topic.id
  const get = async () => (await read(path)).topic
  await page.waitForURL(base + '/#/index?topic=' + topic.id)
  await loc('.vibe-pending .vibe-st svg').waitFor()
  const clean = async () => {
    await page.waitForTimeout(200)
    assert.doesNotMatch(await loc('.vibe-st svg').evaluate(svg => svg.outerHTML), /script|foreignobject|onload|invalid\.test|evil\.test|\\72|\/\*|不应显示/i)
    assert.ok(!await page.evaluate(() => window.badVibe))
    assert.deepEqual(errors, [])
  }
  await clean()
  assert.equal(await loc('[data-step="2"]').isVisible(), false)
  await open('下一步')
  await loc('[data-step="2"]:visible').waitFor()
  await loc('[data-say="1"].vibe-said').waitFor()
  await open('下一步')
  await loc('[data-step="3-3"].vibe-halo').waitFor()
  assert.equal(await loc('.vibe-halo').evaluate(el => getComputedStyle(el).stroke), 'rgb(255, 224, 122)')
  assert.equal((await get()).qas.length, 0)
  release.get(question)()
  const result = await frames(await first)
  assert.equal(result.qa.q, question)
  assert.equal(result.qa.mode, 'model')
  assert.equal(result.qa.model, 'qwen-plus')
  assert.deepEqual(result.topic_meta, { title, scope: meta.scope, starters, preparing: false })
  assert.doesNotMatch(result.qa.blocks[1].svg, /script|foreignobject|onload|invalid\.test|evil\.test|\\72|\/\*/i)
  await loc('.vibe-qa .vibe-st-dot.on[aria-label="第 3 步"]').waitFor()
  await clean()
  assert.equal(await loc('.vibe-crumbs').innerText(), title)
  assert.equal(await loc('.vibe-scope-line').innerText(), meta.scope)
  assert.deepEqual(await loc('.vibe-starters button').allInnerTexts(), starters)
  assert.equal(calls.length, 1)
  await open('上一步')
  assert.equal(await loc('[data-step="3-3"]').isVisible(), false)
  await open('第 3 步')
  await page.waitForFunction(() => +getComputedStyle(document.querySelector('[data-say="2"]')).opacity < .7)
  console.log('PASS SSE, streamed steps, halo, fade, redraw, dual SVG filters, title and starters')

  const mark = async text => {
    await select(page, text)
    await confirm(() => open('标记'))
    await loc('.vibe-hl').filter({ hasText: text }).waitFor()
  }
  await mark('梯度下降')
  assert.equal((await get()).qas[0].qmarks[0].text, '梯度下降')
  await loc('.vibe-q .vibe-hl').click()
  await confirm(() => open('取消标记'))
  assert.deepEqual((await get()).qas[0].qmarks, [])
  await mark('损失函数')
  await mark('学习率')
  await page.reload()
  await loc('.vibe-hl').nth(1).waitFor()
  assert.deepEqual(await loc('.vibe-hl').allInnerTexts(), ['损失函数', '学习率'])
  await loc('.vibe-hl').last().click()
  await confirm(() => open('取消标记'))
  assert.deepEqual((await get()).qas[0].marks.map(m => m.text), ['损失函数'])
  await open('第 3 步')
  const remark = async (quote, q) => {
    await select(page, quote)
    await click(loc('.vibe-sel'), '追问')
    const card = loc('.vibe-card')
    await card.locator('textarea').fill(q)
    const answer = ask()
    await click(card, '追问')
    const response = await answer
    assert.equal(response.request().postDataJSON().card, true)
    const { qa } = await frames(response)
    assert.equal(qa.anchor.text, quote)
    assert.match(calls.at(-1).system, /侧栏备注卡片/)
    await card.locator('.vibe-prose').waitFor()
    assert.equal(await card.locator('textarea').inputValue(), '')
    const a = await loc('.vibe-cm').first().boundingBox(), b = await card.boundingBox()
    assert.ok(b.x > a.x && Math.abs(a.y - b.y) < 16, JSON.stringify({ a, b }))
    return qa
  }
  const parent = await remark('反方向', '为什么要沿负梯度走？')
  await loc('.vibe-qa [data-step="3-3"]:visible').waitFor()
  await check(page, '02-vibe-steps-remarks-light')
  await loc('.vibe-card .vibe-prose').click()
  await loc('#vibe-qa-' + parent.id).waitFor()
  assert.ok(page.url().includes('page=' + parent.thread))
  await loc('.vibe-dot').click()
  assert.equal(await loc('.vibe-pop [data-tag]').count(), 18)
  await confirm(() => loc('.vibe-pop [data-tag=sky]').click())
  const child = await remark('步长', '步长过大会怎样？')
  assert.equal(child.anchor.qa, parent.id)
  await open('地图')
  await loc('.vibe-map-page.cur .vibe-map-dot[data-tag=sky]').click()
  assert.equal(await loc('.vibe-swatches [data-tag]').count(), 18)
  await confirm(() => loc('.vibe-swatches [data-tag=teal]').click())
  await loc('.vibe-map-page.cur[data-tag=teal]').waitFor()
  assert.equal(await loc('.vibe-map-mark').innerText(), '损失函数')
  assert.equal(await loc('.vibe-map-page').count(), 3)
  await check(page, '03-vibe-map-light')
  await loc('.vibe-map-q').filter({ hasText: child.q }).click()
  await loc('#vibe-qa-' + child.id).waitFor()
  console.log('PASS persisted marks, unmark, two nested cards, anchored layout, 18 colors, map navigation')

  await open('切换到深色')
  await loc('html[data-theme=dark]').waitFor()
  await open('用自己的话复述')
  await loc('.vibe-recall-head').waitFor()
  assert.equal(await loc('.vibe-qa,.vibe-answer').count(), 0)
  const recall = ask()
  await enter('先选下降方向，然后沿着这个方向一直走。')
  const { qa: recalled } = await frames(await recall)
  assert.equal(recalled.retell.qa, child.id)
  assert.equal(calls.at(-1).material['原问答'].q, child.q)
  await loc('.vibe-recall .vibe-dw svg').nth(1).waitFor()
  assert.deepEqual(await loc('.vibe-recall figcaption span').allInnerTexts(), ['你讲的模型', '改好的模型'])
  await confirm(() => button(page, '收进思维模型').last().click())
  await button(page, '移出思维模型').waitFor()
  await check(page, '04-vibe-recall-dark')
  await home()
  await loc('.vibe-model').click()
  await loc('#vibe-qa-' + recalled.id).waitFor()
  assert.ok(page.url().includes('page=' + recalled.thread))
  await open('切换到浅色')
  await loc('.vibe-crumbs button').first().click()
  const card = loc('.vibe-card')
  await click(card, '删除')
  assert.equal((await get()).qas.length, 4)
  const deleted = await confirm(() => click(card, '连下面 1 条一起删'), 'DELETE')
  assert.deepEqual(deleted.deleted_ids, [parent.id, child.id])
  assert.deepEqual((await get()).qas.map(q => q.id), [result.qa.id, recalled.id])
  await loc('.vibe-card').waitFor({ state: 'detached' })
  await open('复述合集')
  await loc('.vibe-retells button').click()
  await page.getByText('原回答找不到了').waitFor()
  await loc('.vibe-crumbs button').first().click()
  const saved = []
  for (let i = 0; i < 2; i++) saved.push(await confirm(() => open('存为笔记'), 'POST'))
  assert.deepEqual(saved.map(doc => doc.title), [title, title + ' (2)'])
  assert.notEqual(saved[0].doc_id, saved[1].doc_id)
  await page.goto(base + '/#/learn?doc=' + saved[1].doc_id)
  await loc('.cm-content').filter({ hasText: '沿负梯度方向走一小步' }).first().waitFor()
  console.log('PASS blind recall, dual diagrams, gallery deep link, subtree delete keeps recall, workbench note and suffix')

  await page.goto(base + '/#/index')
  const input = loc('textarea.search-input')
  await input.fill('梯度下降')
  await loc('.hit-main').first().waitFor()
  await loc('.prompt-bar__pick').getByText('qwen-plus').waitFor()
  const search = page.waitForResponse(r => r.url().endsWith('/v3/search/ask'))
  await open('让 AI 综合回答')
  assert.ok((await search).ok())
  await loc('.index-ai-ref').first().waitFor()
  assert.ok(page.url().includes('#/index?q='))
  const usage = async () => (await read('/v3/entitlements')).ai_used
  const used = await usage(), count = calls.length
  await open('选择模型')
  await page.getByRole('option', { name: /本地提炼/ }).click()
  const local = ask(), made = create()
  await input.press('Enter')
  const newTopic = (await (await made).json()).topic
  const { qa: offline } = await frames(await local)
  assert.equal(offline.model, 'local')
  assert.equal(offline.mode, 'local')
  assert.ok(offline.citations.some(c => c.target.doc_id === saved[1].doc_id))
  await loc('.vibe-qa .vibe-dw svg').waitFor()
  assert.match(await loc('.vibe-prose').innerText(), /梯度|损失/)
  assert.equal(await usage(), used)
  assert.equal(calls.length, count)
  await home()
  const del = id => loc('[data-del="' + id + '"]')
  await del(newTopic.id).click()
  assert.equal((await read(topics)).topics.length, 2)
  await confirm(() => del(newTopic.id).click(), 'DELETE')
  await del(newTopic.id).waitFor({ state: 'detached' })
  assert.equal((await read(topics)).topics.length, 1)
  console.log('PASS live search, explicit summary, Enter, local model with citations and zero cost, topic deletion')

  const phone = await session(host, true)
  await phone.goto(base + '/#/index')
  await phone.locator('.vibe-topic-open').waitFor()
  await check(phone)
  await phone.locator('.vibe-topic-open').tap()
  await button(phone, '第 3 步').tap()
  await phone.locator('[data-step="3-3"]:visible').waitFor()
  await check(phone, '05-vibe-mobile-light')
  await button(phone, '选择模型').tap()
  await phone.locator('.prompt-bar__menu').waitFor()
  await check(phone)
  const popup = await phone.locator('.prompt-bar__menu').boundingBox()
  assert.ok(popup.y >= 0 && popup.y + popup.height < (await phone.locator('.vibe-prompt').boundingBox()).y)
  await button(phone, '选择模型').tap()
  await button(phone, '地图').tap()
  await phone.locator('.vibe-map-dot').tap()
  await phone.locator('.vibe-swatches').waitFor()
  await check(phone)
  await phone.context().close()
  console.log('PASS 390x844 coarse Chrome, controls >=44px, no horizontal overflow')

  await loc('.vibe-topic-open').click()
  await open('选择模型')
  const menu = await loc('.prompt-bar__menu').boundingBox()
  assert.ok(menu.y >= 0 && menu.y + menu.height <= page.viewportSize().height)
  await page.getByRole('option', { name: /qwen-max/ }).click()
  const follow = ask()
  await open(starters[0])
  const next = await frames(await follow)
  assert.equal(next.qa.q, starters[0])
  assert.equal(next.qa.model, 'qwen-max')
  assert.equal(next.topic_meta.title, title)
  await loc('#vibe-qa-' + next.qa.id).waitFor()
  const broken = ask()
  await enter('断流测试')
  const { qa: partial } = await frames(await broken, 'error')
  assert.deepEqual(partial.blocks, [paragraph('保留完整段落。')])
  assert.ok(partial.interrupted)
  await loc('.vibe-qa').getByText('这段回答中断了。').waitFor()
  assert.deepEqual((await get()).qas.at(-1), partial)
  const stop = '暂停演示'
  await enter(stop)
  await loc('.vibe-pending .vibe-prose').waitFor()
  await open('停止')
  await loc('.vibe-pending').waitFor({ state: 'detached' })
  await loc('.vibe-qa').getByText(stop, { exact: true }).waitFor()
  assert.ok(closed.has(stop))
  assert.ok((await get()).qas.at(-1).interrupted)
  await home()
  await del(topic.id).click()
  await confirm(() => del(topic.id).click(), 'DELETE')
  await loc('.vibe-suggestions .vibe-pill').first().waitFor()
  assert.equal(await loc('.vibe-model').count(), 0)
  assert.deepEqual(await read(topics), { topics: [], models: [] })

  const pending = '切换账号时中止回答'
  await open('选择范围')
  await page.getByRole('option', { name: '仅笔记' }).click()
  await open('思考深度')
  await page.getByRole('slider').press('ArrowRight')
  await page.keyboard.press('Escape')
  await input.fill(pending)
  const entered = create(), stream = ask()
  await open('发送')
  const id = (await (await entered).json()).topic.id
  await loc('.vibe-pending .vibe-prose').waitFor()
  const payload = (await stream).request().postDataJSON()
  assert.equal(payload.model, 'qwen-max')
  assert.equal(payload.scope, 'document')
  assert.equal(payload.effort, 2)
  assert.match(calls.at(-1).system, /深入/)
  await loc('.vibe-prompt textarea').fill('仅甲的草稿')
  await open('地图')
  await loc('.vibe-map').waitFor()
  const other = await page.context().newPage()
  await other.goto(base + '/#/learn')
  const reload = page.waitForEvent('load')
  const since = paths.length
  await other.evaluate(jwt => localStorage.setItem('lumina_bearer_token', jwt), issue('alternate'))
  await reload
  await page.waitForLoadState('networkidle')
  assert.ok(!paths.slice(since).includes(topics + '/' + id), 'old topic requested after sign-in')
  await loc('.vibe-suggest-empty').waitFor()
  assert.equal(await loc('.vibe-pill').count(), 0)
  assert.ok(closed.has(pending))
  assert.equal(new URL(page.url()).hash, '#/index')
  assert.equal(await input.inputValue(), '')
  assert.equal(await loc('.vibe-map,.vibe-sel,.vibe-qa,.vibe-card,.vibe-topic,.vibe-pending').count(), 0)
  assert.doesNotMatch(await loc('body').innerText(), /仅甲|切换账号|已完成的第一段/)
  assert.equal((await read(topics + '/' + id)).topic.qas[0].interrupted, true)
  assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(k => k.startsWith('lumina.vibe.pending.'))), false)
  assert.deepEqual(errors, [])
  console.log('PASS interrupted SSE, stop, gallery cleanup, Send, JWT switch, upstream close, zero console/page errors')
}, peer)
