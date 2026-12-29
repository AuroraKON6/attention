// Run against the current production build on a fresh FastAPI + SQLite server.
import assert from 'node:assert/strict'
import { faultCases } from './e2e_v3_faults.mjs'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { shots, startBrowser, startServer, tool, web } from './e2e_host.mjs'

const secret = randomBytes(32).toString('hex')
const user = 'browser-a'
const desktop = [1440, 900]
const landscape = [1024, 768]
const portrait = [800, 1280]
const phone = [390, 844]
const errors = []
const expected = []
const waterfall = []
const dir = await mkdtemp(join(tmpdir(), 'lumina-browser-'))
const server = startServer(join(dir, 'w1.sqlite3'), secret)
let browser, base

function token(sub) {
  const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url')
  const body = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({ sub, exp: Math.floor(Date.now() / 1000) + 900 })
  return body + '.' + createHmac('sha256', secret).update(body).digest('base64url')
}

async function api(path, data, method = data ? 'POST' : 'GET', sub = user) {
  const res = await fetch(base + path, {
    method, headers: { authorization: 'Bearer ' + token(sub), 'content-type': 'application/json' },
    body: JSON.stringify(data),
  })
  const body = await res.json()
  assert.ok(res.ok, method + ' ' + path + ' ' + JSON.stringify(body))
  return body
}

const doc = id => '/v3/documents/' + id
const create = data => api('/v3/documents', data)
const button = (page, name) => page.getByRole('button', { name, exact: true })
const editor = page => page.locator('.cm-content')
const title = page => page.locator('.note-title-input')
const saved = page => page.locator('.save-state.is-saved').waitFor()
const patch = (page, id) => page.waitForResponse(r => r.request().method() === 'PATCH' && r.url() === base + doc(id))
const tree = (page, name) => page.locator('.tree-main[title="' + name + '"]')
const checkErrors = () => assert.deepEqual(errors, [])

async function open(size, route = '', sub = user, allowed = () => false) {
  const [width, height] = size
  const touch = width < 1400
  const page = await browser.newPage({
    viewport: { width, height }, locale: 'zh-CN', isMobile: touch, hasTouch: touch, deviceScaleFactor: 2,
  })
  page.setDefaultTimeout(9000)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
  const paths = []
  const sockets = new Set()
  function fault(kind, url, message) {
    const path = url && new URL(url, base).pathname
    const record = [kind, path, message]
    if (allowed(path, String(message))) expected.push(record)
    else errors.push(record)
  }
  page.on('pageerror', e => errors.push(['page', e.message]))
  page.on('console', e => { if (e.type() === 'error') fault('console', e.location().url, e.text()) })
  page.on('requestfailed', r => {
    const message = r.failure()?.errorText
    if (message !== 'net::ERR_ABORTED') fault('network', r.url(), message)
  })
  page.on('response', r => { if (r.status() >= 400) fault('http', r.url(), r.status()) })
  page.on('request', r => {
    const url = new URL(r.url())
    if (url.origin !== base && url.protocol !== 'data:' && url.protocol !== 'blob:') errors.push(['external', url.origin])
    paths.push(url.pathname)
  })
  page.on('websocket', ws => {
    sockets.add(ws)
    paths.push('WS')
    ws.on('close', () => sockets.delete(ws))
  })
  await page.addInitScript(jwt => {
    localStorage.setItem('lumina_bearer_token', jwt)
    // Observe scheduling without suppressing frames or replacing any application data.
    const pending = new Set()
    const request = window.requestAnimationFrame.bind(window)
    const cancel = window.cancelAnimationFrame.bind(window)
    window.framesOfStage = { total: 0, pending }
    window.requestAnimationFrame = callback => {
      if (!/(Vrm|Orb)Stage-/.test(new Error().stack)) return request(callback)
      const id = request(t => { pending.delete(id); callback(t) })
      pending.add(id)
      window.framesOfStage.total++
      return id
    }
    window.cancelAnimationFrame = id => { pending.delete(id); cancel(id) }
  }, token(sub))
  await page.goto(base + '/?user=browser-a#/learn' + route)
  return { page, cdp, paths, sockets }
}

