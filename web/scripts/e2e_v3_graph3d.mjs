// Real uvicorn + real Chrome (WebGL) verification for 3D Knowledge Graph (#/graph).
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withServer } from './unified_host.mjs'

export const errors = []
const btn = (page, name) => page.getByRole('button', { name, exact: true })
const go = (page, label) => page.locator('nav[aria-label="主导航"]:visible').getByText(label, { exact: true }).click()

async function seed({ base, api, read, token, pdfFile }) {
  const post = (path, body) => api('/v3/' + path, body, 'POST', 'unified')
  const video = await post('sources', {
    kind: 'video',
    title: '计算机网络 · 应用层与传输层',
    url: 'https://www.bilibili.com/video/BV16x411V7Qg?p=2',
    text: 'WEBVTT\n\n00:00.000 --> 12:00.000\n从域名解析到传输层握手。\n\n12:00.000 --> 25:00.000\n比较短连接和持久连接的开销。',
  })
  const [unit] = (await read('/v3/sources/' + video.source_id + '/units')).items
  const ann = await post('annotations', {
    source_id: video.source_id,
    node_id: unit.node_id,
    client_id: 'lecture',
    quote: '从域名解析到传输层握手。',
    anchor: {
      v: 1, snapshot_hash: video.snapshot_hash, type: 'video',
      start_ms: 0, end_ms: 720000, cue_index: 0, clock: 'cue',
    },
  })

  // Import a real PDF source so PDF amber spheres appear in the 3D star map
  const form = new FormData()
  form.append('kind', 'pdf')
  form.append('title', 'HTTP 网络讲义')
  form.append('file', new Blob([await readFile(pdfFile)], { type: 'application/pdf' }), 'HTTP 网络讲义.pdf')
  const pages = Array.from({ length: 100 }, (_, i) => ({ page: i + 1, text: 'HTTP and request latency T = 2 RTT + L / R' }))
  form.append('pages', JSON.stringify(pages))
  const pdfRes = await fetch(base + '/v3/sources', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token },
    body: form,
  })
  assert.ok(pdfRes.ok, 'pdf upload ' + pdfRes.status + ' ' + (pdfRes.ok ? '' : await pdfRes.text()))
  const pdf = await pdfRes.json()
  const pdfUnits = (await read('/v3/sources/' + pdf.source_id + '/units')).items
  const pdfAnn = await post('annotations', {
    source_id: pdf.source_id,
    node_id: pdfUnits[0].node_id,
    client_id: 'pdf-quote',
    quote: 'HTTP and request latency',
    anchor: { v: 1, snapshot_hash: pdf.snapshot_hash, type: 'pdf', page: 1, rects: [[0.1, 0.4, 0.6, 0.48]], from: 0, to: 24 },
  })

  const folder = async label => (await post('documents', { kind: 'folder', title: label })).id
  const lab = await folder('实验记录')
  const reading = await folder('延伸阅读')
  const core = await folder('核心讲义')
  const note = (title, markdown, tags, parent_id) =>
    post('documents', { kind: 'note', title, markdown, tags, parent_id })

  const hubTitle = '一次 HTTP 请求的旅程'
  await note('往返时延', '一次握手约需一个往返时延。参见 [[传输时延]] · [[TLS 握手]]。\n\n' + pdfAnn.markdown, ['性能'], lab)
  await note('传输时延', '报文长度除以链路速率，得到将报文推上链路所需的时间。[[带宽与吞吐量]]', ['性能'], lab)
  await note('带宽与吞吐量', '吞吐量受最慢链路和 [[拥塞控制]] 影响，也关联 [[滑动窗口]]。', ['性能'], lab)
  await note('拥塞控制', '慢启动通过逐步扩大拥塞窗口探测可用带宽。[[TCP 握手]] · [[滑动窗口]]', ['传输层'], reading)
  await note('滑动窗口', '流量控制与拥塞控制共同约束在途字节数。[[TCP 握手]]', ['传输层'], reading)
  await note('TLS 握手', '证书校验与密钥协商确保信道机密性。[[HTTP2 多路复用]]', ['安全'], core)
  await note('HTTP2 多路复用', '单条连接并发交错多个帧流，消除应用层队头阻塞。[[连接复用]]', ['应用层', '性能'], core)
  await note('无状态协议', '连接复用不改变无状态的请求语义。[[浏览器缓存]] · [[条件请求]]', ['应用层'], core)
  await note('连接复用', '沿用已建立的连接省去再次握手。[[往返时延]] · [[TCP 握手]] · [[HTTP2 多路复用]]\n\n' + ann.markdown, ['应用层', '性能'], core)
  await note('浏览器缓存', '缓存新鲜度决定是否发出 [[条件请求]]，加速 [[' + hubTitle + ']]。', ['应用层'], reading)
  await note('条件请求', '资源未变时用 304 告知沿用缓存。[[无状态协议]]', ['应用层'], reading)
  await note('域名解析', '从本地缓存开始逐级查询目标地址。[[浏览器缓存]] · [[CDN 加速]]', ['应用层'], core)
  await note('CDN 加速', '边缘节点缩短用户到资源的物理距离，降低 [[往返时延]]。', ['性能'], reading)
  await note('TCP 握手', '双方交换初始序列号确认收发能力。[[' + hubTitle + ']] · [[往返时延]]', ['传输层'], core)
  await note('QUIC 与 HTTP3', '基于 UDP 合并传输与加密握手，进一步压缩延迟。', ['传输层'])
  const doc = await note(hubTitle, [
    '从输入网址到渲染首屏，依次经过 [[域名解析]]、[[TCP 握手]]、[[TLS 握手]] 与 [[连接复用]]。',
    '结合 [[往返时延]]、[[浏览器缓存]] 与 [[无状态协议]] 评估总体响应时间。',
  ].join('\n\n'), ['计算机网络', '应用层'], core)

  return { doc: doc.id, hubTitle }
}

