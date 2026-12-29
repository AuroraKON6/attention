// Attention v1.4.1 Phase 2 flow E2E: real Uvicorn SQLite, lazy flow chunks,
// preview/editor/undo/export, persistence, corrupt fallback, Obsidian & backup roundtrips.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'
import { editEdgeLabel, editNodeLabel, flowBlocks, openFlow, overlaps, parseFlowSvg, segmentHitsBox, wait, waitUntil } from './e2e_v141_flow_helpers.mjs'
const ENV_SHOTS = process.env.V141_SCREENSHOT_DIR?.trim()
const SHOTS = ENV_SHOTS || await mkdtemp(join(tmpdir(), 'attention-v141-flow-shots-'))
const FLOW_CHUNK = /(FlowPreview|FlowEditorModal|FlowCanvas|flow-[A-Za-z0-9_-]+|xyflow|dagre)/i
async function screenshot(page, name) {
  await page.evaluate(() => document.fonts.ready); await wait(260)
  await page.screenshot({ path: join(SHOTS, name), animations: 'disabled', caret: 'hide' })
  console.log('SHOT ' + name)
}
try {
await withServer(async ({ browser, base, token, api, dir }) => {
  await mkdir(SHOTS, { recursive: true })
  const auth = { Authorization: 'Bearer ' + token }
  const flowNote = await api('/v3/documents', {
    kind: 'note', title: '请求流程图笔记', markdown: '# 请求流程图\n\n用流程图梳理一次请求与响应。\n',
  }, 'POST', 'unified')
  const otherNote = await api('/v3/documents', {
    kind: 'note', title: '另一篇笔记', markdown: '# 另一篇笔记\n\n用于验证切换文档前会 flush 流程图修改。\n',
  }, 'POST', 'unified')
  const corruptNote = await api('/v3/documents', {
    kind: 'note', title: '损坏流程图', markdown: '# 损坏流程图\n\n```attention-flow\n{"version":1,"nodes":[]}\n```\n\n下面的正文仍可编辑。\n',
  }, 'POST', 'unified')
  const bigLabel = '字'.repeat(80)
  const bigDoc = {
    version: 1, direction: 'TB', title: '边界大图',
    nodes: Array.from({ length: 180 }, (_, index) => ({ id: `n${index + 1}`, type: 'process', label: bigLabel })), edges: [],
  }
  const bigMarkdown = '# 边界大图\n\n```attention-flow\n' + JSON.stringify(bigDoc, null, 2) + '\n```\n'
  assert.ok(Buffer.byteLength(JSON.stringify(bigDoc, null, 2) + '\n', 'utf8') <= 65536)
  const bigNote = await api('/v3/documents', { kind: 'note', title: '边界大图', markdown: bigMarkdown }, 'POST', 'unified')
  const syncDoc = {
    version: 1, direction: 'LR', title: '同步测试',
    nodes: [{ id: 'n1', type: 'start_end', label: '开始' }, { id: 'n2', type: 'process', label: '处理' }],
    edges: [{ id: 'e1', from: 'n1', to: 'n2' }],
  }
  const syncMarkdown = '# 同步笔记\n\n端外原文段落。\n\n```attention-flow\n' + JSON.stringify(syncDoc, null, 2) + '\n```\n\n尾部原文。\n'
  const syncNote = await api('/v3/documents', { kind: 'note', title: '同步笔记', markdown: syncMarkdown }, 'POST', 'unified')
  const backDoc = {
    version: 1, direction: 'TB', title: '后退测试',
    nodes: [{ id: 'n1', type: 'start_end', label: '后退开始' }, { id: 'n2', type: 'process', label: '后退处理' }],
    edges: [{ id: 'e1', from: 'n1', to: 'n2', label: '初始条件' }],
  }
  const backMarkdown = '# 后退笔记\n\n```attention-flow\n' + JSON.stringify(backDoc, null, 2) + '\n```\n'
  const backNote = await api('/v3/documents', { kind: 'note', title: '后退笔记', markdown: backMarkdown }, 'POST', 'unified')
  const longEdgeLabel = '跨'.repeat(60)
  const crossDoc = {
    version: 1, direction: 'LR', title: '跨层标签',
    nodes: [
      { id: 'A', type: 'start_end', label: '起点' },
      { id: 'B', type: 'process', label: '中间节点' },
      { id: 'C', type: 'process', label: '终点' },
    ],
    edges: [
      { id: 'eAB', from: 'A', to: 'B' },
      { id: 'eBC', from: 'B', to: 'C' },
      { id: 'eAC', from: 'A', to: 'C', label: longEdgeLabel },
    ],
  }
  const crossMarkdown = '# 跨层标签\n\n```attention-flow\n' + JSON.stringify(crossDoc, null, 2) + '\n```\n'
  const crossNote = await api('/v3/documents', { kind: 'note', title: '跨层标签', markdown: crossMarkdown }, 'POST', 'unified')
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN', acceptDownloads: true })
  const page = await context.newPage()
  page.setDefaultTimeout(16000)
  const errors = []
  const consoleErrors = []
  const requests = []
  const patchPaths = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    requests.push(path)
    if (request.method() === 'PATCH') patchPaths.push(path)
  })
  await page.addInitScript(({ value }) => {
    localStorage.setItem('lumina_bearer_token', value)
    localStorage.setItem('lumina.theme', 'light')
  }, { value: token })
  const docNow = async (id) => (await fetch(base + '/v3/documents/' + id, { headers: auth })).json()
  const patchDoc = async (id, mutate) => {
    const doc = await docNow(id)
    const markdown = mutate(doc.markdown)
    const res = await fetch(base + '/v3/documents/' + id, {
      method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ base_rev: doc.rev, markdown }),
    })
    if (res.status !== 200) throw new Error('patch failed ' + res.status + ' ' + await res.text())
    return res.json()
  }
  const focusAdopt = async (docId) => {
    const trigger = async () => {
      const response = page.waitForResponse((res) =>
        new URL(res.url()).pathname === '/v3/documents/' + docId && res.request().method() === 'GET',
        { timeout: 2500 }).catch(() => null)
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      return response
    }
    let got = await trigger()
    if (!got) { await wait(5200); got = await trigger() }
    assert.ok(got, 'focus refresh must GET latest document')
    await wait(500)
  }
  // ---------- 1. Toolbar insertion -> lazy preview card (no canvas/xyflow/dagre yet) ----------
  await page.goto(base + '/#/learn?doc=' + flowNote.id, { waitUntil: 'networkidle' }); await page.locator('.cm-content').waitFor()
  await wait(300)
  assert.equal(requests.filter((path) => FLOW_CHUNK.test(path)).length, 0, 'opening a note must not load flow lazy chunks')
  await page.locator('.cm-content').click(); await page.locator('[data-flow-insert]').click()
  await page.locator('[data-testid="flow-preview"]').waitFor()
  assert.equal(await page.locator('[data-testid="flow-preview"]').getAttribute('data-flow-version'), '1')
  assert.equal(await page.locator('[data-flow-edit]').count(), 1)
  assert.equal(await page.locator('[data-testid="flow-editor"]').count(), 0)
  const previewReqs = requests.filter((path) => /FlowPreview/.test(path))
  assert.ok(previewReqs.length > 0, 'FlowPreview lazy chunk must load on preview')
  assert.equal(requests.filter((path) => /FlowEditorModal|xyflow|dagre|FlowCanvas/.test(path)).length, 0, 'canvas chunks must wait for the edit click')
  const inserted = await waitUntil(async () => {
    const doc = await docNow(flowNote.id)
    return doc.markdown.includes('```attention-flow') && doc.markdown.includes('"type": "start_end"') ? doc : false
  }, 'template insert saved')
  await page.evaluate(() => document.querySelector('[data-testid="flow-preview"]')?.scrollIntoView({ block: 'center' })); await screenshot(page, 'learn-desktop-1440.png')
  // Rail overlay visual check on the same learn page.
  await page.locator('[data-rail-toggle]').click(); await page.locator('.rail[data-rail-overlay]').waitFor()
  await screenshot(page, 'learn-overlay-1440.png'); await page.keyboard.press('Escape')
  await page.locator('.rail[data-rail-overlay]').waitFor({ state: 'detached' })
  // Today + settings screenshots for the full Phase 1/2 visual set.
  await page.evaluate(() => { location.hash = '/today' }); await page.locator('.study-page [data-today-hero]').waitFor()
  await page.locator('.activity-heatmap[data-ready="true"]').waitFor(); await screenshot(page, 'today-desktop-1440.png')
  await page.evaluate(() => { location.hash = '/settings?section=library-settings' }); await page.locator('[data-settings-card="local-data-card"]').waitFor()
  await page.locator('[data-obsidian-group]').waitFor(); await screenshot(page, 'settings-backup-1440.png')
  await page.evaluate((id) => { location.hash = '/learn?doc=' + id }, flowNote.id); await page.locator('[data-testid="flow-preview"]').waitFor()
  await page.locator('[data-flow-edit]').click()
  console.log('PASS toolbar insert, lazy FlowPreview chunk, preview card, 3 viewport screenshots')
  // ---------- 2. Fullscreen canvas: 4 node types, add/edit/delete, edges, layout, undo/redo ----------
  const dialog = page.locator('[data-testid="flow-editor"]')
  await dialog.waitFor()
  assert.equal(await dialog.getAttribute('role'), 'dialog')
  assert.equal(await dialog.getAttribute('aria-modal'), 'true')
  await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor()
  assert.ok(requests.some((path) => /FlowEditorModal/.test(path)), 'editing must lazy-load FlowEditorModal chunk')
  const nodeCount = () => page.locator('[data-testid="flow-editor"] [data-flow-node-id]').count()
  const edgeCount = () => page.locator('[data-testid="flow-editor"] [data-flow-edge-id]').count()
  assert.equal(await nodeCount(), 4)
  assert.equal(await edgeCount(), 3)
  assert.equal(await page.locator('[data-flow-undo]').isDisabled(), true)
  assert.equal(await page.locator('[data-flow-redo]').isDisabled(), true)
  const initialTypes = await page.locator('[data-testid="flow-editor"] [data-flow-node-id]').evaluateAll((els) => els.map((el) => el.getAttribute('data-node-type')))
  assert.deepEqual([...new Set(initialTypes)].sort(), ['decision', 'io', 'process', 'start_end'])
  for (const type of ['start_end', 'process', 'decision', 'io']) {
    await page.locator(`[data-flow-add-node="${type}"]`).click()
  }
  await wait(200)
  assert.equal(await nodeCount(), 8)
  assert.equal(await page.locator('[data-flow-undo]').isDisabled(), false)
  await page.locator('[data-flow-undo]').click()
  assert.equal(await nodeCount(), 7)
  assert.equal(await page.locator('[data-flow-redo]').isDisabled(), false)
  await page.locator('[data-flow-redo]').click()
  assert.equal(await nodeCount(), 8)
  // Double-click node text edit + keyboard undo/redo.
  const n2 = page.locator('[data-testid="flow-editor"] [data-flow-node-id="n2"]')
  await n2.dblclick(); await page.locator('[data-flow-node-input]').waitFor()
  await page.locator('[data-flow-node-input]').fill('发送 HTTP 请求'); await page.locator('[data-flow-node-input]').press('Enter')
  await wait(160)
  assert.match(await n2.innerText(), /发送 HTTP 请求/)
  await page.keyboard.press('Meta+z'); await wait(160)
  assert.match(await n2.innerText(), /发送请求/)
  await page.keyboard.press('Meta+Shift+z'); await wait(160)
  assert.match(await n2.innerText(), /发送 HTTP 请求/)
  // Auto layout + create a labeled connection between the newly added nodes.
  await page.locator('[data-flow-auto-layout]').click(); await wait(420)
  const srcHandle = await page.locator('[data-testid="flow-editor"] [data-flow-node-id="n5"] .react-flow__handle.source').boundingBox()
  const dstHandle = await page.locator('[data-testid="flow-editor"] [data-flow-node-id="n6"] .react-flow__handle.target').boundingBox()
  assert.ok(srcHandle && dstHandle, 'node handles must be visible for connecting')
  await page.mouse.move(srcHandle.x + srcHandle.width / 2, srcHandle.y + srcHandle.height / 2); await page.mouse.down()
  await page.mouse.move(dstHandle.x + dstHandle.width / 2, dstHandle.y + dstHandle.height / 2, { steps: 14 }); await page.mouse.up()
  await wait(260)
  assert.equal(await edgeCount(), 4, 'dragging between handles must add an edge')
  const edgeIds = await page.locator('[data-testid="flow-editor"] [data-flow-edge-id]').evaluateAll((els) => els.map((el) => el.getAttribute('data-flow-edge-id')))
  const newEdge = edgeIds.find((id) => !['e1', 'e2', 'e3'].includes(id))
  assert.ok(newEdge, 'new edge id missing')
  await page.locator(`[data-testid="flow-editor"] [data-flow-edge-id="${newEdge}"]`).click(); await page.locator('[data-flow-edge-input]').waitFor()
  await page.locator('[data-flow-edge-input]').fill('命中缓存'); await page.locator('[data-flow-edge-input]').press('Enter')
  await wait(160)
  assert.match(await page.locator(`[data-testid="flow-editor"] [data-flow-edge-id="${newEdge}"]`).innerText(), /命中缓存/)
  // Delete a selected node and undo/redo it back.
  await page.locator('[data-testid="flow-editor"] [data-flow-node-id="n8"]').click(); await page.keyboard.press('Delete')
  await wait(200)
  assert.equal(await nodeCount(), 7)
  await page.locator('[data-flow-undo]').click()
  assert.equal(await nodeCount(), 8)
  await page.locator('[data-flow-redo]').click()
  assert.equal(await nodeCount(), 7)
  await page.locator('[data-flow-undo]').click()
  assert.equal(await nodeCount(), 8)
  // TB -> LR auto layout + undo/redo direction.
  await page.locator('[data-flow-direction]').selectOption('LR'); await wait(420)
  assert.equal(await page.locator('[data-flow-direction]').inputValue(), 'LR')
  await page.locator('[data-flow-undo]').click(); await wait(160)
  assert.equal(await page.locator('[data-flow-direction]').inputValue(), 'TB')
  await page.locator('[data-flow-redo]').click(); await wait(160)
  assert.equal(await page.locator('[data-flow-direction]').inputValue(), 'LR')
  await page.locator('[data-flow-auto-layout]').click(); await wait(460)
  const dragNode = page.locator('[data-testid="flow-editor"] [data-flow-node-id="n1"]')
  const beforeDrag = await dragNode.boundingBox()
  assert.ok(beforeDrag, 'node must be visible before drag')
  await page.mouse.move(beforeDrag.x + beforeDrag.width / 2, beforeDrag.y + beforeDrag.height / 2); await page.mouse.down()
  await page.mouse.move(beforeDrag.x + beforeDrag.width / 2 + 70, beforeDrag.y + beforeDrag.height / 2 + 30, { steps: 8 }); await page.mouse.up()
  await wait(260)
  const afterDrag = await dragNode.boundingBox()
  assert.ok(afterDrag && Math.abs(afterDrag.x - beforeDrag.x) + Math.abs(afterDrag.y - beforeDrag.y) > 12, 'node drag must update position')
  await screenshot(page, 'flowchart-canvas-1440.png')
  // ---------- 3. Pure vector SVG + PNG export ----------
  const [svgDl] = await Promise.all([page.waitForEvent('download'), page.locator('[data-flow-export-svg]').click()])
  assert.match(svgDl.suggestedFilename(), /^flow-.*\.svg$/)
  const svgText = await readFile(await svgDl.path(), 'utf8')
  assert.match(svgText, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.ok(!svgText.includes('<foreignObject'), 'exported SVG must be pure vector without foreignObject')
  assert.match(svgText, /<marker /)
  assert.ok(svgText.includes('发送 HTTP 请求') && svgText.includes('命中缓存'))
  const parsed = parseFlowSvg(svgText)
  assert.ok(parsed.labels.length >= 2, 'LR labeled edges must export label plates')
  for (const label of parsed.labels) {
    assert.ok(label.x >= 0 && label.y >= 0 && label.x + label.w <= parsed.width + 0.5 && label.y + label.h <= parsed.height + 0.5,
      'label plate must not be clipped by svg viewBox: ' + JSON.stringify(label))
    for (const node of parsed.nodes) {
      assert.equal(overlaps(label, node), false, `edge label ${label.id} overlaps node ${node.id}`)
    }
    for (const other of parsed.labels) {
      if (other === label) continue
      assert.equal(overlaps(label, other), false, `edge labels ${label.id}/${other.id} overlap`)
    }
  }
  const n5box = parsed.nodes.find((node) => node.id === 'n5')
  const n6box = parsed.nodes.find((node) => node.id === 'n6')
  const labelBox = parsed.labels.find((label) => label.id === newEdge)
  assert.ok(n5box && n6box && labelBox, 'LR edge endpoints and Chinese label plate must exist')
  assert.ok(n6box.x >= n5box.x + n5box.w, 'LR layout must lay n5 before n6')
  assert.ok(n6box.x - (n5box.x + n5box.w) >= labelBox.w + 16, 'LR gap must clear the Chinese edge label plate')
  const [pngDl] = await Promise.all([page.waitForEvent('download'), page.locator('[data-flow-export-png]').click()])
  assert.match(pngDl.suggestedFilename(), /^flow-.*\.png$/)
  const png = await readFile(await pngDl.path())
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.ok(png.length > 1000, 'exported PNG must not be empty')
  console.log('PASS canvas: 4 types add/edit/delete, edge+label, TB/LR layout, undo/redo, SVG+PNG export')
  // ---------- 4. Save & close flush, focus return, reload persistence, Esc save, doc-switch flush ----------
  await page.locator('[data-flow-save-close]').click(); await dialog.waitFor({ state: 'detached' })
  assert.ok(await waitUntil(() => page.evaluate(() => Boolean(document.activeElement?.hasAttribute('data-flow-edit'))), 'focus returns to edit trigger'), 'focus must return to preview trigger')
  const saved = await waitUntil(async () => {
    const doc = await docNow(flowNote.id)
    return doc.markdown.includes('发送 HTTP 请求') && doc.markdown.includes('命中缓存') && doc.markdown.includes('"direction": "LR"') ? doc : false
  }, 'saved flow markdown')
  const block = flowBlocks(saved.markdown)[0]
  const model = JSON.parse(block)
  assert.equal(model.version, 1)
  assert.equal(model.direction, 'LR')
  assert.equal(model.nodes.length, 8)
  assert.equal(model.edges.length, 4)
  assert.equal(model.nodes.find((node) => node.id === 'n2').label, '发送 HTTP 请求')
  assert.equal(model.edges.find((edge) => edge.id === newEdge).label, '命中缓存')
  assert.ok(model.nodes.every((node) => node.pos && Number.isFinite(node.pos.x) && Number.isFinite(node.pos.y)))
  await page.locator('[data-testid="flow-preview"]').waitFor(); await page.locator('[data-flow-edit]').click()
  await dialog.waitFor(); await page.locator('[data-flow-title]').fill('请求流程图')
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' })
  const afterEsc = await waitUntil(async () => {
    const doc = await docNow(flowNote.id)
    return doc.markdown.includes('"title": "请求流程图"') ? doc : false
  }, 'Esc save title')
  assert.equal(flowBlocks(afterEsc.markdown).length, 1)
  await page.reload({ waitUntil: 'networkidle' }); await page.locator('[data-testid="flow-preview"]').waitFor()
  assert.ok((await page.locator('[data-testid="flow-preview"]').innerText()).includes('请求流程图'))
  // Switching documents while the editor is open must still persist the last edit.
  await page.locator('[data-flow-edit]').click(); await dialog.waitFor()
  await page.locator('[data-flow-add-node="process"]').click(); await wait(200)
  const beforeSwitch = JSON.parse(flowBlocks((await docNow(flowNote.id)).markdown)[0]).nodes.length
  await page.evaluate((id) => { location.hash = '/learn?doc=' + id }, otherNote.id); await page.locator('.note-title-input').waitFor()
  await waitUntil(async () => {
    if (await dialog.count()) return false
    const latest = await docNow(flowNote.id)
    const blocks = flowBlocks(latest.markdown)
    return blocks.length === 1 && JSON.parse(blocks[0]).nodes.length === beforeSwitch + 1
  }, 'doc-switch flush')
  console.log('PASS save/Esc/doc-switch flush persistence, title, preview reload')
  // ---------- 4b. Unfocused node/edge input drafts flush before note/route switches ----------
  await page.goto(base + '/#/learn?doc=' + flowNote.id, { waitUntil: 'networkidle' }); await page.locator('[data-testid="flow-preview"]').waitFor()
  await page.locator('[data-flow-edit]').click(); await dialog.waitFor()
  await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor(); await wait(300)
  const n2b = page.locator('[data-testid="flow-editor"] [data-flow-node-id="n2"]')
  await n2b.dblclick(); await page.locator('[data-flow-node-input]').waitFor()
  await page.locator('[data-flow-node-input]').fill('未失焦节点新名')
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-flow-node-input')), true)
  const otherRow = page.locator('.v8-notes .tree-row').filter({ hasText: '另一篇笔记' }).locator('.tree-main').first()
  await otherRow.evaluate((el) => el.click()); await page.waitForFunction(() => document.querySelector('.note-title-input')?.value === '另一篇笔记')
  await dialog.waitFor({ state: 'detached' })
  const nodeDocs = await waitUntil(async () => {
    const doc = await docNow(flowNote.id)
    return doc.markdown.includes('未失焦节点新名') ? doc : false
  }, 'unfocused node label persisted before note switch')
  assert.ok(nodeDocs.markdown.includes('未失焦节点新名'))
  await page.reload({ waitUntil: 'networkidle' }); await page.locator('.note-title-input').waitFor()
  await page.goto(base + '/#/learn?doc=' + flowNote.id, { waitUntil: 'networkidle' }); await page.locator('[data-testid="flow-preview"]').waitFor()
  await page.locator('[data-flow-edit]').click(); await dialog.waitFor()
  await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor()
  assert.match(await page.locator('[data-testid="flow-editor"] [data-flow-node-id="n2"]').innerText(), /未失焦节点新名/)
  const edgeLoc = page.locator(`[data-testid="flow-editor"] [data-flow-edge-id="${newEdge}"]`)
  await edgeLoc.click(); await page.locator('[data-flow-edge-input]').waitFor()
  await page.locator('[data-flow-edge-input]').fill('未失焦边条件')
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-flow-edge-input')), true)
  await page.locator('.rail-item[aria-label^="今日"]').evaluate((el) => el.click()); await page.locator('.study-page [data-today-hero]').waitFor()
  await dialog.waitFor({ state: 'detached' })
  const edgeDocs = await waitUntil(async () => {
    const doc = await docNow(flowNote.id)
    return doc.markdown.includes('未失焦边条件') ? doc : false
  }, 'unfocused edge label persisted before route switch')
  assert.ok(edgeDocs.markdown.includes('未失焦边条件'))
  await page.reload({ waitUntil: 'networkidle' }); await page.locator('.study-page [data-today-hero]').waitFor()
  await page.goto(base + '/#/learn?doc=' + flowNote.id, { waitUntil: 'networkidle' }); await page.locator('[data-testid="flow-preview"]').waitFor()
  await page.locator('[data-flow-edit]').click(); await dialog.waitFor()
  await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor()
  assert.match(await page.locator(`[data-testid="flow-editor"] [data-flow-edge-id="${newEdge}"]`).innerText(), /未失焦边条件/)
  await page.locator('[data-flow-close]').click(); await dialog.waitFor({ state: 'detached' })
  console.log('PASS unfocused node/edge input drafts flush and persist across note/route switches')
  // ---------- 5. Corrupt JSON fallback stays editable with zero errors ----------
  await page.goto(base + '/#/learn?doc=' + corruptNote.id, { waitUntil: 'networkidle' }); await page.locator('.cm-content').waitFor()
  await page.locator('pre[data-flow-fallback]').waitFor(); await page.locator('[data-flow-error]').waitFor()
  assert.equal((await page.locator('[data-flow-error]').innerText()).trim(), '流程图数据无法解析，已按代码块显示')
  assert.equal(await page.locator('[data-flow-edit]').count(), 0)
  assert.ok((await page.locator('pre[data-flow-fallback]').innerText()).includes('"version":1'))
  await page.locator('pre[data-flow-fallback]').click(); await page.keyboard.type(' 手动编辑')
  await wait(250)
  assert.match(await page.locator('.cm-content').innerText(), /手动编辑/)
  await waitUntil(async () => (await docNow(corruptNote.id)).markdown.includes('手动编辑'), 'corrupt block manual edit saved')
  await page.reload({ waitUntil: 'networkidle' }); await page.locator('.cm-content').waitFor()
  await page.locator('[data-flow-error]').waitFor()
  assert.ok((await page.locator('pre[data-flow-fallback]').innerText()).includes('手动编辑'))
  assert.equal(await page.locator('[data-flow-edit]').count(), 0)
  console.log('PASS corrupt JSON fallback pre + status text, no edit button, raw source remains editable')
  // ---------- 5b. 180 nodes x 80 CJK label byte-budget boundary ----------
  await page.goto(base + '/#/learn?doc=' + bigNote.id, { waitUntil: 'networkidle' }); await page.locator('.cm-content').waitFor()
  await page.locator('[data-testid="flow-preview"]').waitFor({ timeout: 20000 }); await page.locator('[data-flow-edit]').click()
  const bigDialog = page.locator('[data-testid="flow-editor"]')
  await bigDialog.waitFor(); await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor()
  assert.equal(await page.locator('[data-testid="flow-editor"] [data-flow-node-id]').count(), 180)
  const bigBefore = (await docNow(bigNote.id)).markdown
  await page.locator('[data-flow-auto-layout]').click(); await page.locator('.toast').filter({ hasText: /64 KiB/ }).waitFor()
  await wait(200)
  const dragInfo = await page.evaluate(() => {
    const canvas = document.querySelector('[data-flow-canvas]')?.getBoundingClientRect()
    if (!canvas) return null
    for (const el of document.querySelectorAll('[data-testid="flow-editor"] [data-flow-node-id]')) {
      const rect = el.getBoundingClientRect()
      if (rect.width >= 4 && rect.left >= canvas.left + 2 && rect.right <= canvas.right - 2 &&
          rect.top >= canvas.top + 2 && rect.bottom <= canvas.bottom - 2) {
        return { id: el.getAttribute('data-flow-node-id'), x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, left: rect.left, top: rect.top }
      }
    }
    return null
  })
  assert.ok(dragInfo, 'a visible node is needed for over-limit drag test')
  await page.mouse.move(dragInfo.x, dragInfo.y); await page.mouse.down()
  await page.mouse.move(dragInfo.x + 30, dragInfo.y + 18, { steps: 8 }); await page.mouse.up()
  await wait(350)
  const draggedBox = await page.locator(`[data-testid="flow-editor"] [data-flow-node-id="${dragInfo.id}"]`).boundingBox()
  assert.ok(draggedBox && Math.abs(draggedBox.x - dragInfo.left) < 2 && Math.abs(draggedBox.y - dragInfo.top) < 2,
    'over-limit drag must roll the canvas node back to the last valid position')
  await page.locator('[data-flow-save-close]').click(); await bigDialog.waitFor({ state: 'detached' })
  await wait(400)
  const bigAfterReject = (await docNow(bigNote.id)).markdown
  assert.equal(bigAfterReject, bigBefore, 'over-limit auto layout must never write into the note')
  assert.ok(!bigAfterReject.includes('"pos"'))
  await page.reload({ waitUntil: 'networkidle' }); await page.locator('[data-testid="flow-preview"]').waitFor({ timeout: 20000 })
  await page.locator('[data-flow-edit]').click(); await bigDialog.waitFor()
  await page.locator('[data-flow-title]').fill('边界安全保存'); await page.locator('[data-flow-save-close]').click()
  await bigDialog.waitFor({ state: 'detached' })
  const bigSaved = await waitUntil(async () => {
    const doc = await docNow(bigNote.id)
    return doc.markdown.includes('边界安全保存') ? doc : false
  }, 'legal big flow save')
  const bigBlock = flowBlocks(bigSaved.markdown)[0]
  assert.ok(Buffer.byteLength(bigBlock, 'utf8') <= 65536)
  await page.reload({ waitUntil: 'networkidle' }); await page.locator('[data-testid="flow-preview"]').waitFor({ timeout: 20000 })
  await page.locator('[data-flow-edit]').click(); await bigDialog.waitFor()
  await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor()
  assert.equal(await page.locator('[data-flow-title]').inputValue(), '边界安全保存')
  assert.equal(await page.locator('[data-testid="flow-editor"] [data-flow-node-id]').count(), 180)
  await page.locator('[data-flow-close]').click(); await bigDialog.waitFor({ state: 'detached' })
  console.log('PASS 180x80 CJK flow rejects >64KiB layout, keeps prior valid graph and reopens after legal save')
  // ---------- 5c. Cross-device refresh adopts rev2 then flow save keeps outside text; block conflict stays safe ----------
  const syncDialog = page.locator('[data-testid="flow-editor"]')
  await openFlow(page, base, syncNote.id, syncDialog)
  const ext1 = await patchDoc(syncNote.id, (md) => md + '\n另一端新增正文。\n')
  assert.equal(ext1.rev, 2)
  await focusAdopt(syncNote.id); await editNodeLabel(page, 'n2', '同步后修改处理')
  await wait(200); await page.locator('[data-flow-save-close]').click()
  await syncDialog.waitFor({ state: 'detached' })
  const mergedDoc = await waitUntil(async () => {
    const doc = await docNow(syncNote.id)
    return doc.markdown.includes('另一端新增正文') && doc.markdown.includes('同步后修改处理') && doc.rev === 3 ? doc : false
  }, 'rev3 keeps external text and flow edit')
  assert.ok(mergedDoc.markdown.includes('端外原文段落') && mergedDoc.markdown.includes('尾部原文'))
  await openFlow(page, base, syncNote.id, syncDialog)
  const ext2 = await patchDoc(syncNote.id, (md) => md.replace('"label": "开始"', '"label": "他端开始"'))
  assert.equal(ext2.rev, 4)
  assert.ok(ext2.markdown.includes('他端开始'))
  await focusAdopt(syncNote.id); await editNodeLabel(page, 'n2', '冲突本地修改')
  await page.locator('.toast').filter({ hasText: /其他设备修改|停止写回|覆盖/ }).waitFor(); await page.locator('[data-flow-save-close]').click()
  await syncDialog.waitFor({ state: 'detached' }); await wait(400)
  const conflictDoc = await docNow(syncNote.id)
  assert.equal(conflictDoc.rev, 4, 'block conflict must not write over external revision')
  assert.ok(conflictDoc.markdown.includes('他端开始') && !conflictDoc.markdown.includes('冲突本地修改'))
  console.log('PASS cross-device rev2 merge keeps outside edits; block conflict reports and never overwrites')
  // ---------- 5d. Browser back while node/edge inputs are focused still persists drafts ----------
  const backDialog = page.locator('[data-testid="flow-editor"]')
  await page.goto(base + '/#/today', { waitUntil: 'networkidle' }); await page.locator('.study-page [data-today-hero]').waitFor()
  await page.evaluate((id) => { location.hash = '/learn?doc=' + id }, backNote.id); await page.locator('[data-testid="flow-preview"]').waitFor()
  await page.locator('[data-flow-edit]').click(); await backDialog.waitFor()
  await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor(); await page.locator('[data-testid="flow-editor"] [data-flow-node-id="n2"]').dblclick()
  await page.locator('[data-flow-node-input]').waitFor(); await page.locator('[data-flow-node-input]').fill('后退节点修改')
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-flow-node-input')), true)
  await page.goBack(); await page.locator('.study-page [data-today-hero]').waitFor()
  await waitUntil(async () => (await docNow(backNote.id)).markdown.includes('后退节点修改') || false, 'goBack node draft saved')
  await backDialog.waitFor({ state: 'detached' }); await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.study-page [data-today-hero]').waitFor(); await page.evaluate((id) => { location.hash = '/learn?doc=' + id }, backNote.id)
  await page.locator('[data-testid="flow-preview"]').waitFor(); await page.locator('[data-flow-edit]').click()
  await backDialog.waitFor(); await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor()
  assert.match(await page.locator('[data-testid="flow-editor"] [data-flow-node-id="n2"]').innerText(), /后退节点修改/)
  await editEdgeLabel(page, 'e1', '后退边条件')
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-flow-edge-input')), true)
  await page.goBack(); await page.locator('.study-page [data-today-hero]').waitFor()
  await waitUntil(async () => (await docNow(backNote.id)).markdown.includes('后退边条件') || false, 'goBack edge draft saved'); await backDialog.waitFor({ state: 'detached' })
  await page.reload({ waitUntil: 'networkidle' }); await page.locator('.study-page [data-today-hero]').waitFor()
  await page.evaluate((id) => { location.hash = '/learn?doc=' + id }, backNote.id); await page.locator('[data-testid="flow-preview"]').waitFor()
  await page.locator('[data-flow-edit]').click(); await backDialog.waitFor()
  await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor()
  assert.match(await page.locator('[data-testid="flow-editor"] [data-flow-edge-id="e1"]').innerText(), /后退边条件/)
  await page.locator('[data-flow-close]').click(); await backDialog.waitFor({ state: 'detached' })
  console.log('PASS browser goBack persists focused node and edge input drafts via live refs')
  // ---------- 5e. LR cross-rank edge label avoids node B and keeps all 60 CJK chars ----------
  const crossDialog = page.locator('[data-testid="flow-editor"]')
  await openFlow(page, base, crossNote.id, crossDialog); await page.locator('[data-flow-auto-layout]').click()
  await wait(500)
  const canvasLabel = await page.evaluate(() => {
    const label = document.querySelector('[data-testid="flow-editor"] [data-flow-edge-id="eAC"]')
    const nodeB = document.querySelector('[data-testid="flow-editor"] [data-flow-node-id="B"]')
    if (!label || !nodeB) return null
    const a = label.getBoundingClientRect(); const b = nodeB.getBoundingClientRect()
    const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
    const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
    return { area: ix * iy, text: label.innerText.replace(/\s+/g, '') }
  })
  assert.ok(canvasLabel, 'cross edge label and node B must render')
  assert.equal(canvasLabel.area, 0, 'canvas LR cross label must not overlap node B')
  assert.equal(canvasLabel.text, longEdgeLabel)
  const [crossDl] = await Promise.all([page.waitForEvent('download'), page.locator('[data-flow-export-svg]').click()])
  const crossSvg = await readFile(await crossDl.path(), 'utf8')
  const crossParsed = parseFlowSvg(crossSvg)
  const crossNodeB = crossParsed.nodes.find((node) => node.id === 'B')
  const crossLabelBox = crossParsed.labels.find((label) => label.id === 'eAC')
  assert.ok(crossNodeB && crossLabelBox, 'SVG must contain node B and cross edge label plate')
  const crossIx = Math.max(0, Math.min(crossLabelBox.x + crossLabelBox.w, crossNodeB.x + crossNodeB.w) - Math.max(crossLabelBox.x, crossNodeB.x))
  const crossIy = Math.max(0, Math.min(crossLabelBox.y + crossLabelBox.h, crossNodeB.y + crossNodeB.h) - Math.max(crossLabelBox.y, crossNodeB.y))
  assert.equal(crossIx * crossIy, 0, 'SVG edge label plate must have zero intersection with node B')
  const crossPath = crossSvg.match(/<path data-flow-edge-id="eAC" d="([^"]+)"/)?.[1] ?? ''
  assert.ok(crossPath, 'cross edge path must exist')
  const pathPoints = [...crossPath.matchAll(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }))
  for (let i = 1; i < pathPoints.length; i++) {
    assert.equal(segmentHitsBox(pathPoints[i - 1], pathPoints[i], crossNodeB), false, 'cross edge path must not cross node B')
  }
  const crossLabelGroup = crossSvg.match(/<g data-flow-edge-label="eAC">([\s\S]*?)<\/g>/)?.[1] ?? ''
  const tspans = [...crossLabelGroup.matchAll(/<tspan[^>]*>(.*?)<\/tspan>/g)].map((m) => m[1])
  assert.equal(tspans.join(''), longEdgeLabel)
  assert.equal(Array.from(tspans.join('')).length, 60)
  await page.locator('[data-flow-close]').click(); await crossDialog.waitFor({ state: 'detached' })
  console.log('PASS LR A->B->C with A->C 60-CJK label: zero overlap with B and full 60-char text')
  // ---------- 5f. Auto-saved flow adopts rev3 then direct close sends 0 extra PATCH ----------
  const autoDoc = { version: 1, direction: 'LR', title: '自动保存关闭', nodes: [{ id: 'n1', type: 'start_end', label: '自动开始' }, { id: 'n2', type: 'process', label: '自动处理' }], edges: [{ id: 'e1', from: 'n1', to: 'n2' }] }
  const autoNote = await api('/v3/documents', { kind: 'note', title: '自动保存关闭', markdown: '# 自动保存关闭\n\n```attention-flow\n' + JSON.stringify(autoDoc, null, 2) + '\n```\n' }, 'POST', 'unified')
  const autoDialog = page.locator('[data-testid="flow-editor"]')
  await openFlow(page, base, autoNote.id, autoDialog)
  await editNodeLabel(page, 'n2', '自动保存修改')
  await waitUntil(async () => { const doc = await docNow(autoNote.id); return doc.rev === 2 && doc.markdown.includes('自动保存修改') ? doc : false }, 'autosave rev2')
  const autoPatches = patchPaths.filter((path) => path === '/v3/documents/' + autoNote.id).length
  assert.ok(autoPatches >= 1, 'local flow edit must auto-save to rev2')
  const autoExt = await patchDoc(autoNote.id, (md) => md + '\n他端 rev3 正文。\n')
  assert.equal(autoExt.rev, 3)
  await focusAdopt(autoNote.id)
  await page.locator('[data-flow-save-close]').click(); await autoDialog.waitFor({ state: 'detached' }); await wait(500)
  assert.equal(patchPaths.filter((path) => path === '/v3/documents/' + autoNote.id).length, autoPatches, 'close after refresh must send 0 extra PATCH')
  const autoFinal = await docNow(autoNote.id)
  assert.equal(autoFinal.rev, 3)
  assert.equal(autoFinal.markdown, autoExt.markdown, 'rev3 external content and local edit must remain intact')
  assert.ok(autoFinal.markdown.includes('他端 rev3 正文') && autoFinal.markdown.includes('自动保存修改'))
  console.log('PASS auto-saved flow adopts rev3 and closes with 0 extra PATCH, preserving external content')
  // ---------- 5g. Identical twin flow blocks: external first-block edit stops local write with 0 PATCH ----------
  const twinJson = JSON.stringify({ version: 1, direction: 'LR', title: '双块', nodes: [{ id: 'n1', type: 'start_end', label: '双开始' }, { id: 'n2', type: 'process', label: '双处理' }], edges: [{ id: 'e1', from: 'n1', to: 'n2' }] }, null, 2)
  const twinFence = '```attention-flow\n' + twinJson + '\n```\n'
  const twinNote = await api('/v3/documents', { kind: 'note', title: '双块笔记', markdown: '# 双块笔记\n\n' + twinFence + '\n' + twinFence }, 'POST', 'unified')
  const twinDialog = page.locator('[data-testid="flow-editor"]')
  await page.goto(base + '/#/learn?doc=' + twinNote.id, { waitUntil: 'networkidle' })
  await waitUntil(async () => (await page.locator('[data-testid="flow-preview"]').count()) === 2, 'twin flow blocks render')
  await page.locator('[data-flow-edit]').first().click(); await twinDialog.waitFor()
  await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor()
  const twinExt = await patchDoc(twinNote.id, (md) => md.replace('"label": "双开始"', '"label": "他端双开始"'))
  assert.equal(twinExt.rev, 2)
  await focusAdopt(twinNote.id)
  await editNodeLabel(page, 'n2', '冲突写入')
  await page.locator('.toast').filter({ hasText: /其他设备修改|停止写回|覆盖/ }).waitFor()
  await page.locator('[data-flow-save-close]').click(); await twinDialog.waitFor({ state: 'detached' }); await wait(500)
  assert.equal(patchPaths.filter((path) => path === '/v3/documents/' + twinNote.id).length, 0, 'twin conflict must send 0 PATCH')
  const twinFinal = await docNow(twinNote.id)
  assert.equal(twinFinal.rev, 2)
  assert.equal(twinFinal.markdown, twinExt.markdown, 'external first-block edit must remain intact')
  const twinBlocks = flowBlocks(twinFinal.markdown)
  assert.equal(twinBlocks.length, 2)
  assert.ok(twinBlocks[0].includes('他端双开始') && !twinBlocks[0].includes('冲突写入'))
  assert.equal(twinBlocks[1], twinJson, 'second twin block must stay verbatim')
  console.log('PASS identical twin blocks conflict stops write with 0 PATCH and second block unchanged')
  // ---------- 6. Obsidian ZIP and full backup roundtrips keep the attention-flow block ----------
  const obsRes = await fetch(base + '/v3/notes/obsidian/export-zip', { headers: auth })
  assert.equal(obsRes.status, 200)
  const obsZip = Buffer.from(await obsRes.arrayBuffer())
  const entries = unzipSync(new Uint8Array(obsZip))
  const exported = Object.entries(entries).filter(([name]) => name.endsWith('.md')).map(([, data]) => strFromU8(data))
  const exportedFlow = exported.find((text) => text.includes('```attention-flow') && text.includes('未失焦节点新名'))
  assert.ok(exportedFlow, 'Obsidian ZIP must include the flow note markdown')
  assert.ok(exportedFlow.includes('未失焦节点新名') && exportedFlow.includes('未失焦边条件') && exportedFlow.includes('"direction": "LR"'))
  const latestFlowDoc = await docNow(flowNote.id)
  const deleted = await fetch(base + '/v3/documents/' + flowNote.id + '?base_rev=' + latestFlowDoc.rev, { method: 'DELETE', headers: auth })
  assert.equal(deleted.status, 204)
  const form = new FormData()
  form.append('file', new Blob([obsZip], { type: 'application/zip' }), 'roundtrip.zip')
  const impRes = await fetch(base + '/v3/notes/obsidian/import-zip?dry_run=0', { method: 'POST', headers: auth, body: form })
  assert.equal(impRes.status, 200, await impRes.clone().text())
  const imported = await impRes.json()
  assert.ok(imported.created_doc_ids?.length >= 1 || imported.counts?.create >= 1, 'Obsidian import must create the deleted flow note')
  const allDocs = (await (await fetch(base + '/v3/documents?limit=100', { headers: auth })).json()).items
  const restoredMeta = allDocs.find((doc) => doc.title === '请求流程图笔记')
  assert.ok(restoredMeta, 'imported flow note must exist')
  const restoredDoc = await docNow(restoredMeta.id)
  const restoredBlock = flowBlocks(restoredDoc.markdown)[0]
  assert.ok(restoredBlock, 'Obsidian roundtrip must preserve the attention-flow fence')
  assert.equal(JSON.parse(restoredBlock).direction, 'LR')
  assert.ok(restoredBlock.includes('未失焦节点新名') && restoredBlock.includes('未失焦边条件') && restoredBlock.includes('命中缓存'))
  const dbPath = join(dir, 'empty.sqlite')
  const library = join(dir, 'library')
  const bundle = join(dir, 'flow-backup-' + Date.now())
  const restored = join(dir, 'flow-restore-' + Date.now())
  const backupScript = String.raw`
import json, pathlib, sqlite3, sys
from scripts import backup_restore_v3 as b
db, lib, bundle, restored, title = sys.argv[1:6]
pathlib.Path(lib).mkdir(parents=True, exist_ok=True)
b.backup(db, lib, bundle)
b.restore(bundle, restored)
conn = sqlite3.connect(pathlib.Path(restored) / 'lumina.sqlite3')
rows = conn.execute("SELECT markdown FROM documents WHERE title=?", (title,)).fetchall()
print(json.dumps([r[0] for r in rows], ensure_ascii=False))
`
  const backed = JSON.parse(execFileSync(join(root, '.venv/bin/python'), ['-c', backupScript, dbPath, library, bundle, restored, '请求流程图笔记'], { cwd: root, encoding: 'utf8' }))
  const backedFlow = backed.find((text) => text.includes('```attention-flow'))
  assert.ok(backedFlow, 'full backup restore must preserve attention-flow markdown')
  assert.ok(backedFlow.includes('未失焦节点新名') && backedFlow.includes('未失焦边条件') && backedFlow.includes('"direction": "LR"'))
  console.log('PASS Obsidian ZIP export/import and full backup restore preserve attention-flow blocks')
  assert.deepEqual(errors, [], 'pageerror: ' + errors.join(' | '))
  assert.deepEqual(consoleErrors, [], 'console error: ' + consoleErrors.join(' | '))
  await context.close()
  console.log('PASS V141_FLOW_E2E_OK with 0 pageerror and 0 console errors')
}, undefined, { localOnly: true })
} finally {
  if (!ENV_SHOTS) await rm(SHOTS, { recursive: true, force: true })
}