async function shot(page, name) {
  await page.evaluate(() => document.fonts.ready)
  const overflow = await page.evaluate(() => [...document.querySelectorAll('html,body,.workspace,.note-pane,.pane-scroll,.pane-head,.drawer')]
    .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
    .map(el => [el.className || el.nodeName, el.clientWidth, el.scrollWidth]))
  assert.deepEqual(overflow, [], 'Horizontal overflow ' + name + ' ' + JSON.stringify(overflow))
  checkErrors()
  await page.screenshot({ path: join(shots, name + '.jpg'), quality: 94, animations: 'disabled', caret: 'hide' })
  console.log('Screenshot', name, page.viewportSize())
}

async function measure({ page, paths }, phase, limitKiB) {
  await page.waitForLoadState('networkidle')
  const resources = await page.evaluate(() => performance.getEntriesByType('resource').map(r =>
    [new URL(r.name).pathname, Math.round(r.startTime), Math.round(r.duration), r.transferSize]))
  const seen = new Set(waterfall.flatMap(item => item.resources.map(row => row[0])))
  let bytes = 0, fonts = 0
  const chunks = {}
  for (const path of new Set(paths)) {
    if (seen.has(path) || !path.startsWith('/assets/')) continue
    const data = await readFile(join(web, 'dist', path))
    if (/\.(js|css)$/.test(path)) {
      chunks[path] = gzipSync(data).length
      bytes += chunks[path]
    } else if (/\.(woff2?|ttf)$/.test(path)) fonts += data.length
  }
  console.log('Network', phase, 'JS+CSS gzip bytes', bytes, 'fonts bytes', fonts, chunks)
  waterfall.push({ phase, bytes, fonts, chunks, resources })
  await page.evaluate(() => performance.clearResourceTimings())
  assert.ok(bytes > 0 && bytes <= limitKiB * 1024)
  assert.deepEqual(paths.filter(p => /WS|VrmStage|OrbStage|CompanionMode|ExamplesDialog|Lab-|three|\.vrm|mock|sample|pdf/i.test(p)), [])
  assert.ok(paths.includes('/me') && paths.includes('/v3/documents'))
  if (phase !== 'formula') assert.deepEqual(paths.filter(p => /katex/i.test(p)), [])
  if (phase === 'cold') assert.deepEqual(paths.filter(p => /NoteEditor/.test(p)), [])
  assert.equal(await page.evaluate(() => window.framesOfStage.total), 0)
  checkErrors()
}

const body = [
  '当两点逐渐靠近，割线就趋近于曲线在这一点的切线。参见 [[导数的定义|导数的定义]]。',
  '', '## 从割线到切线', '',
  '对函数 $f(x)=x^2$，在 $x=2$ 处考察增量与变化率。',
  '', '$$',
  String.raw`\lim_{h\to 0}\frac{(2+h)^2-4}{h} = \lim_{h\to 0}(4+h) = 4`,
  '$$', '', '## 用代码验证', '',
  '~~~python', 'def slope(h):', '    return ((2 + h)**2 - 4) / h', '~~~', '',
  '取 h = 0.01，得到 4.01。步长越小，估计值越接近 4。',
  '', '📘 英文术语 derivative 表示导数。',
].join('\n').replaceAll('~~~', '```')

