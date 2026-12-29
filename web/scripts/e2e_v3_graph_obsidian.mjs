// Production Chrome and JWT Uvicorn. Observe actual Canvas2D drawing, never mutate graph state.
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'
import { openPage, assertLayout, errors } from './e2e_v3_graph3d.mjs'

const shots = join(root, '.orch/runs/run-lumina-v3-graph-obsidian/screenshots')
const desk = join(root, '.orch/runs/run-lumina-v3-workbench-graph/screenshots')
await mkdir(shots, { recursive: true })
await mkdir(desk, { recursive: true })
const polish = join(root, '.orch/runs/run-lumina-v3-polish/screenshots')
await mkdir(polish, { recursive: true })
const btn = (p, name) => p.getByRole('button', { name, exact: true })
const canvas = '.graph-canvas:not(.graph-canvas--3d)'
const hub = '知识库索引'
const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y)

async function seed({ api, read }) {
  const post = (route, body) => api(route, body, 'POST', 'unified')
  const folder = await post('/v3/documents', { kind: 'folder', title: '机器学习' })
  const topics = [
    ['优化方法', '学习率', '动量法', '随机梯度', '损失函数'],
    ['神经网络', '激活函数', '卷积核', '残差连接', '注意力机制'],
    ['线性代数', '特征向量', '矩阵分解', '正交投影', '向量空间'],
    ['概率模型', '贝叶斯推断', '条件概率', '最大似然', '先验分布'],
    ['模型评估', '交叉验证', '正则化', '偏差与方差', '过拟合'],
  ]
  for (const [tag, ...names] of topics) {
    for (const [i, title] of names.entries()) {
      await post('/v3/documents', { kind: 'note', parent_id: folder.id, title, tags: [tag],
        markdown: '# ' + title + '\n\n' + tag + '的课堂笔记。' + (i ? '参见 [[' + names[i - 1] + ']]。' : '') })
    }
  }
  const mixed = await post('/sources', { kind: 'markdown', title: '深度学习讲义',
    text: ['工作目录是 /users/foo', '请先读以下文件', '1. 绑定。用本地夹具把所有组件依次接好然后再次核对结果。',
      '梯度下降：沿负梯度方向迭代。', '反向传播：利用链式法则计算梯度。', '偏导数：保持其余自变量不变。'].join('\n\n'),
    requires: { 1: [], 4: ['偏导数'] } })
  assert.equal(mixed.nodes.length, 6)
  await post('/sources', { kind: 'text', title: '统计学习导论',
    text: '经验风险：样本误差的均值。\n\n泛化误差：衡量对新样本的预测能力。' })
  await post('/v3/sources', { kind: 'article', title: '研讨会摘记', text: '下次课再讨论。' })
  const g = await read('/v3/graph')
  const concepts = g.nodes.filter(n => n.type === 'concept')
  assert.deepEqual(concepts.filter(n => n.source_id === mixed.source_id).map(n => n.title), ['梯度下降', '反向传播', '偏导数'])
  assert.equal(concepts.length, 5)
  for (const n of concepts) assert.ok(g.edges.some(e => e.type === 'belongs' && e.source === n.source_id && e.target === n.id))
  assert.ok(g.edges.some(e => e.type === 'related'))
  return g
}

