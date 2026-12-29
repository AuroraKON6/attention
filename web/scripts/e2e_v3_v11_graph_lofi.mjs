// Wave-1 Lane-B production Chrome E2E: single-note mind map + AI graph insight + Lofi pomodoro mixer.
// Real Uvicorn, real JWT, real SQLite + independent r3-cache.sqlite3; only external model replies are stubbed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { root } from './e2e_host.mjs'

const runDir = process.env.V11_OUT_DIR || join(root, '.orch/runs/run-attention-v11-lane-b')
const shots = join(runDir, 'screenshots')
const DEEP_MD = [
  '# 深度学习笔记',
  '',
  '这份笔记梳理梯度下降与反向传播的核心直觉。',
  '',
  '## 梯度下降',
  '',
  '梯度下降沿负梯度方向迭代更新参数，步长由学习率决定。',
  '',
  '### 学习率',
  '',
  '学习率过大会震荡，过小会让收敛变得缓慢。',
  '',
  '## 反向传播',
  '',
  '反向传播利用链式法则从输出层逐层回传误差。',
].join('\n')

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

function issue(secret, sub) {
  const signed = [encode({ alg: 'HS256', typ: 'JWT' }),
    encode({ sub, exp: Math.floor(Date.now() / 1000) + 900 })].join('.')
  return signed + '.' + createHmac('sha256', secret).update(signed).digest('base64url')
}