async function workspace() {
  const ctx = await open(desktop)
  const { page } = ctx
  await page.getByText('开始第一篇笔记').waitFor()
  await measure(ctx, 'cold', 250)
  await shot(page, '01-empty')
  await page.locator('.note-empty-actions').getByText('新建笔记').click()
  await editor(page).waitFor()
  const id = new URLSearchParams(page.url().split('#/learn?')[1]).get('doc')
  assert.ok(id)
  await title(page).fill('导数的定义')
  await title(page).press('Enter')
  await editor(page).focus()
  const savedBody = patch(page, id)
  const definition = '函数在某一点的瞬时变化率，等于该点的切线斜率。'
  await page.keyboard.insertText(definition)
  assert.equal((await savedBody).status(), 200)
  await saved(page)
  assert.equal((await api(doc(id))).markdown, definition)
  await measure(ctx, 'edit', 220)

  const folder = await create({ kind: 'folder', title: '数学' })
  const sub = await create({ kind: 'folder', title: '微积分', parent_id: folder.id })
  const note = await create({ kind: 'note', title: '变化率与切线', parent_id: sub.id, tags: ['导数', '微积分'] })
  await create({ kind: 'note', title: '周末复习', markdown: '复习 [[数学/微积分/变化率与切线|切线斜率]]，再画出函数图像。' })
  const source = await api('/sources', { kind: 'markdown', title: '微积分讲义', text:
    '## 瞬时变化率\n\n汽车在某一瞬间的速度，可以用一段很短时间内的平均速度来近似。\n\n## 几何意义\n\n连接曲线上两个点就得到割线。固定第一个点，让第二个点沿曲线接近它，观察割线斜率的变化。\n\n## 练习\n\n试着把同样的方法用到三次函数上。' })
  const route = '?doc=' + note.id
  const tab = await open(landscape, route)
  await editor(tab.page).focus()
  const ime = '当两点逐渐靠近'
  const writing = patch(tab.page, note.id)
  await tab.cdp.send('Input.imeSetComposition', { text: ime, selectionStart: ime.length, selectionEnd: ime.length })
  await tab.cdp.send('Input.insertText', { text: ime })
  await tab.page.keyboard.insertText(body.slice(ime.length))
  assert.equal((await writing).status(), 200)
  await saved(tab.page)
  assert.equal((await api(doc(note.id))).markdown, body)
  await tab.page.close()

  await page.reload()
  await page.waitForLoadState('networkidle')
  await page.evaluate(() => performance.clearResourceTimings())
  await tree(page, '数学').click()
  await tree(page, '微积分').click()
  await tree(page, note.title).click()
  await page.locator('.cm-content .katex').first().waitFor()
  await page.locator('.cm-code-copy').waitFor()
  await page.locator('[data-wiki]').waitFor()
  await page.locator('.backlink').filter({ hasText: '周末复习' }).waitFor()
  await page.locator('.outline-item').filter({ hasText: '用代码验证' }).waitFor()
  await measure(ctx, 'formula', 150)
  await shot(page, '02-notebook')
  await writeFile(join(shots, 'waterfall.json'), JSON.stringify(waterfall, null, 1) + '\n')
  await page.close()
  return { note, source, route, sub }
}

async function menu(page, name, action) {
  await tree(page, name).hover()
  await button(page, name + ' 的更多操作').click()
  await page.getByRole('menuitem', { name: action }).click()
}

async function searchAndCarry({ note, sub }) {
  const duplicate = await create({ kind: 'note', title: note.title, markdown: '另一篇同名笔记。' })
  assert.equal((await api(doc(duplicate.id) + '/backlinks')).items.length, 0)
  const { page } = await open(desktop)
  await page.locator('.library').waitFor()
  await page.keyboard.press('Control+k')
  const response = page.waitForResponse(r => r.url().includes('/v3/search?'))
  await page.locator('.search-input').fill('derivative')
  const hit = (await (await response).json()).hits.find(h => h.channel === 'document')
  assert.deepEqual(hit.target, { doc_id: note.id, offset: body.indexOf('derivative') })
  await page.locator('.hit').filter({ hasText: '数学/微积分/变化率与切线' }).waitFor()
  assert.equal(await page.locator('.hit-snippet mark').first().innerText(), 'derivative')
  await shot(page, '03-search')
  await page.locator('.hit-main').first().click()
  await page.waitForURL(base + '/?user=browser-a#/learn?doc=' + note.id + '&offset=' + hit.target.offset)
  await editor(page).waitFor()
  await page.waitForFunction(() => document.querySelector('.cm-content .katex'))
  await editor(page).focus()
  await page.waitForFunction(() => {
    const s = window.getSelection()
    return s.focusNode?.textContent.slice(s.focusOffset).startsWith('derivative')
  })
  await menu(page, sub.title, '移动到')
  await page.locator('.pick-main').getByText('笔记库根目录').click()
  const moved = patch(page, sub.id)
  await button(page, '移动到这里').click()
  assert.equal((await moved).status(), 200)
  const backlinks = (await api(doc(note.id) + '/backlinks')).items
  assert.equal(backlinks.length, 1)
  assert.equal((await api(doc(backlinks[0].doc_id))).markdown, '复习 [[微积分/变化率与切线|切线斜率]]，再画出函数图像。')
  await page.waitForFunction(() => document.querySelectorAll('.crumb').length === 1)
  await page.waitForFunction(() => !document.querySelector('.backlink')?.textContent.includes('数学/微积分/'))
  await page.locator('.backlink').filter({ hasText: '微积分/变化率与切线' }).waitFor()
  await page.locator('.backlink').click()
  await page.waitForFunction(() => document.querySelector('.note-title-input')?.value === '周末复习')
  const raw = '---\ntags: [极限, 微积分]\nextra: 保留未知元数据\n---\n\n' + body + '\n\n'
  const uploaded = page.waitForResponse(r => r.url().endsWith('/v3/documents/import'))
  await page.locator('.library input[type=file]').setInputFiles({ name: '课堂摘记.md', mimeType: 'text/markdown', buffer: Buffer.from(raw) })
  const imported = await (await uploaded).json()
  assert.equal(imported.markdown, raw)
  assert.deepEqual(imported.tags, ['极限', '微积分'])
  await page.waitForFunction(() => document.querySelector('.note-title-input')?.value === '课堂摘记')
  const download = page.waitForEvent('download')
  await menu(page, imported.title, '导出 Markdown')
  const file = await download
  assert.equal(file.suggestedFilename(), '课堂摘记.md')
  const bytes = await readFile(await file.path())
  assert.equal(bytes.toString(), raw)
  const again = page.waitForResponse(r => r.url().endsWith('/v3/documents/import'))
  await page.locator('.library input[type=file]').setInputFiles({ name: '复习副本.md', mimeType: 'text/markdown', buffer: bytes })
  assert.equal((await (await again).json()).markdown, raw)
  console.log('PASS search offset', hit.target.offset, 'move + backlink, Obsidian roundtrip bytes', bytes.length)
  await page.close()
}