export async function openPage({ browser, token, base }, width, height, route) {
  const touch = width < 1280
  const page = await browser.newPage({
    viewport: { width, height },
    deviceScaleFactor: 2,
    isMobile: touch,
    hasTouch: touch,
    locale: 'zh-CN',
    ...(touch ? { userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36' } : {}),
  })
  page.setDefaultTimeout(12000)
  const requests = []
  page.on('request', req => requests.push(new URL(req.url()).pathname))
  page.on('console', msg => { if (msg.type() === 'error') errors.push('console: ' + msg.text()) })
  page.on('pageerror', e => errors.push('pageerror: ' + e.message))
  page.on('websocket', () => errors.push('Unexpected WS'))
  page.on('response', r => { if (r.status() >= 400) errors.push('http ' + r.status() + ' ' + new URL(r.url()).pathname) })

  await page.addInitScript(({ base, token }) => {
    if (location.origin === base) localStorage.setItem('lumina_bearer_token', token)
    const activeRaf = new Set()
    const origRaf = window.requestAnimationFrame.bind(window)
    const origCancel = window.cancelAnimationFrame.bind(window)
    let webglContexts = 0
    const origGetCtx = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      if (type === 'webgl' || type === 'webgl2') webglContexts++
      return origGetCtx.call(this, type, ...args)
    }
    window.requestAnimationFrame = cb => {
      const id = origRaf(ts => {
        activeRaf.delete(id)
        cb(ts)
      })
      activeRaf.add(id)
      return id
    }
    window.cancelAnimationFrame = id => {
      activeRaf.delete(id)
      return origCancel(id)
    }
    window.__graph3dProbe = () => ({ activeRaf: activeRaf.size, webglContexts })
  }, { base, token })

  await page.goto(base + '/#/' + route)
  return { page, requests }
}

export async function assertLayout(page, label) {
  const state = await page.evaluate(() => {
    const visible = el => el.checkVisibility({ checkVisibilityCSS: true }) && el.clientWidth && !el.matches('.sr-only')
    const list = sel => [...document.querySelectorAll(sel)].filter(visible)
    const overflow = []
    for (const el of list('html,body,.shell,.stage,.graph-page,.graph-toolbar,.kg-settings,.kg-workspace,.kg-map,.kg-panel')) {
      if (el.scrollWidth > el.clientWidth + 1) overflow.push([el.className, el.scrollWidth, el.clientWidth])
    }
    const small = []
    if (matchMedia('(pointer:coarse)').matches) {
      for (const el of list('.graph-page button,.graph-page select,.graph-page input:not([type=hidden])')) {
        if (el.offsetHeight < 44 || el.offsetWidth < 44) small.push([el.ariaLabel || el.textContent?.trim(), el.offsetWidth, el.offsetHeight])
      }
    }
    return { overflow, small }
  })
  assert.deepEqual(state.overflow, [], label + ' overflow: ' + JSON.stringify(state.overflow))
  assert.deepEqual(state.small, [], label + ' touch targets <44px: ' + JSON.stringify(state.small))
}

if (fileURLToPath(import.meta.url) === process.argv[1]) await withServer(async host => {
  const shots = host.dir
  const { doc, hubTitle } = await seed(host)

  // 1. Cold start on #/learn: verify 0 three/3D graph chunks, 0 WebGL, 0 RAF
  const { page, requests } = await openPage(host, 1440, 900, 'learn?doc=' + doc)
  await page.locator('.cm-content').waitFor()
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(300)
  const cold3dReqs = requests.filter(p => /three|GraphCanvas3D/i.test(p))
  const coldProbe = await page.evaluate(() => window.__graph3dProbe())
  assert.deepEqual(cold3dReqs, [], 'Cold #/learn must not fetch three/GraphCanvas3D: ' + cold3dReqs.join(', '))
  assert.equal(coldProbe.webglContexts, 0, 'Cold #/learn must create 0 WebGL contexts')
  assert.equal(coldProbe.activeRaf, 0, 'Cold #/learn must have 0 active RAF')
  console.log('PASS cold #/learn: 0 three/3D requests, 0 WebGL, 0 RAF')

  // 2. Navigate to #/graph -> only load 3D on explicit request
  await go(page, '知识图谱')
  await page.locator('.graph-canvas:not(.graph-canvas--3d)').waitFor()
  assert.equal(requests.filter(p => /three|GraphCanvas3D/i.test(p)).length, 0)
  await btn(page, '3D 空间').click()
  await page.locator('.graph-canvas--3d').waitFor()
  await page.waitForFunction(() => document.querySelectorAll('.kg-label').length >= 6)
  await page.waitForTimeout(750)
  const graph3dReqs = requests.filter(p => /three|GraphCanvas3D/i.test(p))
  assert.ok(graph3dReqs.length >= 2, 'Expected lazy three + GraphCanvas3D chunks on #/graph, got ' + graph3dReqs.join(', '))
  await assertLayout(page, 'desktop-light-3d')

  assert.equal(await btn(page, '标签聚类').getAttribute('aria-pressed'), 'true')
  await page.waitForTimeout(550)
  await page.screenshot({ path: join(shots, 'graph3d-light.jpg'), quality: 95, caret: 'hide' })
  console.log('Saved graph3d-light.jpg')

  // Verify real 3D drag orbit pauses auto-rotate cleanly
  const box = await page.locator('.graph-canvas--3d').boundingBox()
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.44, { steps: 10 })
  await page.mouse.up()
  await page.waitForTimeout(200)
  assert.equal(await page.getByRole('button', { name: '开启自动旋转' }).getAttribute('aria-pressed'), 'false')
  await page.getByRole('button', { name: '复位 3D 视角' }).click()
  await page.waitForTimeout(450)

  // 3. Switch to Dark Mode and capture cosmic 3D star map
  await btn(page, '切换到深色').click()
  await page.waitForTimeout(600)
  await assertLayout(page, 'desktop-dark-3d')
  await page.screenshot({ path: join(shots, 'graph3d-dark.jpg'), quality: 95, caret: 'hide' })
  console.log('Saved graph3d-dark.jpg')

  // 4. Focus a hub node -> Camera Fly-To + 1-hop 3D beams + right GraphDetail drawer
  await page.getByLabel('搜索节点').fill(hubTitle)
  await page.getByLabel('搜索节点').press('Enter')
  await page.locator('.kg-panel h2').getByText(hubTitle, { exact: true }).waitFor()
  await page.waitForTimeout(850)
  await assertLayout(page, 'desktop-focus-3d')
  await page.screenshot({ path: join(shots, 'graph3d-focus.jpg'), quality: 95, caret: 'hide' })
  console.log('Saved graph3d-focus.jpg')

  // Switch back to Light mode
  await btn(page, '切换到浅色').click()
  await page.waitForTimeout(200)

  // 5. Switch to 2D mode -> verify 3D unmounts & RAF cleanly stops
  await btn(page, '2D 图谱').click()
  await page.locator('.graph-canvas:not(.graph-canvas--3d)').waitFor()
  assert.equal(await page.locator('.graph-canvas--3d').count(), 0)
  await page.waitForFunction(() => window.__graph3dProbe().activeRaf === 0, null, { polling: 60 })
  const probe2d = await page.evaluate(() => window.__graph3dProbe())
  assert.equal(probe2d.activeRaf, 0, 'Expected 0 active RAF after 2D settles, got ' + probe2d.activeRaf)
  console.log('PASS 3D -> 2D toggle: 3D canvas removed, active RAF = 0')

  // Switch back to 3D, simulate webglcontextlost -> verify idempotent cleanup + automatic 2D fallback with 0 errors
  await btn(page, '3D 空间').click()
  await page.locator('.graph-canvas--3d').waitFor()
  await page.waitForTimeout(200)
  await page.locator('.graph-canvas--3d').evaluate(el => {
    el.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
  })
  await page.locator('.graph-canvas:not(.graph-canvas--3d)').waitFor()
  assert.equal(await page.locator('.graph-canvas--3d').count(), 0)
  await page.waitForFunction(() => window.__graph3dProbe().activeRaf === 0, null, { polling: 60 })
  const probeLost = await page.evaluate(() => window.__graph3dProbe())
  assert.equal(probeLost.activeRaf, 0, 'Expected 0 active RAF after webglcontextlost 2D fallback, got ' + probeLost.activeRaf)
  assert.deepEqual(errors, [], 'webglcontextlost fallback produced errors: ' + JSON.stringify(errors))
  console.log('PASS webglcontextlost fallback: 0 errors, auto switched to 2D, active RAF = 0')

  // Switch back to 3D then leave #/graph -> verify clean teardown and 0 RAF
  await btn(page, '3D 空间').click()
  await page.locator('.graph-canvas--3d').waitFor()
  await page.waitForTimeout(200)
  await go(page, '工作台')
  await page.locator('.workspace').waitFor()
  await page.waitForTimeout(350)
  assert.equal(await page.locator('.graph-canvas--3d').count(), 0)
  const probeLeave = await page.evaluate(() => window.__graph3dProbe())
  assert.equal(probeLeave.activeRaf, 0, 'Expected 0 active RAF after leaving #/graph, got ' + probeLeave.activeRaf)
  console.log('PASS leave #/graph: 0 active RAF, WebGL cleanly released')
  await page.close()

  // 6. Android Tablet 1024x768 3D Star Map + touch target & overflow verification
  const tablet = await openPage(host, 1024, 768, 'graph')
  await btn(tablet.page, '3D 空间').click()
  await tablet.page.locator('.graph-canvas--3d').waitFor()
  await tablet.page.waitForFunction(() => document.querySelectorAll('.kg-label').length >= 5)
  await btn(tablet.page, '标签聚类').click()
  await tablet.page.waitForTimeout(700)
  await assertLayout(tablet.page, 'tablet-1024-3d')
  await tablet.page.screenshot({ path: join(shots, 'graph3d-tablet.jpg'), quality: 95, caret: 'hide' })
  console.log('Saved graph3d-tablet.jpg')
  await tablet.page.close()

  // 7. Quick mobile 390x844 layout & touch-target sanity check
  const mobile = await openPage(host, 390, 844, 'graph')
  await btn(mobile.page, '3D 空间').click()
  await mobile.page.locator('.graph-canvas--3d').waitFor()
  await mobile.page.waitForTimeout(450)
  await assertLayout(mobile.page, 'mobile-390-3d')
  await mobile.page.close()

  assert.deepEqual(errors, [], 'Unexpected browser errors: ' + JSON.stringify(errors))
  console.log('PASS e2e_v3_graph3d: 4 screenshots, lazy chunks, 0 errors, clean 3D/2D teardown')
})