async function api(base, token, path, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(base + path, {
    method,
    headers: { Authorization: 'Bearer ' + token,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`${method} ${path} -> ${response.status} ${detail}`)
  }
  return response.status === 204 ? null : response.json()
}

function modelReply(body) {
  const system = body?.messages?.[0]?.content ?? ''
  const user = body?.messages?.at(-1)?.content ?? ''
  if (user.includes('举个生活中的例子')) {
    return '## 生活化例子\n\n就像调收音机旋钮：太大会啸叫，太小听不清。\n\n- **要点**：先快后慢。'
  }
  if (system.includes('对比导师')) {
    return '## 一句话结论\n\n两者一个负责方向，一个负责归因。\n\n### 关键差异\n\n- **梯度下降**：更新参数。\n- **反向传播**：计算梯度。\n\n> 适用边界：需要可微损失函数。'
  }
  return '## 直觉类比\n\n梯度下降像蒙眼下山，每一步都朝最陡的下坡方向试探。\n\n### 关联与边界\n\n- **与学习率**：步长过大震荡，过小缓慢。\n- **适用边界**：非凸地形可能停在局部谷底。'
}

async function main() {
  await mkdir(shots, { recursive: true })
  const dir = await mkdtemp(join(tmpdir(), 'lumina-v11-lane-b-'))
  const secret = randomBytes(36).toString('hex')
  const token = issue(secret, 'unified')
  const calls = []
  const model = createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    let body = null
    try { body = raw ? JSON.parse(raw) : null } catch { body = null }
    if (req.url?.endsWith('/chat/completions') && body) {
      calls.push({ body, kind: /对比导师/.test(body.messages?.[0]?.content ?? '') ? 'compare' : 'explain',
        user: body.messages?.at(-1)?.content ?? '' })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: modelReply(body) } }] }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const modelBase = `http://127.0.0.1:${model.address().port}/v1`
  const cleanEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(LUMINA_|OPENAI_|LIVEKIT_|BAILIAN_|DASHSCOPE_|PG)|proxy/i.test(key)))
  const env = {
    ...cleanEnv,
    LUMINA_DATABASE_URL: join(dir, 'empty.sqlite'),
    LUMINA_GRAPH_CACHE_DB: join(dir, 'r3-cache.sqlite3'),
    LUMINA_LIBRARY_DIR: join(dir, 'library'),
    LUMINA_STATIC_DIR: join(root, 'web/dist'),
    LUMINA_JWT_SECRET: secret,
    OPENAI_BASE_URL: modelBase,
    OPENAI_MODEL: 'controlled',
    OPENAI_API_KEY: randomBytes(24).toString('hex'),
    DASHSCOPE_BASE_URL: modelBase.replace('/v1', '/compatible-mode/v1'),
    DASHSCOPE_API_KEY: randomBytes(24).toString('hex'),
    BAILIAN_CHAT_MODEL: 'qwen-plus',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    PYTHONPATH: runDir,
  }
  const python = join(root, '.venv/bin/python')
  const child = spawn(python, ['-m', 'uvicorn', 'lumina.app:app', '--host', '127.0.0.1', '--port', '0',
    '--no-use-colors', '--no-access-log'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] })
  let log = ''
  let browser
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Uvicorn timeout\n' + log)), 30000)
      child.stderr.on('data', chunk => {
        log = (log + chunk).slice(-8000)
        const url = log.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
        if (url) { clearTimeout(timer); resolve(url) }
      })
      child.once('exit', () => { clearTimeout(timer); reject(Error(log)) })
      child.once('error', reject)
    })
    console.log('Lane-B E2E server', base)
    const deep = await api(base, token, '/v3/documents', { kind: 'note', title: '深度学习笔记', markdown: DEEP_MD })
    const photo = await api(base, token, '/v3/documents', { kind: 'note', title: '光合作用笔记',
      markdown: '# 光合作用\n\n## 光反应\n\n叶绿体在光照下产生 ATP 与 NADPH。' })

    browser = await chromium.launch({ channel: 'chrome', headless: true,
      args: ['--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] })
    console.log('Chrome', browser.version())
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1,
      locale: 'zh-CN', colorScheme: 'dark' })
    await context.addInitScript(({ token, theme }) => {
      localStorage.setItem('lumina_bearer_token', token)
      localStorage.setItem('lumina.theme', theme)
      const stats = { contexts: 0, gains: 0, sources: 0, disconnects: 0 }
      window.__audioStats = stats
      const OriginalContext = window.AudioContext
      if (OriginalContext) {
        const createGain = OriginalContext.prototype.createGain
        const createOscillator = OriginalContext.prototype.createOscillator
        const createBufferSource = OriginalContext.prototype.createBufferSource
        OriginalContext.prototype.createGain = function (...args) { stats.gains++; return createGain.apply(this, args) }
        OriginalContext.prototype.createOscillator = function (...args) { stats.sources++; return createOscillator.apply(this, args) }
        OriginalContext.prototype.createBufferSource = function (...args) { stats.sources++; return createBufferSource.apply(this, args) }
        window.AudioContext = class InstrumentedAudioContext extends OriginalContext {
          constructor(...args) { super(...args); stats.contexts++ }
        }
      }
      const originalDisconnect = AudioNode.prototype.disconnect
      AudioNode.prototype.disconnect = function (...args) { stats.disconnects++; return originalDisconnect.apply(this, args) }
      const originalSet = Storage.prototype.setItem
      window.__prefWrites = []
      Storage.prototype.setItem = function (key, value) {
        if (typeof key === 'string' && key.startsWith('attention.pomodoro.v1:')) {
          window.__prefWrites.push({ key, value: String(value), at: performance.now() })
        }
        return originalSet.call(this, key, value)
      }
    }, { token, theme: 'dark' })
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    const pageErrors = []
    const consoleErrors = []
    const networkErrors = []
    const requests = []
    page.on('pageerror', error => pageErrors.push(error.message))
    page.on('console', msg => {
      if (msg.type() !== 'error') return
      const text = msg.text()
      if (/^Failed to load resource:/.test(text)) networkErrors.push(text)
      else consoleErrors.push(text)
    })
    page.on('request', request => requests.push(new URL(request.url()).pathname))
    page.on('websocket', () => pageErrors.push('unexpected websocket'))

    // ---------- 1. Single-note mind map switch + auto AI explain/compare + cache + save ----------
    await page.goto(base + '/#/graph', { waitUntil: 'networkidle' })
    await page.locator('.graph-toolbar').waitFor()
    await page.getByRole('button', { name: '单笔记思维导图', exact: true }).click()
    await page.locator('.note-mindmap').waitFor()
    const picker = page.getByLabel('选择笔记')
    const options = await picker.locator('option').allTextContents()
    assert.ok(options.includes('深度学习笔记') && options.includes('光合作用笔记'), 'note picker lists notes: ' + options)
    await picker.selectOption(deep.id)
    await page.locator('.nmm-node').filter({ hasText: '梯度下降' }).first().waitFor()
    const titles = await page.locator('.nmm-node-title').allTextContents()
    assert.ok(titles.includes('梯度下降') && titles.includes('反向传播'))
    assert.ok(!titles.includes('学习率'), 'deeper mind-map levels must start collapsed')
    assert.ok(!titles.some(title => title.includes('光反应')), 'mind map must only show selected note')
    assert.equal(await page.locator('.nmm-node-wrap').count(), 4, 'default view shows root + direct children only')
    assert.equal(await page.locator('.nmm-toggle[aria-expanded="true"]').count(), 1, 'only root starts expanded')
    await picker.selectOption(photo.id)
    await page.locator('.nmm-node-title').filter({ hasText: '光合作用' }).first().waitFor()
    assert.equal(await page.locator('.nmm-node-wrap').count(), 2, 'second note also starts collapsed')
    assert.equal(await page.locator('.nmm-node-title').filter({ hasText: /^光反应$/ }).count(), 0)
    await page.locator('.nmm-node-wrap').filter({ has: page.locator('.nmm-node-title', { hasText: /^光合作用$/ }) })
      .locator('.cmm-toggle').click()
    await page.locator('.nmm-node').filter({ hasText: '光反应' }).first().waitFor()
    assert.equal(await page.locator('.nmm-node').filter({ hasText: '梯度下降' }).count(), 0, 'other note nodes stay absent')
    await picker.selectOption(deep.id)
    await page.locator('.nmm-node').filter({ hasText: '梯度下降' }).first().waitFor()
    const collapsedNodes = await page.locator('.nmm-node').count()
    assert.equal(collapsedNodes, 4, 'reselecting a note resets to collapsed view')
    const gradWrap = page.locator('.nmm-node-wrap').filter({ has: page.locator('.nmm-node-title', { hasText: /^梯度下降$/ }) }).first()
    await gradWrap.locator('.cmm-toggle').click()
    await page.locator('.nmm-node-title').filter({ hasText: /^学习率$/ }).first().waitFor()
    const totalNodes = await page.locator('.nmm-node').count()
    assert.ok(totalNodes >= 5, 'expected expanded note nodes, got ' + totalNodes)

    const waitInsight = () => page.waitForResponse(response =>
      response.url().endsWith('/v3/graph/insight') && response.request().method() === 'POST')
    const grad = page.locator('.nmm-node').filter({ has: page.locator('.nmm-node-title', { hasText: /^梯度下降$/ }) }).first()
    let response = waitInsight()
    await grad.click()
    let insight = await response
    assert.equal(insight.status(), 200)
    let body = await insight.json()
    assert.equal(body.cached, false); assert.equal(body.kind, 'explain')
    assert.ok(body.citations.length > 0 && body.citations.every(c => c.doc_id === deep.id))
    await page.locator('.gi-markdown').waitFor()
    assert.match(await page.locator('.gi-markdown').innerText(), /直觉类比/)
    assert.equal(await page.locator('.gi-cached').count(), 0)
    assert.equal(calls.length, 1)
    assert.equal((await page.locator('.gi-target h2').innerText()).trim(), '梯度下降')

    // Local view + open-full quick entries exist and local narrows the tree.
    const localButton = page.getByRole('button', { name: '局部视图' })
    assert.equal(await localButton.isDisabled(), false)
    await localButton.click()
    await page.waitForFunction(count => document.querySelectorAll('.nmm-node').length < count, totalNodes)
    assert.equal(await localButton.getAttribute('aria-pressed'), 'true')
    assert.ok(await page.locator('.nmm-node').filter({ has: page.locator('.nmm-node-title', { hasText: /^梯度下降$/ }) }).count() >= 1)
    await localButton.click()
    await page.waitForFunction(count => document.querySelectorAll('.nmm-node').length === count, collapsedNodes)
    assert.equal(await page.locator('.nmm-node-title').filter({ hasText: /^学习率$/ }).count(), 0, 'local view resets to collapsed')
    assert.ok(await page.getByRole('button', { name: '打开全文', exact: true }).isVisible())

    // Closing and re-selecting the same node hits the cache with zero quota.
    await page.getByRole('button', { name: '关闭关联深讲' }).click()
    await page.locator('.gi-target').waitFor({ state: 'detached' })
    response = waitInsight()
    await grad.click()
    insight = await response
    body = await insight.json()
    assert.equal(body.cached, true)
    await page.locator('.gi-cached').filter({ hasText: '已缓存 · 零耗额' }).waitFor()
    assert.equal(calls.length, 1, 'cached hit must not call the model')

    // Clicking a tree edge triggers compare with two grounded targets.
    const edge = page.locator('.nmm-edge-hit').first()
    response = waitInsight()
    await edge.click()
    insight = await response
    body = await insight.json()
    assert.equal(insight.status(), 200); assert.equal(body.kind, 'compare')
    if (!body.cached) assert.equal(body.cached, false)
    assert.ok(body.citations.length >= 2, 'compare cites both connected nodes')
    await page.locator('.gi-title').filter({ hasText: '关联异同对比' }).waitFor()
    await page.locator('.gi-markdown').filter({ hasText: '一句话结论' }).waitFor()
    assert.equal(calls.at(-1).kind, 'compare')
    assert.equal(calls.length, 2)

    // Lightweight follow-up question.
    await page.getByLabel('追问 AI 深讲').fill('能举个生活中的例子吗')
    response = waitInsight()
    await page.getByRole('button', { name: '追问', exact: true }).click()
    insight = await response
    body = await insight.json()
    assert.equal(body.cached, false)
    await page.locator('.gi-markdown').filter({ hasText: '生活化例子' }).waitFor()
    assert.ok(calls.at(-1).user.includes('能举个生活中的例子吗'))
    assert.equal(calls.length, 3)

    // Save back into the note with PATCH base_rev + markdown.
    await page.getByRole('button', { name: '关闭关联深讲' }).click()
    response = waitInsight()
    await grad.click()
    await response
    await page.locator('.gi-markdown').waitFor()
    assert.equal(calls.length, 3, 're-selected node should still be cached')
    let saveResponse = page.waitForResponse(r =>
      r.url().endsWith('/v3/documents/' + deep.id) && r.request().method() === 'PATCH')
    await page.getByRole('button', { name: '一键存回笔记' }).click()
    let savedResponse = await saveResponse
    assert.equal(savedResponse.status(), 200)
    const savedDoc = await savedResponse.json()
    assert.equal(savedDoc.rev, 2)
    assert.ok(savedDoc.markdown.includes('## 图谱深讲 · 梯度下降'))
    assert.ok(savedDoc.markdown.includes('直觉类比'))
    assert.ok(savedDoc.markdown.includes('> 出处：'))
    await page.locator('.nmm-info small').filter({ hasText: /版本 2/ }).waitFor()

    // Stale base_rev -> 409 keeps the draft and never overwrites the external edit.
    const current = await api(base, token, `/v3/documents/${deep.id}`)
    const external = await api(base, token, `/v3/documents/${deep.id}`,
      { base_rev: current.rev, markdown: current.markdown + '\n\n外部设备新增的一段说明。' }, 'PATCH')
    assert.equal(external.rev, 3)
    saveResponse = page.waitForResponse(r =>
      r.url().endsWith('/v3/documents/' + deep.id) && r.request().method() === 'PATCH')
    await page.getByRole('button', { name: '一键存回笔记' }).click()
    savedResponse = await saveResponse
    assert.equal(savedResponse.status(), 409)
    const conflict = page.locator('.gi-conflict')
    await conflict.waitFor()
    assert.match(await conflict.innerText(), /草稿已保留/)
    const draftText = await conflict.locator('textarea').inputValue()
    assert.ok(draftText.includes('图谱深讲') && draftText.includes('直觉类比'))
    const afterConflict = await api(base, token, `/v3/documents/${deep.id}`)
    assert.ok(afterConflict.markdown.includes('外部设备新增的一段说明。'))
    assert.equal(afterConflict.markdown.split('## 图谱深讲 · 梯度下降').length - 1, 1)

    // Retry on top of the latest server revision.
    saveResponse = page.waitForResponse(r =>
      r.url().endsWith('/v3/documents/' + deep.id) && r.request().method() === 'PATCH')
    await page.getByRole('button', { name: '按最新版本重试' }).click()
    savedResponse = await saveResponse
    assert.equal(savedResponse.status(), 200)
    const retried = await savedResponse.json()
    assert.equal(retried.rev, 4)
    assert.ok(retried.markdown.includes('外部设备新增的一段说明。'))
    assert.equal(retried.markdown.split('## 图谱深讲 · 梯度下降').length - 1, 2)
    await conflict.waitFor({ state: 'detached' })

    // Expand the branch again before selecting its level-2 node.
    const gradToggleAgain = page.locator('.nmm-node-wrap').filter({ has: page.locator('.nmm-node-title', { hasText: /^梯度下降$/ }) }).first().locator('.cmm-toggle')
    if ((await gradToggleAgain.getAttribute('aria-expanded')) === 'false') await gradToggleAgain.click()
    await page.locator('.nmm-node-title').filter({ hasText: /^学习率$/ }).first().waitFor()
    // Capture dark acceptance screenshot with cached badge visible.
    const rate = page.locator('.nmm-node').filter({ has: page.locator('.nmm-node-title', { hasText: /^学习率$/ }) }).first()
    response = waitInsight()
    await rate.click()
    insight = await response
    assert.equal((await insight.json()).cached, false)
    await page.locator('.gi-markdown').waitFor()
    await page.getByRole('button', { name: '关闭关联深讲' }).click()
    response = waitInsight()
    await rate.click()
    insight = await response
    assert.equal((await insight.json()).cached, true)
    await page.locator('.gi-cached').filter({ hasText: '已缓存 · 零耗额' }).waitFor()
    await page.locator('.toast').first().waitFor({ state: 'detached', timeout: 8000 }).catch(() => {})
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(250)
    await page.screenshot({ path: join(shots, 'graph-mindmap-insight-dark.png') })
    console.log('Saved graph-mindmap-insight-dark.png')

    // Citation jumps to the real note offset in the workbench.
    await page.locator('.gi-citation').first().click()
    await page.waitForFunction(() => location.hash.startsWith('#/learn'))
    assert.ok(page.url().includes('doc=' + deep.id), 'citation deep-links to original note: ' + page.url())
    assert.ok(page.url().includes('offset='), 'citation carries block offset: ' + page.url())
    await page.locator('.note-pane').waitFor()

    // Quick "open full" entry in mind map mode.
    await page.goto(base + '/#/graph?view=mindmap&doc=' + deep.id, { waitUntil: 'networkidle' })
    await page.locator('.note-mindmap').waitFor()
    await page.getByRole('button', { name: '打开全文', exact: true }).click()
    await page.waitForFunction(() => location.hash.startsWith('#/learn'))
    assert.ok(page.url().includes('doc=' + deep.id))

    // ---------- 2. Lofi focus: ring drag/keyboard, presets CRUD, offline mixer, visibility hide ----------
    await page.goto(base + '/#/today', { waitUntil: 'networkidle' })
    await page.locator('.study-focus .pomo-dial').waitFor()
    const slider = () => page.getByRole('slider', { name: '拖动调整专注时长' })
    const handle = slider()
    await handle.waitFor()
    assert.equal(await handle.getAttribute('aria-valuemin'), '1')
    assert.equal(await handle.getAttribute('aria-valuemax'), '99')
    assert.equal(Number(await handle.getAttribute('aria-valuenow')), 25)
    assert.equal(await page.locator('.pomo-digits').innerText(), '25:00')

    const dialBox = await page.locator('.pomo-dial').boundingBox()
    const handleBox = await handle.boundingBox()
    assert.ok(dialBox && handleBox)
    const cx = dialBox.x + dialBox.width / 2
    const cy = dialBox.y + dialBox.height / 2
    const radius = dialBox.width * 0.453125
    const targetAngle = (40 * 3.6) * Math.PI / 180
    const tx = cx + Math.sin(targetAngle) * radius
    const ty = cy - Math.cos(targetAngle) * radius
    const writesBefore = await page.evaluate(() => window.__prefWrites.length)
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(tx, ty, { steps: 12 })
    const duringDrag = Number(await handle.getAttribute('aria-valuenow'))
    assert.ok(duringDrag >= 38 && duringDrag <= 42, 'drag snapped near 40m, got ' + duringDrag)
    const writesDuring = await page.evaluate(() => window.__prefWrites.length)
    assert.equal(writesDuring, writesBefore, 'dragging must not write uiPrefs before pointerup')
    await page.mouse.up()
    await page.waitForTimeout(120)
    const dragged = Number(await slider().getAttribute('aria-valuenow'))
    assert.ok(dragged >= 38 && dragged <= 42)
    assert.equal(await page.locator('.pomo-digits').innerText(), `${String(dragged).padStart(2, '0')}:00`)
    const writesAfter = await page.evaluate(() => window.__prefWrites.length)
    assert.ok(writesAfter > writesDuring, 'pointerup must persist uiPrefs')
    assert.notEqual(await page.locator('.pomo-dial').getAttribute('data-running'), 'true')

    // Keyboard arrows adjust 1 minute with slider semantics.
    await slider().focus()
    await page.keyboard.press('ArrowUp')
    await page.waitForTimeout(60)
    assert.equal(Number(await slider().getAttribute('aria-valuenow')), dragged + 1)
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(60)
    assert.equal(Number(await slider().getAttribute('aria-valuenow')), dragged)

    // Preset CRUD + persistence.
    await page.getByRole('button', { name: '管理预设' }).click()
    const manager = page.locator('.preset-manager')
    await manager.waitFor()
    assert.equal(await manager.locator('.preset-row').count(), 3)
    const renameInput = page.getByLabel('重命名预设 经典番茄')
    await renameInput.fill('晨间番茄')
    await renameInput.press('Enter')
    await page.getByLabel('重命名预设 晨间番茄').waitFor()
    await page.getByLabel('新预设名称').fill('夜间写作')
    await page.getByLabel('新预设专注分钟').fill('35')
    await page.getByLabel('新预设休息分钟').fill('7')
    await page.getByRole('button', { name: '添加预设', exact: true }).click()
    await page.getByLabel('重命名预设 夜间写作').waitFor()
    assert.ok((await manager.innerText()).includes('35 / 7'))
    await page.getByRole('button', { name: '删除预设 冲刺学习' }).click()
    await page.getByRole('button', { name: '删除预设 冲刺学习' }).waitFor({ state: 'detached' })
    await page.locator('.dialog-head').getByRole('button', { name: '关闭' }).click()
    await manager.waitFor({ state: 'detached' })
    await page.locator('.focus-presets button[title="夜间写作"]').click()
    await page.locator('.pomo-digits').filter({ hasText: '35:00' }).waitFor()
    const prefs = await page.evaluate(() => {
      const key = Object.keys(localStorage).find(name => name.startsWith('attention.pomodoro.v1:'))
      return key ? JSON.parse(localStorage.getItem(key)) : null
    })
    assert.ok(prefs && prefs.version === 1)
    assert.deepEqual(prefs.presets.map(p => p.name), ['晨间番茄', '深度啃书', '夜间写作'])
    const selected = prefs.presets.find(p => p.id === prefs.selectedId)
    assert.ok(selected && selected.minutes === 35 && selected.rest === 7)
    assert.ok(prefs.presets.every(p => p.minutes >= 1 && p.minutes <= 99 && p.rest >= 1 && p.rest <= 60))

    await page.reload({ waitUntil: 'networkidle' })
    await page.locator('.study-focus .pomo-dial').waitFor()
    await page.locator('.pomo-digits').filter({ hasText: '35:00' }).waitFor()
    await page.getByRole('button', { name: '管理预设' }).click()
    await page.getByLabel('重命名预设 夜间写作').waitFor()
    await page.getByLabel('重命名预设 晨间番茄').waitFor()
    assert.equal(await page.getByLabel('重命名预设 冲刺学习').count(), 0)
    await page.locator('.dialog-head').getByRole('button', { name: '关闭' }).click()

    // Five-track offline mixer: no audio files, shared WebAudio nodes, persistence.
    await page.getByRole('button', { name: '白噪音混音' }).click()
    const mixer = page.locator('.pomo-mixer')
    await mixer.waitFor()
    const trackLabels = ['雨声', '咖啡馆', '壁炉', '翻书', '森林']
    assert.equal(await mixer.locator('.pomo-track-toggle').count(), 5)
    for (const label of trackLabels) {
      const toggle = page.getByRole('switch', { name: `${label} 开关` })
      assert.equal(await toggle.getAttribute('aria-checked'), 'false')
      await toggle.click()
      await page.waitForTimeout(40)
    }
    await page.waitForFunction(() => {
      const el = document.querySelector('.pomo-mixer')
      return el?.getAttribute('data-noise-active') === 'true' &&
        (el.getAttribute('data-noise-tracks') ?? '').split(',').length === 5
    })
    const audio = await page.evaluate(() => window.__audioStats)
    assert.ok(audio.contexts >= 1 && audio.gains > 0 && audio.sources > 0, 'WebAudio graph must be synthesised: ' + JSON.stringify(audio))
    const setRange = async (label, value) => {
      await page.getByLabel(label).evaluate((el, next) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(el, String(next))
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
      }, value)
    }
    await setRange('总音量', 0.6)
    await setRange('雨声 音量', 0.7)
    await page.waitForTimeout(120)
    const livePrefs = await page.evaluate(() => {
      const key = Object.keys(localStorage).find(name => name.startsWith('attention.pomodoro.v1:'))
      return key ? JSON.parse(localStorage.getItem(key)) : null
    })
    assert.ok(Math.abs(livePrefs.mixer.master - 0.6) < 0.011)
    assert.ok(Math.abs(livePrefs.mixer.rain - 0.7) < 0.011)
    assert.ok(livePrefs.mixer.cafe > 0 && livePrefs.mixer.fire > 0 && livePrefs.mixer.pages > 0 && livePrefs.mixer.forest > 0)
    const audioRequests = requests.filter(path => /\.(mp3|wav|ogg|m4a|flac|aac)(\?|$)|audio\/|worklet/i.test(path))
    assert.deepEqual(audioRequests, [], 'mixer must make zero audio network requests')

    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(300)
    const stacking = await page.evaluate(() => {
      const scrim = document.querySelector('.pomo-mixer-scrim')
      const dialog = document.querySelector('.pomo-mixer-dialog')
      if (!scrim || !dialog) return { ok: false }
      const box = dialog.getBoundingClientRect()
      const inside = hit => Boolean(hit && hit.closest('.pomo-mixer-dialog') === dialog)
      const describe = hit => hit ? String(hit.className || hit.tagName) : 'null'
      const quadrantHits = [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].map(([fx, fy]) => {
        const x = box.left + box.width * fx
        const y = box.top + box.height * fy
        const hit = document.elementFromPoint(x, y)
        return { x: Math.round(x), y: Math.round(y), inside: inside(hit), hit: describe(hit) }
      })
      const probes = []
      const aside = document.querySelector('.study-aside')?.getBoundingClientRect()
      if (aside) {
        const left = Math.max(aside.left, box.left)
        const right = Math.min(aside.right, box.right)
        const top = Math.max(aside.top, box.top)
        const bottom = Math.min(aside.bottom, box.bottom)
        if (right > left && bottom > top) {
          const x = (left + right) / 2
          const y = (top + bottom) / 2
          const hit = document.elementFromPoint(x, y)
          probes.push({ label: 'study-aside-overlap', x: Math.round(x), y: Math.round(y), inside: inside(hit), hit: describe(hit) })
        }
      }
      for (const el of document.querySelectorAll('.study-aside .seg-item, .study-aside .study-panel')) {
        const r = el.getBoundingClientRect()
        const x = (Math.max(r.left, box.left) + Math.min(r.right, box.right)) / 2
        const y = (Math.max(r.top, box.top) + Math.min(r.bottom, box.bottom)) / 2
        if (!(x > box.left && x < box.right && y > box.top && y < box.bottom)) continue
        const hit = document.elementFromPoint(x, y)
        probes.push({ label: String(el.className || el.tagName), x: Math.round(x), y: Math.round(y), inside: inside(hit), hit: describe(hit) })
      }
      return {
        ok: true,
        parentIsBody: scrim.parentElement === document.body,
        zIndex: Number(getComputedStyle(scrim).zIndex),
        quadrantHits, probes,
      }
    })
    assert.equal(stacking.ok, true, 'mixer dialog missing for elementFromPoint probe')
    assert.equal(stacking.parentIsBody, true, 'mixer scrim must portal into document.body')
    assert.ok(stacking.zIndex >= 90, 'mixer scrim must sit at modal z-index, got ' + stacking.zIndex)
    for (const q of stacking.quadrantHits) assert.equal(q.inside, true, 'quadrant hit escaped mixer dialog: ' + JSON.stringify(q))
    assert.ok(stacking.probes.length >= 1, 'expected overlapping right-column probe under mixer footprint')
    for (const p of stacking.probes) assert.equal(p.inside, true, 'underlying today card bled above mixer: ' + JSON.stringify(p))
    await page.screenshot({ path: join(shots, 'lofi-pomodoro-mixer-dark.png') })
    console.log('Saved lofi-pomodoro-mixer-dark.png')

    // Page hidden fades out and disconnects every audio node.
    const disconnectsBeforeHide = await page.evaluate(() => window.__audioStats.disconnects)
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.waitForTimeout(350)
    assert.equal(await mixer.getAttribute('data-noise-active'), 'false')
    const disconnectsAfterHide = await page.evaluate(() => window.__audioStats.disconnects)
    assert.ok(disconnectsAfterHide > disconnectsBeforeHide, 'visibilitychange hidden must disconnect audio nodes')
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.waitForTimeout(100)
    assert.equal(await mixer.getAttribute('data-noise-active'), 'false')

    // Restart then leave #/today -> component unmount safely stops and disconnects.
    await setRange('总音量', 0.55)
    await page.waitForFunction(() => document.querySelector('.pomo-mixer')?.getAttribute('data-noise-active') === 'true')
    const disconnectsBeforeLeave = await page.evaluate(() => window.__audioStats.disconnects)
    await page.evaluate(() => { window.location.hash = '/learn' })
    await page.locator('.library-v8, .note-pane, .workspace').first().waitFor()
    await page.waitForTimeout(350)
    const disconnectsAfterLeave = await page.evaluate(() => window.__audioStats.disconnects)
    assert.ok(disconnectsAfterLeave > disconnectsBeforeLeave, 'unmount must disconnect audio nodes')

    assert.deepEqual(pageErrors, [], 'pageerror: ' + pageErrors.join(' | '))
    assert.deepEqual(consoleErrors, [], 'console.error: ' + consoleErrors.join(' | '))
    assert.ok(networkErrors.every(text => /409/.test(text)), 'unexpected failed resources: ' + networkErrors.join(' | '))
    assert.ok(calls.length >= 4, 'expected model invocations: ' + calls.length)
    console.log('PASS e2e_v3_v11_graph_lofi:', JSON.stringify({ modelCalls: calls.length,
      expected409: networkErrors.length, screenshots: 2, errors: 0 }))
  } catch (error) {
    console.error(log)
    throw error
  } finally {
    await browser?.close().catch(() => {})
    if (child.pid && child.exitCode == null && !child.signalCode) {
      const exit = once(child, 'exit')
      child.kill()
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      try { await exit } finally { clearTimeout(timer) }
    }
    model.close()
    await rm(dir, { recursive: true, force: true })
  }
}

await main()