async function inspectTouch(page, name) {
  const drawer = page.locator('.drawer')
  if (await drawer.count()) {
    assert.ok(await drawer.evaluate(el => el.firstElementChild.offsetWidth === el.clientWidth), 'Drawer should fill allotted width')
  }
  const small = await page.evaluate(() => {
    const scope = document.querySelector('.drawer') ?? document
    return [...scope.querySelectorAll('button')].filter(b => b.checkVisibility({ checkVisibilityCSS: true }))
      .map(b => [b.className, b.getAttribute('aria-label') ?? b.innerText.slice(0, 10), b.offsetWidth, b.offsetHeight])
      .filter(([, , width, height]) => width < 44 || height < 44)
  })
  assert.deepEqual(small, [], name + ' ' + JSON.stringify(small))
}

async function mobile({ route, source, note }, size, name) {
  const { page, paths } = await open(size, route + '&source=' + source.source_id)
  const seg = label => page.locator('button.seg-item').filter({ hasText: label })
  const split = page.locator('.split-pane:visible')
  await page.locator('.source-pane').waitFor()
  assert.ok(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches))
  if (size === phone) {
    assert.equal(await split.count(), 1)
    await shot(page, name + '-source')
    await inspectTouch(page, name)
    await seg('笔记').tap()
    await page.locator('.note-pane').waitFor()
    assert.equal(await split.count(), 1)
  } else {
    await page.locator('.split.is-both').waitFor()
    assert.equal(await split.count(), 2)
    const [left, right] = await split.evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()))
    assert.ok(left.width >= 320 && right.width >= 320 && left.right <= right.left)
    await seg('资料').tap()
    assert.equal(await split.count(), 1)
    await seg('双栏').tap()
    assert.equal(await split.count(), 2)
  }
  await page.locator('.cm-content .katex').first().waitFor()
  await page.waitForLoadState('networkidle')
  await shot(page, name + '-note')
  await inspectTouch(page, name)
  await button(page, '复制代码').scrollIntoViewIfNeeded()
  const accessible = await button(page, '复制代码').evaluate(b => {
    const rect = b.getBoundingClientRect()
    return [1, 43].every(d => b.contains(document.elementFromPoint(rect.x + 20, rect.y + d)))
  })
  assert.ok(accessible, 'Code copy control clipped')
  await page.locator('.note-scroll').evaluate(el => el.scrollTo(0, 0))
  await button(page, '打开笔记库').tap()
  await tree(page, note.title).waitFor()
  await page.locator('.drawer').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)))
  // Allow the browser's native tap highlight to fade before recording the drawer.
  await page.waitForTimeout(300)
  await shot(page, name + '-drawer')
  await inspectTouch(page, name + ' drawer')
  await button(page, '收起目录').tap()
  await button(page, '大纲与链接').tap()
  await page.locator('.drawer .backlink').first().waitFor()
  await inspectTouch(page, name + ' context')
  await button(page, '收起').tap()
  if (size === phone) {
    await seg('资料').tap()
    await page.locator('.source-pane').waitFor()
  }
  assert.ok(!paths.includes('WS'))
  await page.close()
}

