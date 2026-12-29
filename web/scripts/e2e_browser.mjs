// Real production UI against an isolated FastAPI process.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classroomCases } from './e2e_cases.mjs'
import { makeVrm } from './vrm_fixture.mjs'
import { startBrowser, startServer, tool, openLab, shots, web } from './e2e_host.mjs'

const user = 'browser-e2e'

async function testStage(page, screenshot) {
  const dock = page.locator('.dock')
  const drop = async (name, bytes) => {
    const dataTransfer = await page.evaluateHandle(({ name, data }) => {
      const dt = new DataTransfer()
      dt.items.add(new File([Uint8Array.from(data)], name))
      return dt
    }, { name, data: [...bytes] })
    try {
      await dock.dispatchEvent('dragover', { dataTransfer })
      await dock.locator('.stage-drop').waitFor()
      await dock.dispatchEvent('drop', { dataTransfer })
      await dock.locator('.stage-drop').waitFor({ state: 'hidden' })
    } finally { await dataTransfer.dispose() }
  }
  const model = makeVrm()
  const error = dock.getByText('皮套加载失败，已回到光球')
  const stage = dock.getByRole('button', { name: '3D 舞台', exact: true })
  const canvas = dock.locator('.vrm-host canvas')
  const progress = dock.getByRole('progressbar')
  const checkScene = async (name) => {
    await dock.locator('[data-scene=' + name + '] canvas').waitFor()
    await progress.waitFor({ state: 'hidden' })
    const sample = () => canvas.evaluate((el) => new Promise((resolveFrame) => {
      requestAnimationFrame(() => {
        const gl = el.getContext('webgl2')
        const pixel = new Uint8Array(4)
        gl.readPixels(el.width / 2, el.height / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
        resolveFrame({ rgba: [...pixel], error: gl.getError() })
      })
    }))
    const before = await sample()
    assert(before.rgba[3] > 0 && before.error === 0, name + ' must render')
    const loss = await canvas.evaluateHandle((el) => el.getContext('webgl2').getExtension('WEBGL_lose_context'))
    await loss.evaluate((ext) => ext.loseContext())
    await dock.getByText('正在恢复 3D 舞台…').waitFor()
    await loss.evaluate((ext) => ext.restoreContext())
    await loss.dispose()
    await progress.waitFor({ state: 'hidden' })
    const after = await sample()
    assert(after.rgba[3] > 0 && after.error === 0, name + ' must render after restore')
    console.log(name, before, '→', after)
  }
  await checkScene('crystal')
  await dock.getByRole('button', { name: '拖入 .vrm 替换为 3D 动漫角色' }).click()
  await dock.getByText('选择本地 .vrm').waitFor()
  await page.keyboard.press('Escape')
  await dock.locator('.vrm-panel').waitFor({ state: 'hidden' })
  for (const [name, data] of [['test.glb', model], ['bad.vrm', Buffer.alloc(32)]]) {
    await drop(name, data)
    await error.waitFor()
    await dock.locator('.orb-canvas').waitFor()
    await dock.getByRole('button', { name: '关闭', exact: true }).click()
  }
  await stage.click()
  await dock.locator('[data-scene=crystal] canvas').waitFor()
  await progress.waitFor({ state: 'hidden' })
  const origin = await page.evaluate(() => performance.timeOrigin)
  await drop('triangle.vrm', model)
  await dock.locator('[data-scene=vrm] canvas').waitFor()
  await canvas.waitFor()
  await canvas.hover()
  await checkScene('vrm')
  assert.equal(await page.evaluate(() => performance.timeOrigin), origin)
  await dock.getByRole('button', { name: '加载 .vrm 皮套' }).click()
  await dock.getByText('恢复光球').click()
  await dock.locator('.orb-canvas').waitFor()
  await stage.click()
  await canvas.waitFor()
  await stage.click()
  await dock.locator('.orb-canvas').waitFor()
  await page.keyboard.press('?')
  await page.locator('#shortcut-help').waitFor()
  await screenshot('shortcuts')
  await page.keyboard.press('Escape')
  await page.locator('#shortcut-help').waitFor({ state: 'hidden' })
}

// Read the real canvas using the theme's solid and missing node colours. Click a
// solid disk through the normal pointer handler, independent of the force layout.
async function inspectGraph(page) {
  const point = await page.locator('.graph-canvas').evaluate(async (el) => {
    const ctx = el.getContext('2d')
    const color = (selector, prop = 'backgroundColor') => getComputedStyle(document.querySelector(selector))[prop].match(/\d+/g).map(Number)
    const solid = color('.lg-solid')
    const ghost = color('.lg-ghost', 'borderTopColor')
    const rect = el.getBoundingClientRect()
    const { width, height } = el
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    const { data } = ctx.getImageData(0, 0, width, height)
    const margin = Math.round(8 * width / rect.width)
    let clipped = false
    const matches = (i, color) => data[i] === color[0] && data[i+1] === color[1] && data[i+2] === color[2] && data[i+3] > 245
    let disk
    let ringPixels = 0
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4
        if ((x < margin || x >= width - margin) && data[i+3] > 0) clipped = true
        if (matches(i, ghost)) ringPixels++
        if (!disk && matches(i, solid) && matches(i + 12, solid) && matches(i - 12, solid)
          && matches(i + width * 12, solid) && matches(i - width * 12, solid)) {
          disk = { x: rect.x + x * rect.width / width, y: rect.y + y * rect.height / height }
        }
      }
    }
    return { disk, ringPixels, clipped }
  })
  assert(!point.clipped, 'graph content touches viewport edge')
  assert(point.ringPixels > 0, 'missing prerequisite dashed ring')
  assert(point.disk, 'green mastered node')
  return point.disk
}

