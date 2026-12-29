// Studio desk against vite preview + ?api=mock. Real Chrome, no backend.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root, startBrowser, web } from './e2e_host.mjs'

const shots = join(root, '.orch/runs/run-lumina-v3-studio/screenshots')
const desk = join(root, '.orch/runs/run-lumina-v3-workbench-graph/screenshots')
await mkdir(shots, { recursive: true })
await mkdir(desk, { recursive: true })
const port = 4173
const base = `http://127.0.0.1:${port}`
const preview = spawn('npx', ['--no-install', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
  cwd: web, stdio: ['ignore', 'pipe', 'pipe'],
})
let boot = ''
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('vite preview 未起来\n' + boot)), 30000)
    const take = (chunk) => {
      boot += chunk
      if (boot.includes(String(port))) { clearTimeout(timer); resolve() }
    }
    preview.stdout.on('data', take)
    preview.stderr.on('data', take)
    preview.once('exit', (code) => { clearTimeout(timer); reject(new Error('preview exit ' + code + '\n' + boot)) })
  })

  const browser = await startBrowser()
  const errors = []
  const cold = []
  let watchCold = false
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return
    const text = msg.text()
    if (/favicon|net::ERR_FILE/i.test(text)) return
    errors.push(text)
  })
  page.on('request', (req) => { if (watchCold) cold.push(req.url()) })
  page.on('websocket', (ws) => errors.push('意外的 WebSocket ' + ws.url()))

  const btn = (name, exact = true) => page.getByRole('button', { name, exact })
  async function ensureStudio() {
    const toggle = page.getByRole('button', { name: 'Studio 创作台', exact: true })
    if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
    await page.locator('.studio-dock').waitFor()
  }
  async function showSources() {
    const open = page.getByRole('button', { name: '选择来源', exact: true })
    if (await open.count()) await open.click()
  }
  async function selectAll() {
    await showSources()
    const all = btn('全选')
    if (await all.isEnabled()) await all.click()
    await page.locator('.studio-source input:checked').first().waitFor()
  }
  async function studioPane(name) {
    await page.getByRole('group', { name: 'Studio 分区' }).getByRole('button', { name, exact: true }).click()
  }
  async function deskShot(name) {
    await quiet()
    const leak = await overflow()
    assert.deepEqual(leak, { boxes: [], poke: [] }, name + ' 横向溢出 ' + JSON.stringify(leak))
    await page.screenshot({ path: join(desk, name), type: 'jpeg', quality: 95, animations: 'disabled', caret: 'hide' })
  }
  async function quiet() {
    await page.evaluate(() => document.fonts.ready)
  }
  async function overflow() {
    return page.evaluate(() => {
      const vw = document.documentElement.clientWidth
      const roots = [document.documentElement, ...document.querySelectorAll('.shell,.rail,.tabbar,.studio,.studio-root')]
      const boxes = roots.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => (el.className || el.tagName) + ' ' + el.scrollWidth + '>' + el.clientWidth)
      const skip = '.studio-log,.studio-source-list,.studio-side-scroll,.studio-sheet-body,.studio-map-scroll,.studio-stage,.note-scroll,.library,.katex-display'
      const poke = [...document.querySelectorAll('body *')].filter((el) => {
        if (el.closest(skip)) return false
        const r = el.getBoundingClientRect()
        if (r.width < 8 || r.height < 8) return false
        return r.right > vw + 2 || r.left < -2
      }).slice(0, 6).map((el) => String(el.className).slice(0, 80))
      return { boxes, poke }
    })
  }
  async function shot(name) {
    await quiet()
    const leak = await overflow()
    assert.deepEqual(leak, { boxes: [], poke: [] }, name + ' 横向溢出 ' + JSON.stringify(leak))
    await page.screenshot({ path: join(shots, name), type: 'jpeg', quality: 90, animations: 'disabled' })
  }
  async function openTool(kind) {
    await btn(kind).click()
    await btn('生成').click()
    await page.getByRole('button', { name: '打开如何做阅读笔记 · ' + kind }).waitFor({ timeout: 15000 })
  }
  async function view(kind) {
    await page.getByRole('button', { name: '打开如何做阅读笔记 · ' + kind }).click()
    await page.locator('.studio-sheet').waitFor()
  }
  async function closeView() {
    await page.keyboard.press('Escape')
    await page.locator('.studio-sheet').waitFor({ state: 'hidden' })
  }

  watchCold = true
  await page.goto(base + '/?api=mock#/learn', { waitUntil: 'networkidle' })
  await page.locator('.rail').waitFor()
  await page.waitForTimeout(400)
  watchCold = false
  const leaked = cold.filter((url) => /StudioView|studio-|katex|pdf\.worker|three|AskPanel|v3_studio/i.test(url))
  assert.deepEqual(leaked, [], '冷启动加载了不该出现的资源 ' + leaked.join('\n'))

  await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' })
  await ensureStudio()
  await showSources()
  await btn('全选').click()
  await page.locator('.studio-source input:checked').first().waitFor()
  const picked = await page.locator('.studio-source input:checked').count()
  assert.ok(picked >= 2, '应勾选多份来源')
  await studioPane('长文对话')
  await page.getByText(/支持 10 万字长上下文/).waitFor()

  const box = page.getByRole('textbox', { name: '向资料提问' })
  await box.fill('先换行')
  await box.press('Shift+Enter')
  assert.match(await box.inputValue(), /\n/, 'Shift+Enter 应换行')
  await box.fill('softmax 在这份资料里做什么？')
  await box.press('Enter')
  await page.locator('.studio-log').getByText('softmax').first().waitFor({ timeout: 15000 })
  await page.locator('.studio-log .katex').first().waitFor({ timeout: 15000 })
  await page.locator('.studio-actions').first().waitFor()
  await box.fill('温度升高时分布怎么变？')
  await box.press('Enter')
  await page.locator('.studio-log').getByText('顺着上一问').waitFor({ timeout: 15000 })
  await page.getByRole('button', { name: '停止生成' }).waitFor({ state: 'hidden', timeout: 15000 })
  await page.locator('.studio-bubble.is-assistant .katex').nth(1).waitFor({ timeout: 15000 })
  await shot('studio-desktop-light.jpg')
  await btn('切换到深色').click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await shot('studio-desktop-dark.jpg')
  await btn('切换到浅色').click()

  await studioPane('创作台')
  await btn('报告').click()
  await btn('生成').click()
  await page.getByRole('button', { name: '打开如何做阅读笔记 · 报告' }).waitFor({ timeout: 15000 })
  await page.evaluate(() => {
    window.__studioFail = 0
    window.__studioBlock = new Promise((resolve) => { window.__studioRelease = resolve })
  })
  await btn('音频概览').click()
  await btn('生成').click()
  await page.getByText('生成队列 · 进行中 1 / 排队 0').waitFor()
  const tileOff = await page.locator('.studio-tile').evaluateAll((els) => els.map((el) => el.disabled))
  assert.deepEqual(tileOff, Array(9).fill(false))
  await btn('思维导图').click()
  await btn('加入队列').click()
  await btn('测验').click()
  await btn('加入队列').click()
  await page.getByText('生成队列 · 进行中 1 / 排队 2').waitFor()
  const held = await page.evaluate(() => window.__studioFlight)
  assert.equal(held.inflight, 1)
  assert.equal(held.max, 1)
  assert.deepEqual(held.order, ['report', 'audio'])
  await page.waitForFunction(() => !document.querySelector('.toast'))
  await page.locator('.studio-side-scroll').evaluate((el) => { el.scrollTop = 0 })
  const queueLeak = await overflow()
  assert.deepEqual(queueLeak, { boxes: [], poke: [] }, 'queue ' + JSON.stringify(queueLeak))
  await page.screenshot({ path: join(shots, 'studio-queue.jpg'), type: 'jpeg', quality: 95, animations: 'disabled' })
  for (const [width, height] of [[1024, 768], [390, 844]]) {
    await page.setViewportSize({ width, height })
    await studioPane('创作台')
    await page.locator('.studio-side.is-on').waitFor()
    if (width === 390) await deskShot('workbench-studio-mobile.jpg')
    const wide = await page.locator('.studio-queue').evaluate((el) => el.scrollWidth - el.clientWidth)
    assert.ok(wide <= 1, width + ' queue ' + wide)
    const leak = await overflow()
    assert.deepEqual(leak, { boxes: [], poke: [] }, width + ' ' + JSON.stringify(leak))
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await btn('工作台 · 阅读与笔记').click()
  await page.locator('.library').waitFor()
  await ensureStudio()
  await studioPane('创作台')
  await page.getByText('生成队列 · 进行中 1 / 排队 2').waitFor()
  await page.getByRole('button', { name: '移除测验', exact: true }).click()
  await page.getByText('生成队列 · 进行中 1 / 排队 1').waitFor()
  await page.getByRole('button', { name: '取消音频概览', exact: true }).click()
  await page.evaluate(() => {
    window.__studioFail = 1
    const release = window.__studioRelease
    window.__studioBlock = null
    release()
  })
  await page.locator('.studio-queue').getByText('生成服务暂不可用，请稍后重试。').waitFor()
  await page.getByRole('button', { name: '重试思维导图', exact: true }).click()
  await page.getByRole('button', { name: '打开如何做阅读笔记 · 思维导图' }).waitFor({ timeout: 15000 })
  const flown = await page.evaluate(() => window.__studioFlight)
  assert.equal(flown.max, 1)
  assert.deepEqual(flown.order, ['report', 'audio', 'mindmap', 'mindmap'])
  await page.evaluate(() => { window.__studioBlock = null; window.__studioFail = 0 })
  for (const name of ['如何做阅读笔记 · 报告', '如何做阅读笔记 · 思维导图']) {
    await page.getByRole('button', { name: '删除 ' + name }).click()
    await btn('确认删除').click()
    await page.getByRole('button', { name: '打开' + name }).waitFor({ state: 'hidden' })
  }
  await selectAll()

  for (const kind of ['音频概览', '演示文稿', '视频概览', '思维导图', '报告', '闪卡', '测验', '信息图', '漫画']) {
    await openTool(kind)
  }
  assert.equal(await page.locator('.studio-hist-open').count(), 9)

  await view('音频概览')
  await page.getByText('softmax 是在排序吗').waitFor()
  await page.locator('.studio-sheet').getByRole('button', { name: '播放' }).click()
  await page.locator('.mini-audio').waitFor()
  await closeView()
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio')
    return audio && !audio.paused && audio.currentTime > 0.05
  })
  await btn('停止并关闭').click()
  await page.locator('.mini-audio').waitFor({ state: 'hidden' })

  await view('演示文稿')
  await page.locator('.studio-sheet').getByRole('button', { name: '下一页' }).click()
  await page.getByText('第 2 / 6 页').waitFor()
  await page.locator('.studio-sheet summary').click()
  await closeView()

  await view('视频概览')
  await page.locator('.studio-sheet').getByRole('button', { name: '下镜' }).click()
  await page.getByText('第 2 / 6 镜').waitFor()
  await closeView()

  await view('报告')
  await page.locator('.studio-sheet .studio-md').getByText('学习指南', { exact: true }).waitFor()
  await page.locator('.studio-sheet .katex').first().waitFor()
  await closeView()

  await view('闪卡')
  await page.locator('.studio-flip').click()
  await page.locator('.studio-face.is-back').waitFor()
  await page.locator('.studio-sheet').getByRole('button', { name: '全部加入遗忘曲线复习' }).click()
  await page.locator('.studio-sheet').getByRole('button', { name: '已加入复习' }).waitFor()
  await closeView()

  await view('信息图')
  await page.locator('.studio-poster h3').getByText('一页看懂这次阅读', { exact: true }).waitFor()
  const download = page.waitForEvent('download')
  await page.locator('.studio-sheet').getByRole('button', { name: '导出 HTML' }).click()
  assert.match((await download).suggestedFilename(), /\.html$/)
  await closeView()

  await view('漫画')
  await page.locator('.studio-panel').nth(3).waitFor()
  await page.locator('.studio-say').first().waitFor()
  await page.locator('.studio-panel img').first().waitFor()
  await page.locator('.studio-panel-art.is-vector').first().waitFor()
  await closeView()

  await view('测验')
  await page.getByRole('button', { name: '把向量按大小排序' }).click()
  await page.locator('.studio-option.is-wrong').waitFor()
  await page.locator('.studio-option.is-right').waitFor()
  await page.waitForFunction(() => !document.querySelector('.toast'))
  await shot('studio-quiz-cards.jpg')
  await closeView()

  await view('思维导图')
  await page.locator('.studio-node').filter({ hasText: 'softmax' }).click()
  await page.locator('.studio-sheet').getByRole('button', { name: '就这个节点追问' }).click()
  await page.locator('.studio-sheet').waitFor({ state: 'hidden' })
  await page.locator('.studio-log').getByText('请围绕「softmax」').waitFor({ timeout: 15000 })
  await page.getByRole('button', { name: /^打开引用 1 / }).first().click()
  await page.waitForFunction(() => location.hash.includes('#/learn?doc='))
  await ensureStudio()
  await studioPane('创作台')
  await page.getByRole('button', { name: '打开如何做阅读笔记 · 测验' }).waitFor()

  await page.getByRole('button', { name: '删除 如何做阅读笔记 · 漫画' }).click()
  await btn('确认删除').click()
  await page.getByRole('button', { name: '打开如何做阅读笔记 · 漫画' }).waitFor({ state: 'hidden' })

  await page.waitForFunction(() => !document.querySelector('.toast'))
  await page.setViewportSize({ width: 1024, height: 768 })
  await studioPane('创作台')
  await page.locator('.studio-side.is-on').waitFor()
  await shot('studio-tablet.jpg')
  await showSources()
  await page.locator('.studio-sources.is-on').waitFor()
  await studioPane('长文对话')

  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.tabbar').waitFor()
  const tabs = await page.locator('.tabbar .tab').count()
  assert.equal(tabs, 6, '手机底栏应是 5 个空间加更多')
  await shot('studio-phone.jpg')
  await page.locator('.tabbar').getByRole('button', { name: '工作台', exact: true }).click()
  await page.setViewportSize({ width: 1440, height: 900 })

  const folder = page.locator('.library').getByRole('treeitem').filter({ has: page.getByRole('button', { name: '读书笔记', exact: true }) }).first()
  await folder.waitFor()
  for (let i = 0; i < 3 && await folder.getAttribute('aria-expanded') !== 'true'; i++) {
    await folder.getByRole('button', { name: '读书笔记', exact: true }).click()
    await page.waitForTimeout(250)
  }
  await page.locator('.library').getByRole('button', { name: '如何做阅读笔记', exact: true }).click()
  await page.locator('.cm-content').waitFor()
  {
    const toggle = page.getByRole('button', { name: 'Studio 创作台', exact: true })
    if (await toggle.getAttribute('aria-pressed') === 'true') await toggle.click()
    await page.locator('.context-panel').waitFor()
    await deskShot('workbench-studio-collapsed.jpg')
  }
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
  await page.getByText('当前笔记 · 长上下文多轮对话（最高 6 万字）').waitFor()
  await page.getByRole('button', { name: '总结要点', exact: true }).waitFor()
  await btn('打开 Studio 创作台 →').click()
  await page.waitForFunction(() => location.hash.startsWith('#/studio?doc='))
  await page.locator('.studio-source input:checked').waitFor()
  const marks = await page.locator('.studio-source input:checked').count()
  assert.equal(marks, 1, '从笔记跳入应只预选这一篇')
  const titled = await page.locator('.studio-source input:checked').getAttribute('aria-label')
  assert.equal(titled, '如何做阅读笔记')
  await page.getByRole('button', { name: '收起', exact: true }).click()
  await studioPane('创作台')
  await deskShot('workbench-studio-open-grid.jpg')
  await showSources()
  await studioPane('长文对话')
  await deskShot('workbench-studio-open-chat.jpg')
  await studioPane('创作台')

  await page.getByRole('button', { name: '播放 如何做阅读笔记 · 音频概览', exact: true }).click()
  await page.locator('.mini-audio').waitFor()
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio')
    return audio && !audio.paused && audio.currentTime > 0.15
  })
  const started = await page.evaluate(() => document.querySelector('audio').currentTime)
  await btn('工作台 · 阅读与笔记').click()
  const noteFolder = page.locator('.library').getByRole('treeitem').filter({ has: page.getByRole('button', { name: '读书笔记', exact: true }) }).first()
  await noteFolder.waitFor()
  if (await noteFolder.getAttribute('aria-expanded') !== 'true') await noteFolder.getByRole('button', { name: '读书笔记', exact: true }).click()
  await page.locator('.library').getByRole('button', { name: '如何做阅读笔记', exact: true }).click()
  await page.locator('.cm-content').waitFor()
  await page.waitForFunction((t) => document.querySelector('audio').currentTime > t + 0.05, started)
  await shot('studio-bg-audio.jpg')
  await btn('打开文稿').click()
  await page.locator('.studio-sheet[data-kind="audio"]').waitFor()
  const sync = await page.evaluate(() => {
    const playing = [...document.querySelectorAll('audio')].filter((audio) => !audio.paused)
    const range = document.querySelector('.studio-sheet .studio-range')
    return { n: playing.length, time: playing[0] ? playing[0].currentTime : 0, range: range ? Number(range.value) : -1 }
  })
  assert.equal(sync.n, 1)
  assert.ok(Math.abs(sync.time - sync.range) < 1.5, JSON.stringify(sync))
  await page.keyboard.press('Escape')
  await page.locator('.studio-sheet').waitFor({ state: 'hidden' })
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio')
    return audio && !audio.paused
  })
  await page.evaluate(() => {
    const orig = URL.revokeObjectURL.bind(URL)
    window.__revoked = []
    URL.revokeObjectURL = (url) => { window.__revoked.push(String(url)); return orig(url) }
  })
  await btn('停止并关闭').click()
  await page.locator('.mini-audio').waitFor({ state: 'hidden' })
  assert.ok(await page.evaluate(() => window.__revoked.length >= 1))

  await studioPane('创作台')
  await selectAll()
  await page.evaluate(() => {
    window.__studioFail = 0
    window.__studioBlock = new Promise((resolve) => { window.__studioRelease = resolve })
  })
  await btn('音频概览').click()
  await btn('生成').click()
  await page.getByText('生成队列 · 进行中 1 / 排队 0').waitFor()
  await page.waitForFunction(() => window.__studioFlight && window.__studioFlight.inflight === 1)
  await btn('工作台 · 阅读与笔记').click()
  await page.locator('.library').waitFor()
  await page.evaluate(() => { window.__luminaUserId = 'other-user' })
  await page.evaluate(() => window.__refreshMe())
  await page.waitForFunction(() => window.__studioFlight && window.__studioFlight.inflight === 0)
  await ensureStudio()
  await page.locator('.studio-queue').waitFor({ state: 'hidden' })
  await page.evaluate(() => {
    window.__studioRelease?.()
    window.__studioBlock = null
  })

  await showSources()
  await studioPane('创作台')
  await btn('全选').click()
  await page.locator('.studio-source input:checked').first().waitFor()
  await btn('音频概览').click()
  await btn('生成').click()
  await page.getByRole('button', { name: '播放 如何做阅读笔记 · 音频概览', exact: true }).nth(1).waitFor({ timeout: 15000 })
  await page.waitForFunction(() => !document.querySelector('.toast'))
  await page.getByRole('button', { name: '播放 如何做阅读笔记 · 音频概览', exact: true }).nth(1).click()
  await page.locator('.mini-audio').waitFor()
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio')
    return audio && !audio.paused && audio.currentTime > 0.05
  })
  await page.evaluate(() => {
    window.__artifactWaiting = 0
    window.__artifactBlock = new Promise((resolve) => { window.__artifactRelease = resolve })
  })
  await page.getByRole('button', { name: '播放 如何做阅读笔记 · 音频概览', exact: true }).click()
  await page.waitForFunction(() => (window.__artifactWaiting || 0) >= 1)
  await btn('停止并关闭').click()
  await page.evaluate(() => {
    window.__artifactRelease?.()
    window.__artifactBlock = null
  })
  await page.locator('.mini-audio').waitFor({ state: 'hidden' })
  await page.waitForTimeout(700)
  assert.equal(await page.locator('.mini-audio').count(), 0)
  assert.equal(await page.locator('audio').count(), 0)

  await page.waitForFunction(() => !document.querySelector('.toast'))
  await ensureStudio()
  await showSources()
  await studioPane('长文对话')
  if ((await page.locator('.studio-source input:checked').count()) === 0) await page.locator('.studio-source input').first().check()
  const ask = page.getByRole('textbox', { name: '向资料提问' })
  await ask.fill('换号前留下的对话')
  await ask.press('Enter')
  await page.locator('.studio-bubble.is-user').getByText('换号前留下的对话').waitFor()
  await studioPane('创作台')
  const opener = page.locator('.studio-hist-open').first()
  await opener.waitFor()
  await opener.click()
  await page.locator('.studio-sheet').waitFor()
  await page.evaluate(() => {
    window.__artifactWaiting = 0
    window.__artifactBlock = new Promise((resolve) => { window.__artifactRelease = resolve })
    window.__switchCleared = null
    const empty = () => !document.querySelector('.studio-sheet')
      && document.querySelectorAll('.studio-source').length === 0
      && document.querySelectorAll('.studio-bubble').length === 0
      && document.querySelectorAll('.studio-hist-open').length === 0
    const obs = new MutationObserver(() => {
      if (!empty()) return
      window.__switchCleared = {
        sheet: document.querySelectorAll('.studio-sheet').length,
        sources: document.querySelectorAll('.studio-source').length,
        bubbles: document.querySelectorAll('.studio-bubble').length,
        arts: document.querySelectorAll('.studio-hist-open').length,
      }
    })
    obs.observe(document.body, { subtree: true, childList: true })
    window.__switchObs = obs
    document.querySelector('.studio-hist-open').click()
  })
  await page.waitForFunction(() => (window.__artifactWaiting || 0) >= 1)
  await page.evaluate(() => { window.__luminaUserId = 'round1-user' })
  await page.evaluate(() => window.__refreshMe())
  await page.waitForFunction(() => window.__switchCleared)
  assert.deepEqual(await page.evaluate(() => window.__switchCleared), { sheet: 0, sources: 0, bubbles: 0, arts: 0 })
  assert.equal(await page.locator('.studio-sheet').count(), 0)
  assert.equal(await page.getByText('换号前留下的对话').count(), 0)
  await page.evaluate(() => {
    window.__artifactRelease?.()
    window.__artifactBlock = null
  })
  await page.locator('.studio-source').first().waitFor()
  await page.waitForTimeout(700)
  assert.equal(await page.locator('.studio-sheet').count(), 0)
  assert.equal(await page.getByText('换号前留下的对话').count(), 0)
  assert.equal(await page.locator('.toast').count(), 0)
  await page.evaluate(() => window.__switchObs?.disconnect())

  assert.deepEqual(errors, [], errors.join('\n'))
  await context.close()
  await browser.close()
  console.log('studio mock e2e ok')
} finally {
  if (preview.pid && preview.exitCode == null) preview.kill('SIGTERM')
}