function observeCanvas() {
  const proto = CanvasRenderingContext2D.prototype
  const ops = ['clearRect', 'beginPath', 'arc', 'moveTo', 'lineTo', 'fill', 'stroke', 'fillText']
  let path = {}
  for (const op of ops) {
    const original = proto[op]
    proto[op] = function (...args) {
      if (this.canvas.matches('.graph-canvas')) {
        if (op === 'clearRect') {
          window.dragTimes?.push(performance.now())
          window.drawn = { dots: [], lines: [], labels: [], radii: [] }
        }
        const frame = window.drawn
        if (op === 'beginPath') path = {}
        const [x, y, r] = args
        if (op === 'arc') {
          path = { x, y, r }
          frame.radii.push(r)
        }
        if (op === 'moveTo') path.from = { x, y }
        if (op === 'lineTo') path.to = { x, y }
        if (op === 'fill' && path.r) frame.dots.push({ ...path, alpha: this.globalAlpha, color: this.fillStyle })
        if (op === 'stroke' && path.to && path.from) frame.lines.push({ ...path, alpha: this.globalAlpha, dash: this.getLineDash() })
        if (op === 'fillText') frame.labels.push({ text: x, x: y, y: r, alpha: this.globalAlpha })
      }
      return original.apply(this, args)
    }
  }
}
async function idle(page) {
  await page.locator(canvas).waitFor()
  await page.waitForFunction(() => {
    const el = document.querySelector('.graph-canvas:not(.graph-canvas--3d)')
    return window.drawn?.dots.length && el?.dataset.settled === '1' && !window.__graph3dProbe().activeRaf
  }, null, { polling: 70 })
  return page.evaluate(() => window.drawn)
}
async function shot(page, mode) {
  await page.evaluate(() => document.fonts.ready)
  await assertLayout(page, mode)
  await page.screenshot({ path: join(shots, 'graph-obsidian-' + mode + '.jpg'), quality: 96, caret: 'hide' })
}
async function assertHudClear(page, both = false) {
  const hit = await page.evaluate(() => {
    const el = document.querySelector('.graph-canvas:not(.graph-canvas--3d)')
    const map = el?.closest('.kg-map')
    const canvas = el.getBoundingClientRect()
    const zones = [...map.querySelectorAll('.kg-zoom, .kg-status')]
      .map((node) => node.getBoundingClientRect())
      .filter((rect) => rect.width > 1 && rect.height > 1)
    const overlap = (box, zone) => box.x < zone.right && box.x + box.w > zone.left && box.y < zone.bottom && box.y + box.h > zone.top
    const nodes = window.__graphNodes || []
    const bad = []
    let labels = 0
    for (const node of nodes) {
      if (!node.label) continue
      labels += 1
      const box = { x: canvas.left + node.label.x, y: canvas.top + node.label.y, w: node.label.w, h: node.label.h }
      for (const zone of zones) if (overlap(box, zone)) bad.push(node.title)
    }
    return { attr: el.dataset.hudOverlap || '', bad, zones: zones.length, labels, marked: nodes.filter((node) => node.labeled).length }
  })
  assert.ok(hit.labels > 0, 'no label boxes')
  assert.equal(hit.labels, hit.marked, 'label boxes missing')
  assert.equal(hit.attr, '0', 'hud overlap ' + hit.bad.join(','))
  assert.deepEqual(hit.bad, [], 'label on hud ' + hit.bad.join(','))
  if (both) assert.equal(hit.zones, 2, 'zoom and status should both be on screen')
  else assert.ok(hit.zones >= 1, 'zoom control missing')
}
async function proveStable(page) {
  const zoomOf = () => page.locator(canvas).getAttribute('data-zoom').then((t) => parseInt(t || '0', 10))
  const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  async function emptyAt() {
    const local = await page.evaluate(() => {
      const el = document.querySelector('.graph-canvas:not(.graph-canvas--3d)')
      const dots = (window.drawn?.dots || []).filter((d) => d.alpha > .15)
      const w = el.clientWidth, h = el.clientHeight
      const box = el.getBoundingClientRect()
      for (let y = 72; y < h - 88; y += 14) {
        for (let x = 72; x < w - 120; x += 14) {
          if (!dots.every((d) => Math.hypot(d.x - x, d.y - y) > d.r + 20)) continue
          if (document.elementFromPoint(box.left + x, box.top + y) !== el) continue
          return { x, y }
        }
      }
      return { x: 80, y: 90 }
    })
    const box = await page.locator(canvas).boundingBox()
    return { x: box.x + local.x, y: box.y + local.y }
  }
  async function hubNode() {
    return page.evaluate((name) => (window.__graphNodes || []).find((n) => String(n.title).startsWith(name)) || null, hub)
  }
  async function zoomTo(target) {
    for (let i = 0; i < 40; i++) {
      const now = await zoomOf()
      if (Math.abs(now - target) <= 4) return now
      const spot = await page.locator(canvas).boundingBox()
      const node = await hubNode()
      assert.ok(node, now + '% lost ' + hub + ' before reaching ' + target)
      await page.mouse.move(spot.x + node.x, spot.y + node.y)
      await page.mouse.wheel(0, now > target ? 16 : -16)
      await idle(page)
      const next = await hubNode()
      assert.ok(next && Math.hypot(next.x - node.x, next.y - node.y) < 30,
        'hub jumped ' + Math.round(node.x) + ',' + Math.round(node.y) + ' -> ' +
        (next ? Math.round(next.x) + ',' + Math.round(next.y) : 'off') + ' at ' + await zoomOf() + '%')
    }
    const got = await zoomOf()
    assert.ok(Math.abs(got - target) <= 6, 'zoom ' + target + ' -> ' + got)
    return got
  }
  async function sweep() {
    const origin = await emptyAt()
    await page.mouse.move(origin.x, origin.y)
    await frame()
    await page.mouse.down()
    const seen = []
    const sample = async (dx) => {
      await page.mouse.move(origin.x + dx, origin.y)
      await frame()
      return page.evaluate((name) => {
        const el = document.querySelector('.graph-canvas:not(.graph-canvas--3d)')
        const labels = window.drawn?.labels || []
        return {
          n: labels.length,
          attr: Number(el?.dataset.labels || 0),
          hub: labels.some((l) => String(l.text).startsWith(name) && l.alpha > .9),
          texts: labels.map((l) => String(l.text)).join('|'),
        }
      }, hub)
    }
    for (let dx = 0; dx <= 15; dx++) seen.push(await sample(dx))
    for (let dx = 14; dx >= 0; dx--) seen.push(await sample(dx))
    await page.mouse.up()
    await idle(page)
    const nums = seen.map((s) => s.n)
    assert.ok(nums.every((n) => n > 0), 'labels vanished ' + nums.join(','))
    assert.ok(seen.every((s) => s.attr === s.n), 'label counter')
    assert.equal(nums[0], nums.at(-1), 'pan restored ' + nums.join(','))
    assert.equal(nums.slice(1).findIndex((n, i) => Math.abs(n - nums[i]) > 3), -1, 'label flicker ' + nums.join(','))
    assert.ok(seen.every((s) => s.hub), 'core label dropped ' + seen[0].texts)
    return nums[0]
  }
  await btn(page, '适应画布').click()
  await idle(page)
  await page.mouse.move(4, 4)
  await idle(page)
  await assertHudClear(page, true)
  const seated = await page.evaluate((name) => (window.drawn?.labels || []).map((l) => String(l.text)).filter((t) => t.startsWith(name)), hub)
  assert.ok(seated.length, 'fitted view hid ' + hub)
  console.log('fit zoom', await zoomOf(), 'hub labels', seated.length)
  const levels = []
  for (const target of [96, 115, 165]) {
    const got = await zoomTo(target)
    await page.mouse.move(4, 4)
    await idle(page)
    const parked = await page.evaluate((name) => {
      const labels = (window.drawn?.labels || []).map((l) => String(l.text))
      return { hit: labels.filter((t) => t.startsWith(name)).length, labels: labels.join('|') }
    }, hub)
    assert.ok(parked.hit, got + '% hid ' + hub + ' | ' + parked.labels)
    await assertHudClear(page, true)
    levels.push(got + '%/' + (await sweep()))
    if (target === 165) {
      await page.mouse.move(4, 4)
      await frame()
      await assertHudClear(page, true)
      await page.screenshot({ path: join(desk, 'graph-2d-stable-zoom.jpg'), type: 'jpeg', quality: 95, animations: 'disabled', caret: 'hide' })
    }
  }
  const held = await zoomTo(140)
  const dot = await page.evaluate(() => window.drawn.dots.filter((d) => d.alpha > .45 && d.r >= 4).sort((a, b) => b.r - a.r)[0])
  let box = await page.locator(canvas).boundingBox()
  await page.mouse.click(box.x + dot.x, box.y + dot.y)
  await page.locator('.kg-panel').waitFor()
  await idle(page)
  const live = await page.evaluate(() => window.drawn.dots.filter((d) => d.alpha > .45).sort((a, b) => b.r - a.r)[0])
  box = await page.locator(canvas).boundingBox()
  await page.mouse.move(box.x + live.x, box.y + live.y)
  await page.mouse.down()
  await page.mouse.move(box.x + live.x + 48, box.y + live.y + 28, { steps: 8 })
  await page.mouse.up()
  const blank = await emptyAt()
  await page.mouse.click(blank.x, blank.y)
  await page.locator('.kg-panel').waitFor({ state: 'hidden' })
  const before = await zoomOf()
  assert.ok(Math.abs(before - held) <= 3, 'deselect zoom ' + held + ' -> ' + before)
  await page.setViewportSize({ width: 1320, height: 820 })
  await page.waitForTimeout(280)
  const after = await zoomOf()
  assert.ok(Math.abs(after - held) <= 3, 'resize zoom ' + held + ' -> ' + after)
  await page.setViewportSize({ width: 1440, height: 900 })
  await idle(page)
  assert.equal(await page.evaluate(() => window.__graph3dProbe().activeRaf), 0)
  await btn(page, '适应画布').click()
  await idle(page)
  await assertHudClear(page, true)
  console.log('PASS stable labels', levels.join(' '), 'zoom held', held)
}