async function companion({ route }) {
  const { page, paths, sockets } = await open(desktop, route)
  await editor(page).waitFor()
  assert.ok(!paths.includes('WS'))
  await tool(page, '陪学模式')
  await page.locator('.stage-status.is-open').waitFor()
  await page.waitForFunction(() => window.framesOfStage.total >= 3)
  assert.equal(sockets.size, 1)
  await button(page, '3D 舞台').click()
  const canvas = page.locator('[data-scene=crystal] canvas')
  await canvas.waitFor()
  const gl = await canvas.evaluateHandle(el => el.getContext('webgl2'))
  assert.equal(await gl.evaluate(ctx => ctx.isContextLost()), false)
  await page.waitForFunction(() => window.framesOfStage.pending.size > 0)
  await shot(page, '04-companion')
  await tool(page, '陪学模式')
  await page.locator('.dock').waitFor({ state: 'detached' })
  await page.waitForFunction(ctx => ctx.isContextLost() && !window.framesOfStage.pending.size, gl)
  await page.waitForLoadState('networkidle')
  await shot(page, '05-closed')
  assert.equal((await api('/health')).active_ws_connections, 0)
  assert.equal(sockets.size, 0)
  console.log('PASS companion WebGL lost, RAF pending 0, active WS 0')
  await page.close()
}

async function pendingEdit() {
  const note = await create({ kind: 'note', title: '即时保存测试' })
  const { page } = await open(desktop, '?doc=' + note.id)
  await editor(page).focus()
  await page.keyboard.insertText('分栏前的内容')
  await tree(page, '微积分讲义').click()
  await page.locator('.split.is-both').waitFor()
  await button(page, '关闭资料').click()
  await page.locator('.source-pane').waitFor({ state: 'detached' })
  assert.equal(await editor(page).innerText(), '分栏前的内容')
  await editor(page).focus()
  await page.keyboard.insertText('快速跳转前的内容')
  await page.locator('.save-state.is-dirty').waitFor()
  const outgoing = patch(page, note.id)
  await page.keyboard.press('Control+k')
  await page.locator('.search-input').waitFor()
  assert.equal((await outgoing).status(), 200)
  assert.equal((await api(doc(note.id))).markdown, '分栏前的内容快速跳转前的内容')
  await page.close()
  console.log('PASS pending edit before switching views')
}

async function conflictAndOffline({ route, note }) {
  const endpoint = doc(note.id)
  const { page } = await open(desktop, route, user, (path, msg) => path === endpoint && /\b409\b|ERR_INTERNET_DISCONNECTED/.test(msg))
  const draft = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), 'lumina.draft.jwt.' + user + '.' + note.id)
  const other = await open(landscape, route)
  await editor(page).waitFor()
  await saved(page)
  await editor(other.page).focus()
  await saved(other.page)
  const first = patch(other.page, note.id)
  await other.page.keyboard.insertText('平板端补记：先画出割线。\n\n')
  const firstPatch = await first
  assert.equal(firstPatch.status(), 200)
  await saved(other.page)
  const stale = patch(page, note.id)
  await editor(page).focus()
  await page.keyboard.insertText('电脑端补记：先看几何意义。\n\n')
  const failed = await stale
  assert.equal(failed.status(), 409)
  assert.equal(firstPatch.request().postDataJSON().base_rev, failed.request().postDataJSON().base_rev)
  await page.locator('.conflict-bar').waitFor()
  await page.locator('.save-state.is-conflict').waitFor()
  assert.match((await draft()).markdown, /电脑端补记/)
  assert.match((await api(endpoint)).markdown, /平板端补记/)
  await shot(page, '06-conflict')
  await button(page, '比较').click()
  await page.locator('.compare-body').waitFor()
  for (const t of ['平板端补记', '电脑端补记']) assert.ok((await page.locator('.compare-body').innerText()).includes(t))
  await page.keyboard.press('Escape')
  await button(page, '另存为新笔记').click()
  await page.waitForFunction(() => document.querySelector('.note-title-input')?.value.includes('本地副本'))
  assert.equal(await draft(), null)
  const copy = new URLSearchParams(page.url().split('#/learn?')[1]).get('doc')
  assert.notEqual(copy, note.id)
  assert.match((await api(doc(copy))).markdown, /电脑端补记/)
  await page.close()
  await other.page.close()

  const { page: offline } = await open(desktop, route, user, (path, msg) => path === endpoint && msg.includes('ERR_INTERNET_DISCONNECTED'))
  await editor(offline).focus()
  await offline.waitForLoadState('networkidle')
  await offline.context().setOffline(true)
  await offline.keyboard.insertText('离线补充：画图时标注坐标。\n\n')
  await offline.locator('.save-state.is-offline').waitFor()
  await shot(offline, '07-offline')
  const resumed = patch(offline, note.id)
  await offline.context().setOffline(false)
  assert.equal((await resumed).status(), 200)
  await saved(offline)
  assert.match((await api(endpoint)).markdown, /^离线补充：画图时标注坐标。\n\n平板端补记/)
  await offline.close()
  console.log('PASS equal base_rev 200/409, compare and keep both, offline draft and reconnect')
}