async function testLabs(ids, { page, sent, received, waitText, screenshot }) {
  for (const id of ids) {
    assert.equal(await page.locator('.lab-panel').count(), 0)
    const lab = await openLab(page, id)
    await lab.getByRole('img').waitFor()
    const slider = lab.getByRole('slider').first()
    const before = await slider.inputValue()
    await slider.press('ArrowRight')
    assert.notEqual(await slider.inputValue(), before)
    if (id === 'softmax') {
      await lab.getByRole('switch').click()
      await screenshot('softmax')
      await lab.locator('.lab-ask').click()
      await waitText('.msg-tutor', 'Softmax 实验')
      await page.locator('.msg-tutor .caret').waitFor({ state: 'hidden' })
      const turn = sent.findLast((f) => f.type === 'user_utterance')
      assert.match(turn.payload.text, /Softmax 实验中设 d_k=65，关闭缩放/)
      const frames = received.filter((f) => f.turn_id === turn.turn_id)
      const vowels = frames.filter((f) => f.type === 'avatar_viseme').map((f) => f.payload.viseme)
      assert.deepEqual(new Set(vowels), new Set(['aa', 'ih', 'ou', 'ee', 'oh']))
      assert(frames.some((f) => f.type === 'tutor_reply' && f.payload.final && !f.payload.error))
    }
    await page.keyboard.press('Escape')
    await lab.waitFor({ state: 'hidden' })
  }
}

async function integratedCases({ page, step, button, nav, observe }) {
  await step('PWA 清单、图标与课堂语音入口', async () => {
    const manifest = await page.locator('link[rel="manifest"]').evaluate((el) => el.href)
    assert.equal(new URL(manifest).pathname, '/manifest.webmanifest')
    const res = await page.request.get(manifest)
    assert.equal(res.status(), 200)
    assert.match(res.headers()['content-type'], /application\/manifest\+json/)
    const data = await res.json()
    assert.equal(data.display, 'standalone')
    assert.equal(data.start_url, '/')
    assert.equal(data.scope, '/')
    assert(data.name && data.short_name && data.icons.length)
    for (const icon of data.icons) {
      const asset = await page.request.get(new URL(icon.src, manifest).href)
      assert.equal(asset.status(), 200)
      assert(asset.headers()['content-type'].includes(icon.type))
    }
    await button(/开始语音输入|浏览器不支持语音识别/).waitFor()
  })
  await step('星图下载 Obsidian 文件、元数据、先修链接及已采纳笔记', async () => {
    await nav('星图')
    const [download, response] = await Promise.all([
      page.waitForEvent('download'),
      observe('GET', '/export/markdown', () => button('导出 Obsidian Markdown').click()),
    ])
    assert.equal(download.suggestedFilename(), 'Lumina.md')
    const buffer = await readFile(await download.path())
    assert.deepEqual(buffer, await response.body())
    const md = buffer.toString()
    assert.match(md, /^---\nconcept:/)
    assert(md.includes('[[链式法则]]') && md.includes('next_review_at:') && md.includes('前向计算'))
    await nav('课堂')
    await page.locator('.library-sources .tree-main').filter({ hasText: '深度学习公开课' }).click()
    await page.locator('.stage-status.is-open').waitFor()
  })
}