async function loseContext(page) {
  await page.locator('.graph-canvas--3d').evaluate(el => {
    const gl = el.getContext('webgl2')
    if (!gl) throw new Error('missing WebGL2')
    gl.getExtension('WEBGL_lose_context').loseContext()
  })
  await idle(page)
  assert.equal(await page.locator('.graph-canvas--3d').count(), 0)
}

await withServer(async host => {
  const g = await seed(host)
  const { page, requests } = await openPage(host, 1440, 900, 'learn')
  await page.locator('.workspace').waitFor()
  await page.waitForLoadState('networkidle')
  assert.deepEqual(requests.filter(p => /graph|three|katex/i.test(p)), [])
  assert.equal((await page.evaluate(() => window.__graph3dProbe())).webglContexts, 0)
  await page.evaluate(observeCanvas)
  await page.goto(host.base + '/#/graph')
  await idle(page)
  assert.equal(await btn(page, '2D 图谱').getAttribute('aria-pressed'), 'true')
  assert.equal(await btn(page, '设置').getAttribute('aria-expanded'), 'false')
  assert.equal(await btn(page, '标签聚类').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(requests.filter(p => /GraphCanvas3D|three/i.test(p)), [])
  const counts = () => page.locator('.kg-status').innerText().then(s => s.match(/\d+/g).slice(0, 2).map(Number))
  const [total, links] = await counts()
  assert.equal(total, g.nodes.length)
  assert.equal(links, g.edges.length + g.stats.documents)
  await btn(page, '生成索引笔记').click()
  // V14-09: preview first (zero writes); the default "copy" creates the root index note.
  const previewDialog = page.locator('.dialog').filter({ hasText: '预览知识库索引' })
  await previewDialog.waitFor()
  await previewDialog.getByText('篇笔记').waitFor()
  await previewDialog.getByRole('button', { name: '另存为新索引' }).click()
  await page.locator('.kg-panel h2').getByText(hub, { exact: true }).waitFor()
  await page.locator('.toast').getByText('打开全文').waitFor()
  const graph = await host.read('/v3/graph')
  const index = graph.nodes.find(n => n.title === hub)
  const rays = graph.edges.filter(e => e.source === index.id && e.type === 'wikilink')
  assert.equal(rays.length, g.stats.documents)
  assert.equal(index.degree, rays.length)
  assert.equal((await host.read('/v3/documents/' + index.id + '/links')).items.length, rays.length)
  assert.equal(await btn(page, '全局').getAttribute('aria-pressed'), 'true')
  assert.match(await btn(page, '局部').getAttribute('title') ?? '', /直接相连/)
  await page.screenshot({ path: join(polish, 'graph-local-label.jpg'), quality: 96, caret: 'hide' })
  await btn(page, '只看直接关联').click()
  assert.deepEqual(await counts(), [rays.length + 1, rays.length])
  await btn(page, '返回全局图谱').click()
  await btn(page, '关闭详情').click()
  await btn(page, '切换到深色').click()
  await page.locator('.toast').waitFor({ state: 'hidden' })
  let normal = await idle(page)
  assert.equal(await page.locator('.kg-map').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(26, 25, 23)')
  assert.ok(Math.max(...normal.radii) < 60)
  const biggest = f => f.dots.filter(d => d.alpha > .9).sort((a, b) => b.r - a.r)[0]
  const center = biggest(normal)
  const box = await page.locator(canvas).boundingBox()
  const mouse = p => page.mouse.move(box.x + p.x, box.y + p.y)
  await mouse(center)
  const focus = await idle(page)
  const raysDrawn = focus.lines.filter(e => dist(e.from, center) < 1 || dist(e.to, center) < 1)
  assert.equal(raysDrawn.length, rays.length)
  assert.ok(raysDrawn.every(l => l.alpha > .7 && !l.dash.length))
  assert.ok(focus.lines.filter(e => !raysDrawn.includes(e)).every(l => l.alpha <= .15))
  assert.ok(focus.lines.some(l => l.dash.length))
  assert.equal(focus.dots.filter(d => d.alpha > .9).length, 1 + rays.length)
  assert.ok(focus.labels.some(t => t.text === hub && t.alpha > .95))
  assert.ok(focus.labels.some(t => t.alpha > .1 && t.alpha < .16))
  await shot(page, 'dark')
  console.log('PASS cold entry, filtered concepts, index, one-hop hover', await counts(), 'rays', rays.length)
  await mouse({ x: 10, y: 10 })
  normal = await idle(page)
  assert.ok(normal.dots.filter(d => d.alpha > .9).length >= graph.nodes.length)
  await mouse(center)
  await page.evaluate(() => { window.dragTimes = [] })
  await page.mouse.down()
  await page.mouse.move(box.x + center.x + 155, box.y + center.y - 72, { steps: 12 })
  await page.waitForTimeout(680)
  const times = await page.evaluate(() => window.dragTimes)
  const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b)
  const fps = Math.round((times.length - 1) * 1000 / (times.at(-1) - times[0]))
  console.log('Drag samples', times.length, 'frames, average FPS', fps, 'median ms', gaps[Math.floor(gaps.length / 2)].toFixed(1))
  assert.ok(times.length > 10)
  const moved = await page.evaluate(() => window.drawn)
  const target = biggest(moved)
  assert.ok(dist(target, { x: center.x + 155, y: center.y - 72 }) < 3)
  const near = f => f.lines.filter(l => dist(l.from, biggest(f)) < 1).map(l => l.to)
  const prev = near(focus), now = near(moved)
  const shifted = now.filter((p, i) => dist(p, prev[i]) > 6).length
  assert.ok(shifted >= 5, 'moved neighbors ' + shifted)
  // Tag spokes are two hops away from the hub and should move along with the notes.
  const second = f => f.lines.filter(l => near(f).some(n => dist(n, l.from) < .5) &&
    !near(f).some(n => dist(n, l.to) < .5)).map(l => l.to)
  const beforeSecond = second(focus)
  const shiftedTags = new Set(second(moved).filter((p, i) => dist(p, beforeSecond[i]) > 1)
    .map(p => p.x + ',' + p.y)).size
  assert.ok(shiftedTags > 0)
  await page.mouse.up()
  await mouse({ x: 12, y: 12 })
  const relaxed = await idle(page)
  assert.ok(dist(biggest(relaxed), target) > 10)
  assert.equal(await page.locator('.kg-panel').count(), 0)
  await mouse(biggest(relaxed))
  await page.mouse.wheel(0, 780)
  await page.waitForTimeout(400)
  const far = await idle(page)
  assert.ok(far.labels.length < relaxed.labels.length && dist(biggest(far), biggest(relaxed)) < 3)
  await btn(page, '适应画布').click()
  const restored = biggest(await idle(page))
  await page.mouse.click(box.x + restored.x, box.y + restored.y)
  await page.locator('.kg-panel h2').getByText(hub, { exact: true }).waitFor()
  await btn(page, '关闭详情').click()
  await btn(page, '切换到浅色').click()
  await btn(page, '设置').click()
  const settings = page.getByRole('region', { name: '图谱设置' })
  const before = await idle(page)
  assert.equal(await settings.getByRole('slider').count(), 5)
  await settings.getByText('连线箭头').click()
  assert.ok((await idle(page)).lines.length > before.lines.length)
  await settings.getByText('连线箭头').click()
  assert.equal(await page.locator('.kg-map').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(250, 249, 245)')
  const distance = settings.getByRole('slider', { name: '连线长度' })
  await distance.press('End')
  const after = await idle(page)
  assert.ok(before.dots.some((d, i) => after.dots[i] && dist(d, after.dots[i]) > 8))
  await settings.getByText('重置参数').click()
  await settings.getByText('隐藏孤立节点').click()
  assert.equal((await counts())[0], total)
  await settings.getByText('隐藏孤立节点').click()
  await settings.getByText('显示自动关联').click()
  assert.ok(!(await idle(page)).lines.some(l => l.dash.length))
  await settings.getByText('显示自动关联').click()
  await idle(page)
  await page.mouse.move(5, 5)
  await page.waitForTimeout(150)
  await shot(page, 'light')
  const tag = settings.getByLabel('按标签过滤')
  await tag.selectOption({ label: '线性代数' })
  assert.equal((await counts())[0], 5)
  await tag.selectOption('')
  await settings.getByLabel('按文件夹过滤').selectOption({ label: '机器学习' })
  assert.equal((await counts())[0], 25)
  await settings.getByLabel('按文件夹过滤').selectOption('')
  console.log('PASS drag shifted', shifted, 'neighbors and', shiftedTags, 'tags, 0 RAF, zoom, settings, no overflow')
  await btn(page, '设置').click()
  await proveStable(page)
  await btn(page, '切换到深色').click()
  await btn(page, '3D 空间').click()
  await page.locator('.graph-canvas--3d').waitFor()
  await page.locator('.kg-label-text').getByText(hub, { exact: true }).first().waitFor()
  await btn(page, '暂停自动旋转').click()
  await page.mouse.move(5, 5)
  await page.waitForTimeout(450)
  const scene = await readFile(join(root, 'web/src/views/graph/scene3d.ts'), 'utf8')
  assert.doesNotMatch(scene, /TorusGeometry|Astrolabe|orbitRings|floorMesh|StarDust/)
  await shot(page, '3d')
  const label = page.locator('.kg-label').filter({ hasText: hub }).first()
  const rect = await label.boundingBox()
  // Occlusion avoidance places the label either above or below its sphere.
  for (const delta of [22, 34, 14, 44]) {
    for (const y of [rect.y - delta, rect.y + rect.height + delta]) {
      await page.mouse.move(rect.x + rect.width / 2, y)
      await page.waitForTimeout(90)
      if (await label.getAttribute('data-tier') === 'focus') break
    }
    if (await label.getAttribute('data-tier') === 'focus') break
  }
  assert.equal(await label.getAttribute('data-tier'), 'focus')
  await page.waitForFunction(() => [...document.querySelectorAll('.kg-label[data-tier="dim"]')].some(el =>
    el.offsetWidth && +getComputedStyle(el).opacity <= .15))
  assert.ok(await page.locator('.kg-label[data-tier="neighbor"]:visible').count())
  await loseContext(page)
  const p = biggest(await idle(page))
  await page.mouse.dblclick(box.x + p.x, box.y + p.y)
  await page.waitForURL(host.base + '/#/learn?doc=' + index.id)
  await page.locator('.cm-content').waitFor()
  assert.equal(await page.locator('.note-title-input').inputValue(), hub)
  await page.goto(host.base + '/#/graph')
  await idle(page)
  await btn(page, '生成索引笔记').click()
  // V14-09: only the explicit "replace" submits the previewed base_rev and keeps the same doc.
  const replaceDialog = page.locator('.dialog').filter({ hasText: '预览知识库索引' })
  await replaceDialog.waitFor()
  const response = page.waitForResponse(r => r.url().endsWith('/v3/graph/index-note')
    && r.request().method() === 'POST' && r.request().postDataJSON()?.mode === 'replace')
  await replaceDialog.getByRole('button', { name: '替换当前索引' }).click()
  const updated = await response
  assert.equal(updated.status(), 200)
  assert.equal((await updated.json()).doc_id, index.id)
  await page.locator('.toast').getByText('打开全文').click()
  await page.waitForURL(host.base + '/#/learn?doc=' + index.id)
  await page.locator('.cm-content').waitFor()
  await page.close()
  const tablet = (await openPage(host, 1024, 768, 'graph')).page
  await tablet.locator(canvas).waitFor()
  await btn(tablet, '设置').click()
  await assertLayout(tablet, 'tablet settings')
  await btn(tablet, '设置').click()
  await tablet.getByLabel('搜索节点').fill('梯度下降')
  await tablet.getByLabel('搜索节点').press('Enter')
  await tablet.locator('.kg-panel').getByText('深度学习讲义', { exact: true }).first().waitFor()
  await assertLayout(tablet, 'tablet detail')
  const gradient = g.nodes.find(n => n.title === '梯度下降')
  await btn(tablet, '打开全文').click()
  await tablet.waitForURL(host.base + '/#/learn?source=' + gradient.source_id + '&node=' + gradient.id)
  await tablet.locator('.workspace').waitFor()
  await tablet.close()
  assert.deepEqual(errors, [])
  assert.deepEqual(host.calls, [])
  console.log('PASS 3D hover, real context loss, double click, tablet, zero model calls / WS / errors')
}, undefined, { localOnly: true })
