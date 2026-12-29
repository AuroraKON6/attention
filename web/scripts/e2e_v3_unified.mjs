// Run with the production build and the project virtual environment. No API interception.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { web, tool, openLab } from './e2e_host.mjs'
import { faultCases } from './e2e_v3_faults.mjs'
import { withServer, proof, shots } from './unified_host.mjs'

const errors = [], waterfall = [], layouts = []
const pdfAsset = /PdfReader-|pdf\.worker|\.bcmap$|\.wasm$|LiberationSans|Foxit/i
const optional = /VrmStage|OrbStage|CompanionMode|ExamplesDialog|Lab-|labs-|three|\.vrm|mock|sample|katex|AskPanel|GraphView|\/graph$|v3_graph|IndexView|TodayView/i
const button = (p, name) => p.getByRole('button', { name, exact: true })
const check = () => assert.deepEqual(errors, [])
const wait = (page, method, suffix) => page.waitForResponse(r =>
  r.request().method() === method && new URL(r.url()).pathname.endsWith(suffix))
const param = (page, name) => new URLSearchParams(page.url().split('?').at(-1)).get(name)

async function open({ browser, base, token }, width, height, route) {
  const touch = width < 1400
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2, locale: 'zh-CN',
    isMobile: touch, hasTouch: touch, ...(touch ? { userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36' } : {}) })
  page.setDefaultTimeout(18000)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
  const paths = [], frames = [], ranges = [], sockets = new Set()
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', e => { if (e.type() === 'error') errors.push(e.text()) })
  page.on('request', req => {
    const u = new URL(req.url())
    if (u.origin === base && u.protocol === 'http:') paths.push(u.pathname)
  })
  page.on('response', r => {
    const path = new URL(r.url()).pathname
    if (r.status() >= 400) errors.push([path, r.status()])
    if (r.status() === 206) ranges.push(path)
  })
  page.on('websocket', ws => {
    paths.push('WS')
    sockets.add(ws)
    ws.on('close', () => sockets.delete(ws))
    ws.on('framesent', event => frames.push(JSON.parse(event.payload).type))
  })
  // Keep the external player offline. Check the real request URL and degraded seek UI.
  await page.route('https://player.bilibili.com/**', r => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><meta charset="utf-8"><body style="margin:0;min-height:100vh;background:#172534;color:white;display:grid;place-items:center">外站播放器离线 · 按字幕定位</body>' }))
  await page.addInitScript(({ base, token }) => {
    if (location.origin !== base || window.top !== window) return
    localStorage.setItem('lumina_bearer_token', token)
    const raf = window.requestAnimationFrame.bind(window)
    window.stageFrames = 0
    window.requestAnimationFrame = callback => {
      if (/(Vrm|Orb)Stage-/.test(new Error().stack)) window.stageFrames++
      return raf(callback)
    }
  }, { base, token })
  await page.goto(base + '/#/' + route)
  return { page, paths, ranges, frames, sockets }
}

async function capture(page, name) {
  await page.evaluate(() => document.fonts.ready)
  await page.locator('.toast').first().waitFor({ state: 'hidden' })
  const result = await page.evaluate(() => {
    const containers = 'html,body,.workspace,.note-pane,.pane-scroll,.pane-head,.study-page,.review-page,.split-pane,.reader,.study-wrap'
    const visible = el => el.checkVisibility({ checkVisibilityCSS: true }) && el.clientWidth
    const overflow = [...document.querySelectorAll(containers)].filter(visible)
      .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => [e.className, e.clientWidth, e.scrollWidth])
    const controls = [...document.querySelectorAll('button,a[href],input:not([type=hidden]),select,summary')]
      .filter(el => visible(el) && !el.classList.contains('sr-only'))
    const small = controls.filter(b => b.offsetWidth < 44 || b.offsetHeight < 44)
      .map(b => [b.className, b.getAttribute('aria-label') || b.innerText.slice(0, 15), b.offsetWidth, b.offsetHeight])
    return { overflow, small, controls: controls.length, coarse: matchMedia('(pointer:coarse)').matches }
  })
  const { width, height } = page.viewportSize()
  await page.screenshot({ path: join(shots, name + '.jpg'), quality: 94, animations: 'disabled', caret: 'hide' })
  console.log(name, width, height, 'overflow', result.overflow, 'small touch targets', result.coarse ? result.small : [])
  assert.deepEqual(result.overflow, [])
  if (width < 1400) assert.ok(result.coarse)
  if (result.coarse) assert.deepEqual(result.small, [])
  layouts.push({ name, width, height, overflow: result.overflow, controls: result.controls, undersized: result.coarse ? result.small : undefined })
  check()
}

async function measure({ page, paths }, phase, limit) {
  await page.waitForLoadState('networkidle')
  const seen = new Set(waterfall.flatMap(w => Object.keys(w.chunks)))
  let bytes = 0
  const chunks = {}
  for (const path of new Set(paths)) {
    if (!path.startsWith('/assets/') || seen.has(path) || !/\.(m?js|css)$/.test(path)) continue
    if (phase === 'pdf' && !pdfAsset.test(path)) continue
    bytes += chunks[path] = gzipSync(await readFile(join(web, 'dist', path))).length
  }
  const { resources, stageFrames } = await page.evaluate(() => {
    const resources = performance.getEntriesByType('resource').map(r =>
      [new URL(r.name).pathname, Math.round(r.startTime), Math.round(r.duration), r.transferSize])
    performance.clearResourceTimings()
    return { resources, stageFrames: window.stageFrames }
  })
  console.log(phase, 'gzip', bytes, chunks)
  assert.ok(bytes > 0 && bytes <= limit * 1024)
  assert.equal(stageFrames, 0)
  const ws = paths.filter(p => p === 'WS').length
  const billedResources = phase === 'pdf' ? resources.filter(([path]) => pdfAsset.test(path)) : resources
  const fetchedBytes = billedResources.reduce((sum, [path]) => sum + (chunks[path] ?? 0), 0)
  assert.ok(fetchedBytes >= bytes && fetchedBytes <= limit * 1024)
  console.log(phase, 'gzip including repeated requests', fetchedBytes)
  if (phase !== 'pdf') {
    assert.equal(ws, 0)
    const forbidden = paths.filter(p => optional.test(p) || pdfAsset.test(p))
    if (phase === 'formula') assert.ok(forbidden.length > 0 && forbidden.every(p => /katex/i.test(p)))
    else assert.deepEqual(forbidden, [])
    assert.ok(paths.includes('/me') && paths.includes('/v3/documents'))
    if (phase === 'cold') assert.ok(!paths.some(p => /NoteEditor/.test(p)))
  } else {
    assert.ok(Object.keys(chunks).some(p => /PdfReader-/.test(p)))
    assert.ok(Object.keys(chunks).some(p => /pdf\.worker/.test(p)))
  }
  check()
  waterfall.push({ phase, bytes, fetchedBytes, chunks, cumulativeWs: ws, activeWs: await page.evaluate(() =>
    fetch('/health').then(r => r.json()).then(h => h.active_ws_connections)), stageFrames, errors: [...errors],
    resources: billedResources })
}

async function selectText(page, el, text) {
  await el.scrollIntoViewIfNeeded()
  await el.evaluate((node, quote) => {
    const child = [...node.childNodes].find(n => n.nodeType === Node.TEXT_NODE && n.data.includes(quote))
    const i = child.data.indexOf(quote)
    window.getSelection().setBaseAndExtent(child, i, child, i + quote.length)
  }, text)
  await page.locator('.reader-selection').waitFor()
}

async function desktop(host) {
  const ctx = await open(host, 1440, 900, 'learn')
  const { page, paths, frames, sockets, ranges } = ctx
  const { read, calls, pdfFile } = host
  const loc = sel => page.locator(sel)
  const click = name => button(page, name).click()
  const go = hash => page.evaluate(h => { location.hash = '/' + h }, hash)
  await loc('.note-empty').waitFor()
  await measure(ctx, 'cold', 250)
  await capture(page, '01-empty')
  await loc('.note-empty-actions').getByText('新建笔记').click()
  await loc('.cm-content').waitFor()
  const doc = param(page, 'doc')
  assert.ok(doc)
  const save = async action => {
    const written = wait(page, 'PATCH', '/documents/' + doc)
    await action()
    const res = await written
    assert.equal(res.status(), 200)
    await loc('.save-state.is-saved').waitFor()
    return res.json()
  }
  await loc('.note-title-input').fill('网络原理 · 一次请求的旅程')
  await loc('.note-title-input').press('Enter')
  await loc('.cm-content').focus()
  await save(() => page.keyboard.insertText([
    '## 理解 HTTP', '', '无状态意味着每个请求都应该能被独立理解。', '',
    '连接的复用与消息的语义是两件事。参见 [[传输层]]。', '',
    '## 拆解等待时间', '', '- 建立连接需要多久？', '- 哪一部分随文件大小而变化？', '', '## 原文与推导', '',
  ].join('\n')))
  await loc('[data-wiki]').first().waitFor()
  await measure(ctx, 'edit', 220)
  await save(() => page.keyboard.insertText('估算总时间 $T = 2 RTT + L / R$，再对照讲义核对假设。\n\n'))
  await loc('.cm-content .katex').first().waitFor()
  await measure(ctx, 'formula', 150)
  await capture(page, '02-notebook')
  const add = async tab => {
    await loc('.library-sources [aria-label="添加资料"]').click()
    await loc('.reader-import').waitFor()
    if (tab) await click(tab)
  }
  const submit = async kind => {
    const created = wait(page, 'POST', '/v3/sources')
    await click('导入')
    const data = await (await created).json()
    assert.equal(data.kind, kind, JSON.stringify(data))
    await page.waitForURL(u => u.hash.includes(data.source_id))
    return data
  }
  await add()
  await loc('input[inputmode=url]').fill('https://www.bilibili.com/video/BV16x411V7Qg?p=2')
  await loc('input[placeholder="自动从链接推断"]').fill('网络课堂 · 持久连接')
  await loc('#chapters').fill('WEBVTT\n\n00:00.000 --> 00:07.100\n无状态协议的每个请求都包含独立的信息。\n\n00:07.241 --> 00:18.400\n复用一条连接可节省重复握手的等待时间。')
  const video = await submit('video')
  await loc('.cue').nth(1).waitFor()
  await selectText(page, loc('.cue-text').first(), '无状态')
  await save(() => click('插入当前笔记'))
  await capture(page, '03-video')
  await click('0:07.241')
  await save(() => click('插时间点进笔记'))
  const points = (await read('/v3/annotations?source_id=' + video.source_id)).items
  const point = points.find(a => a.anchor.start_ms === 7241)
  assert.ok(point && points.some(a => a.anchor.start_ms === 0))
  await click('0:00.000')
  await loc('.citation-card[data-annotation="' + point.id + '"]').click()
  await page.getByText('目标 0:07.241', { exact: true }).waitFor()
  const embed = new URL(await loc('.reader iframe').getAttribute('src'))
  assert.equal(embed.searchParams.get('page'), '2')
  assert.equal(embed.searchParams.get('t'), '7')
  await page.frameLocator('.reader iframe').getByText('外站播放器离线 · 按字幕定位', { exact: true }).waitFor()
  await capture(page, '04-video-return')
  await add('网页')
  await loc('input[inputmode=url]').fill('https://www.rfc-editor.org/rfc/rfc9110.html')
  const article = await submit('article')
  const abstract = loc('[data-block]').filter({ hasText: /^The Hypertext Transfer Protocol/ }).first()
  const quote = 'The Hypertext Transfer Protocol (HTTP) is a stateless'
  await selectText(page, abstract, quote)
  await save(() => click('插入当前笔记'))
  const [excerpt] = (await read('/v3/annotations?source_id=' + article.source_id)).items
  assert.equal(excerpt.quote, quote)
  await loc('.citation-card[data-annotation="' + excerpt.id + '"]').click()
  await abstract.locator('mark.is-target').waitFor()
  assert.equal(await abstract.locator('mark.is-target').textContent(), quote)
  assert.equal(await abstract.getAttribute('data-block'), excerpt.anchor.block_id)
  await capture(page, '05-article')
  assert.equal(sockets.size, 0)
  assert.ok(!paths.includes('WS'))
  await abstract.locator('mark').first().evaluate(el => window.getSelection().selectAllChildren(el))
  await click('问 AI')
  await page.getByLabel('提问内容').fill('无状态与复用连接有矛盾吗？')
  await click('发送提问')
  await button(page, '插入讲解').waitFor()
  await button(page, '朗读回答').waitFor()
  assert.deepEqual(frames, ['study_ask'])
  assert.ok(calls[0].stream && calls[0].text.includes(quote))
  await capture(page, '06-ask')
  assert.match((await save(() => click('插入讲解'))).markdown, /AI 讲解/)
  await loc('.ask-panel').waitFor({ state: 'detached' })
  assert.deepEqual(paths.filter(p => pdfAsset.test(p)), [])
  assert.equal((await read('/v3/entitlements')).ai_used, 1)

  await add('PDF')
  await loc('.reader-import input[type=file]').setInputFiles(pdfFile)
  const pdf = await submit('pdf')
  assert.equal(pdf.unit_count, 100)
  await loc('[data-page="1"][aria-busy=false]').waitFor()
  assert.ok(ranges.includes('/v3/sources/' + pdf.source_id + '/file'))
  await measure(ctx, 'pdf', 900)
  const jump = async pageNo => {
    await loc('.page-number').fill(String(pageNo))
    await loc('.page-number').press('Enter')
    await loc('[data-page="' + pageNo + '"][aria-busy=false]').waitFor()
    assert.ok(await loc('.pdf-page canvas').count() < 10)
  }
  await jump(18)
  const formula = loc('[data-page="18"] .textLayer span').filter({ hasText: 'T = 2 RTT' }).first()
  await formula.waitFor()
  await capture(page, '07-pdf')
  await click('框选公式/图表')
  const box = await formula.boundingBox()
  await page.mouse.move(box.x - 8, box.y - 8)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width + 8, box.y + box.height + 8, { steps: 6 })
  await page.mouse.up()
  await loc('img[alt="仅本地裁图预览"]').waitFor()
  await capture(page, '08-formula-preview')
  const saved = await save(() => click('确认并插入当前笔记'))
  await loc('.citation-thumb img').waitFor()
  const id = await loc('.citation-thumb').getAttribute('data-annotation')
  assert.ok(saved.markdown.includes(id))
  const crop = await read('/v3/annotations/' + id)
  assert.equal(crop.anchor.page, 18)
  assert.equal(crop.anchor.rects.length, 1)
  assert.ok(crop.image_url)
  await jump(100)
  await loc('.citation-card').filter({ hasText: '第 18 页' }).click()
  const mark = loc('[data-page="18"] .pdf-mark.is-target')
  await mark.waitFor()
  await page.waitForFunction(() => document.querySelector('.page-number').value === '18')
  const a = await formula.boundingBox(), b = await mark.boundingBox()
  const drift = [a.x - 8 - b.x, a.y - 8 - b.y, a.x + a.width + 8 - b.x - b.width, a.y + a.height + 8 - b.y - b.height]
  console.log('PDF 100 pages, 206 responses', ranges.length, 'crop edge deltas', drift)
  assert.ok(drift.every(n => Math.abs(n) <= 2))
  await capture(page, '09-return-page-18')

  await go('index')
  await page.getByLabel('全库检索', { exact: true }).fill('无状态')
  await loc('.hits .hit-main').first().waitFor()
  await capture(page, '10-index')
  const channels = await loc('.hit-head .pill').allTextContents()
  assert.ok(channels.includes('课程节点') && channels.includes('摘录') && channels.includes('笔记'), JSON.stringify(channels))
  const sources = await read('/v3/search?q=无状态&scope=source')
  assert.ok(sources.hits.some(h => h.target.source_id === video.source_id))
  await loc('.hit-main').filter({ hasText: '摘录' }).first().click()
  await loc('.reader-video .cue').first().waitFor()
  assert.equal(param(page, 'source'), video.source_id)
  await go('index')
  await page.getByLabel('全库检索', { exact: true }).fill('持久连接')
  await loc('.hit-head .pill').filter({ hasText: '资料' }).first().waitFor()
  await loc('.hit-main').first().click()
  await loc('.reader-video').waitFor()
  assert.equal(param(page, 'source'), video.source_id)
  await go('index')
  await page.getByLabel('全库检索', { exact: true }).fill('重复握手')
  await loc('.hit-main').filter({ hasText: '课程节点' }).filter({ hasText: '重复握手' }).first().click()
  await page.getByText('目标 0:07.241', { exact: true }).waitFor()
  assert.equal(param(page, 'node'), point.node_id)
  await go('today')
  await loc('.study-quota').waitFor()
  assert.equal(await button(page, '温和').getAttribute('aria-pressed'), 'true')
  await click('自由')
  await page.getByLabel('自主记录').fill('梳理请求、响应和连接复用之间的关系。')
  await click('保存记录')
  await page.getByText('梳理请求、响应和连接复用之间的关系。', { exact: true }).waitFor()
  await click('严格')
  await page.getByLabel('加入计划').selectOption(video.source_id)
  await button(page, '确认读完本段').waitFor()
  await click('开始')
  await page.waitForFunction(() => document.querySelector('.study-focus time').innerText !== '00:00:00')
  await capture(page, '11-today')
  const stop = wait(page, 'POST', '/study/focus')
  await click('停止')
  assert.ok((await (await stop).json()).focus_sec >= 1)
  for (let i = 0; i < 2; i++) {
    const progress = wait(page, 'POST', '/study/progress')
    await click('确认读完本段')
    assert.equal((await progress).status(), 200)
  }
  await click('开始两分钟验真')
  await page.getByLabel('回答', { exact: true }).fill('同一个站点连续加载两张图片时可以共用连接，节省一次握手。每个请求仍然要说明资源地址。')
  await capture(page, '12-strict-quiz')
  await click('提交回答')
  await page.getByText('已通过验真', { exact: true }).waitFor()
  assert.equal((await read('/v3/entitlements')).ai_used, 3)
  assert.equal((await read('/me')).voice_used_sec, 0)
  assert.equal(calls.length, 3)
  assert.ok(calls[0].stream && calls[0].text.includes(quote))
  assert.equal(calls.filter(c => !c.stream).length, 2)
  assert.ok(calls[2].text.includes('reference'))
  await capture(page, '13-checked')
  await click('去复习')
  await loc('.rv-card .rv-concept').waitFor()
  await loc('.rv-anchor').click()
  await page.getByText('目标 0:07.241', { exact: true }).waitFor()
  assert.equal(param(page, 'node'), point.node_id)
  await tool(page, '先修星图')
  await loc('.graph-canvas').waitFor()
  await go('learn?doc=' + doc)
  await loc('.cm-content').waitFor()
  await loc('[data-tools-trigger]:visible').click()
  assert.equal(await loc('.tools-menu [role=menuitemcheckbox]').getAttribute('aria-checked'), 'false')
  await page.keyboard.press('Escape')
  await tool(page, '陪学模式')
  await loc('.stage-status.is-open').waitFor()
  await tool(page, '陪学模式')
  await loc('.dock').waitFor({ state: 'detached' })
  await openLab(page, 'decay')
  await page.waitForLoadState('networkidle')
  assert.equal(sockets.size, 0)
  assert.equal((await read('/health')).active_ws_connections, 0)
  check()
  await page.close()
  return { doc, id, pdf, article, excerpt }
}

async function touch(host, { doc, id, pdf, article, excerpt }) {
  for (const [width, height] of [[1024,768],[800,1280]]) {
    for (const [source, aid, sel] of [[article, excerpt.id, 'mark.is-target'], [pdf, id, '[data-page="18"] .pdf-mark.is-target']]) {
      const { page, paths } = await open(host, width, height, 'learn?doc=' + doc)
      await page.locator('.cm-content').waitFor()
      const card = page.locator('.cm-content .citation-card[data-annotation="' + aid + '"]').first()
      await card.tap()
      await page.locator(sel).waitFor()
      await page.waitForLoadState('networkidle')
      assert.equal(param(page, 'source'), source.source_id)
      const panes = await page.locator('.split-pane:visible').evaluateAll(list => list.map(el => el.getBoundingClientRect().toJSON()))
      assert.equal(panes.length, 2)
      assert.ok(panes.every(p => p.width >= 320) && panes[0].right <= panes[1].left)
      assert.ok(!paths.includes('WS'))
      if (source.kind === 'article') assert.ok(!paths.some(p => pdfAsset.test(p)))
      await capture(page, 'tablet-' + width + '-' + source.kind)
      await page.close()
    }
  }
  const { page, paths } = await open(host, 390, 844, 'learn?doc=' + doc)
  await page.locator('.cm-content').waitFor()
  assert.equal(await page.locator('.split-pane:visible').count(), 1)
  await capture(page, 'phone-notebook')
  await page.locator('.tabbar').getByText('今日').tap()
  await page.getByText('已通过验真', { exact: true }).waitFor()
  await capture(page, 'phone-today')
  await page.locator('.tabbar').getByText('复习').tap()
  await page.locator('.rv-reveal').tap()
  await capture(page, 'phone-review')
  const rated = page.waitForResponse(r => r.url().endsWith('/rate') && r.request().method() === 'POST')
  await page.locator('.rate-3').tap()
  const result = await (await rated).json()
  assert.equal(result.node.last_rating, 3)
  assert.ok(Date.parse(result.node.next_review_at) > Date.parse(result.node.last_review_at))
  assert.equal((await host.read('/v3/entitlements')).ai_used, 3)
  assert.ok(!paths.some(p => p === 'WS' || pdfAsset.test(p)))
  await page.close()
}

await withServer(async host => {
  const result = await desktop(host)
  await touch(host, result)
  await faultCases({ ...host, token: host.issue })
  check()
  await writeFile(join(proof, 'waterfall.json'), JSON.stringify({
    chrome: host.browser.version(), disabledCache: true, waterfall, layouts, errors,
  }, null, 1) + '\n')
  console.log('PASS unified', layouts.length, 'screenshots, desktop, tablet and phone, no page or console errors')
})