async function runSuite(page, origin, folder) {
  page.setDefaultTimeout(8500)
  const errors = []
  const sent = []
  const received = []
  page.on('console', (msg) => {
    if (msg.type() === 'error' || /GL_INVALID|GL_OUT_OF_MEMORY|WebGL: (?:INVALID|ERROR)|Shader Error/i.test(msg.text())) {
      errors.push('console: ' + msg.text())
    }
  })
  page.on('pageerror', (err) => errors.push('pageerror: ' + err.message))
  page.on('response', (res) => { if (res.status() >= 400) errors.push(res.status() + ' ' + res.url()) })
  page.on('requestfailed', (req) => {
    errors.push('network: ' + req.failure()?.errorText + ' ' + req.url())
  })
  page.on('websocket', (ws) => {
    ws.on('framesent', ({ payload }) => sent.push(JSON.parse(payload)))
    ws.on('framereceived', ({ payload }) => {
      const frame = JSON.parse(payload)
      if (frame.payload?.error) errors.push('WS frame: ' + frame.payload.error)
      received.push(frame)
    })
    ws.on('socketerror', (err) => errors.push('WS: ' + err))
  })
  const loc = (selector) => page.locator(selector)
  const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' })
  const press = (key) => page.keyboard.press(key)
  const nav = (label) => label === '星图' ? tool(page, '先修星图')
    : button(label === '课堂' ? /工作台/ : /间隔复习/).click()
  const waitText = (selector, hasText) => loc(selector).filter({ hasText }).first().waitFor()
  const hidden = (selector) => loc(selector).waitFor({ state: 'hidden' })
  const read = async (path) => {
    const response = await fetch(origin + path, { headers: { 'X-User-Id': user } })
    assert.equal(response.status, 200, path)
    return response.json()
  }
  const observe = async (method, path, action) => {
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === method && new URL(r.url()).pathname === path),
      action(),
    ])
    assert(res.ok(), method + ' ' + path + ': ' + res.status())
    return res
  }
  const screenshot = async (name) => {
    await page.evaluate(() => Promise.all(document.getAnimations().filter((a) =>
      a.effect?.getComputedTiming().iterations === 1).map((a) => a.finished.catch(() => {}))))
    await page.screenshot({ path: join(folder, name + '.jpg'), quality: 93, caret: 'hide' })
  }
  const route = () => new URLSearchParams(page.url().split('?').at(-1))
  const waitNode = async (n) => {
    const selector = '#note-' + n.node_id
    await loc(selector + '.is-flash').waitFor()
    assert.equal(route().get('node'), n.node_id)
    assert.equal(route().get('source'), n.source_id)
    assert.equal(await loc(selector + ' .note-title').textContent(), n.concept_key)
  }
  let count = 0
  const step = async (name, test) => {
    try {
      await test()
      assert.deepEqual(errors, [])
      console.log('PASS', ++count, name)
    } catch (e) {
      console.error('FAIL', count + 1, name, errors, page.url())
      console.error((await loc('body').innerText().catch(() => '')).slice(-1250))
      throw e
    }
  }

  await classroomCases({ page, origin, user, step, sent, received, loc, button, press, nav, waitText, hidden, read, observe,
    screenshot, route, waitNode, testStage, testLabs, inspectGraph, integratedCases })
  assert.equal(count, 17)
  await page.close()
  assert.deepEqual(errors, [])
  console.log('17/17 passed · 0 console errors · 0 WebGL errors · 0 page errors · 0 WS errors · 0 HTTP 4xx/5xx')
}

async function main() {
  assert(existsSync(join(web, 'dist/index.html')), 'Run npm run build first')
  const dir = await mkdtemp(join(tmpdir(), 'lumina-web-'))
  const server = startServer(join(dir, 'e2e.sqlite3'))
  let browser
  let cleanup
  const close = () => cleanup ??= (async () => {
    try { await browser?.close() } finally {
      try { await server.stop() } finally { await rm(dir, { recursive: true, force: true }) }
    }
  })()
  const interrupt = () => { void close().finally(() => process.exit(130)) }
  process.once('SIGTERM', interrupt)
  process.once('SIGINT', interrupt)
  try {
    const origin = await server.ready
    assert.equal((await (await fetch(origin + '/health')).json()).ok, true)
    assert(existsSync(join(dir, 'e2e.sqlite3')))
    browser = await startBrowser()
    console.log('Chromium', browser.version(), '·', origin)
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: 'zh-CN' })
    const folder = join(dir, 'screenshots')
    await mkdir(folder)
    await runSuite(page, origin, folder)
    await cp(folder, join(shots, "legacy"), { recursive: true })
    console.log('Screenshots:', shots)
  } catch (error) {
    console.error(server.logs())
    throw error
  } finally {
    await close()
    process.off('SIGTERM', interrupt)
    process.off('SIGINT', interrupt)
  }
}
await main()