async function deniedAndQuota({ note, route }) {
  const sub = 'browser-b'
  const { page } = await open(desktop, route, sub, (path, msg) => path?.startsWith(doc(note.id)) && /\b404\b/.test(msg))
  await page.getByText('这篇笔记不存在或已被删除').waitFor()
  assert.ok(!(await page.locator('body').innerText()).includes(note.title))
  assert.ok(expected.some(([kind, path, status]) => kind === 'http' && path === doc(note.id) && status === 404))
  await shot(page, '08-denied')
  await page.close()
  await api('/sources', { kind: 'text', title: '函数入门', text: '导数用来描述函数变化的快慢。' }, 'POST', sub)
  const queue = await api('/reviews/voice', {}, 'POST', sub)
  await api('/reviews/' + queue.script[0].node_id + '/rate', {
    session_id: queue.session_id, transcript: '描述函数变化的快慢', seconds: 600,
  }, 'POST', sub)
  assert.equal((await api('/me', undefined, 'GET', sub)).voice_used_sec, 600)
  const { page: limited } = await open(desktop, '', sub)
  await tool(limited, '陪学模式')
  await limited.locator('.dock-banner').filter({ hasText: '本月语音额度已用完' }).waitFor()
  await shot(limited, '09-quota')
  await limited.close()
  console.log('PASS tenant B 404 and voice quota 600/600')
}

async function latency() {
  const text = '求导法则和切线斜率，可以通过函数图像来理解。每次改变一点点，观察曲线如何变化。\n'.repeat(3000).slice(0, 100000)
  const note = await create({ kind: 'note', title: '十万字连续输入', markdown: text })
  const { page } = await open(landscape, '?doc=' + note.id)
  await editor(page).focus()
  await page.waitForLoadState('networkidle')
  await page.evaluate(() => {
    window.samples = []
    document.addEventListener('keydown', e => {
      const start = performance.now()
      const count = window.samples.length + 1
      window.nextFrame = new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const line = document.querySelector('.cm-content .cm-line')
        const selection = window.getSelection()
        window.samples.push(performance.now() - start)
        resolve(line.textContent[count - 1] === e.key && line.contains(selection.focusNode) && selection.focusOffset === count)
      })))
    }, true)
  })
  const keys = 'abcdefghij'.repeat(10)
  for (const key of keys) {
    await page.keyboard.press(key)
    assert.ok(await page.evaluate(() => window.nextFrame), 'Caret or character mismatch')
  }
  const samples = await page.evaluate(() => window.samples)
  assert.equal(samples.length, 100)
  const p95 = samples.sort((a, b) => a - b)[94]
  await saved(page)
  assert.ok((await api(doc(note.id))).markdown === keys + text, 'Missing keystrokes')
  console.log('Tablet emulation, 100k chars + 100 keys, keydown to second RAF P95 ms', p95.toFixed(1))
  assert.ok(p95 <= 100)
  await page.close()
}

try {
  await mkdir(shots, { recursive: true })
  base = await server.ready
  browser = await startBrowser()
  console.log('Production', base, 'Chrome', browser.version())
  const data = await workspace()
  await mobile(data, landscape, 'tablet-landscape')
  await mobile(data, portrait, 'tablet-portrait')
  await mobile(data, phone, 'phone')
  await companion(data)
  await pendingEdit()
  await searchAndCarry(data)
  await conflictAndOffline(data)
  await deniedAndQuota(data)
  await latency()
  await faultCases({ browser, base, api, token })
  checkErrors()
  console.log('Expected fault responses and offline errors', expected)
  console.log('PASS production W1, unexpected network, console and page errors = 0')
} finally {
  await browser?.close()
  await server.stop()
  await rm(dir, { recursive: true, force: true })
}
