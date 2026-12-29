// Wave 2 real-server integration E2E: live Uvicorn + real JWT + real web/dist + real Chrome.
// Exercises real Studio jobs, work polling, PATCH config/outline, render, PPTX/HTML exports,
// real /me quota meter, real Studio mindmap and note mindmap collapse/expand without insight.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launchChrome, rootDir, watch } from './e2e_v12_cold.mjs'

const wave2Dir = process.env.V12_WAVE2_DIR || join(rootDir, '.orch/runs/run-attention-v12-wave2')
const shots = join(wave2Dir, 'screenshots')
const downloads = join(wave2Dir, 'downloads')
const pathOf = (url) => new URL(url).pathname

async function api(base, token, path, { method = 'GET', body } = {}) {
  const res = await fetch(base.replace(/\/+$/, '') + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`)
  return data
}

async function ensureNote(base, token, title, markdown) {
  const list = await api(base, token, '/v3/documents')
  const hit = list.items?.find((d) => d.kind === 'note' && d.parent_id == null && d.title === title)
  if (hit) return hit
  return api(base, token, '/v3/documents', { method: 'POST', body: { kind: 'note', title, markdown } })
}

const NOTES = {
  db: ['数据库系统原理笔记', [
    '# 数据库系统原理笔记', '',
    '数据库把读写一行拆成页、索引与日志三条线索，B+ 树让范围查询顺序读取叶子节点。', '',
    '## 页与缓冲池', '', '页是磁盘与内存之间的搬运单位，缓冲池命中时无需访问磁盘，I/O 成本大幅下降。', '',
    '## 索引与执行计划', '', '选择性与最左前缀决定索引能否命中，覆盖索引可以避免回表，范围查询依赖有序叶子链表。', '',
  ].join('\n')],
  http: ['HTTP 与推理笔记', [
    '# HTTP 与推理笔记', '',
    '一次 HTTP 请求的往返时延由连接握手、传输与排队组成，复用连接可以减少一次握手。', '',
    '## 持久连接', '', '持久连接让多个请求共用同一条 TCP 连接，降低了建立连接的时间成本。', '',
  ].join('\n')],
  trans: ['事务与隔离讲义', [
    '# 事务与隔离讲义', '',
    '事务的 ACID 中 A 代表原子性，隔离级别控制并发事务之间的可见性。', '',
    '## MVCC 快照读', '', 'MVCC 通过 undo 版本链与 Read View 让读写互不阻塞，快照读读取可见的旧版本。', '',
  ].join('\n')],
  opt: ['查询优化清单', [
    '# 查询优化清单', '',
    '优化前先看执行计划与实际行数，核对统计信息，再决定索引与 SQL 改写。', '',
    '## 上线检查', '', '上线前用真实数据量回放慢查询日志，持续观察统计信息与锁等待。', '',
  ].join('\n')],
  ml: ['深度学习笔记', [
    '# 深度学习笔记', '',
    '这份笔记梳理梯度下降与反向传播的核心直觉。', '',
    '## 梯度下降', '', '梯度下降沿负梯度方向迭代更新参数，步长由学习率决定。', '',
    '### 学习率', '', '学习率过大会震荡，过小会让收敛变得缓慢。', '',
    '## 反向传播', '', '反向传播利用链式法则从输出层逐层回传误差。', '',
  ].join('\n')],
}

async function shot(page, name) {
  await page.evaluate(() => document.fonts.ready)
  if (await page.locator('.toast').count()) {
    await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 4500 }).catch(() => {})
  }
  await page.waitForTimeout(100)
  await page.screenshot({ path: join(shots, name), type: 'png', animations: 'disabled' })
}

async function downloadBy(page, action, filename) {
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), action()])
  const dest = join(downloads, filename)
  await dl.saveAs(dest)
  return { suggested: dl.suggestedFilename(), dest }
}

function checkPptx(file, expectedTitle) {
  const py = join(rootDir, '.venv/bin/python')
  const script = String.raw`
import sys, zipfile, xml.etree.ElementTree as ET
path, expected = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(path) as z:
    names = z.namelist()
    assert names and all('..' not in n and not n.startswith('/') for n in names), names
    assert '[Content_Types].xml' in names and 'ppt/slides/slide1.xml' in names
    assert 'ppt/notesSlides/notesSlide1.xml' in names
    ct = ET.fromstring(z.read('[Content_Types].xml'))
    parts = {o.get('PartName', '') for o in ct}
    assert any('/ppt/slides/slide1.xml' in p for p in parts), parts
    assert any('/ppt/notesSlides/notesSlide1.xml' in p for p in parts), parts
    ns = {'p': 'http://schemas.openxmlformats.org/presentationml/2006/main',
          'a': 'http://schemas.openxmlformats.org/drawingml/2006/main'}
    slide = ET.fromstring(z.read('ppt/slides/slide1.xml'))
    shapes = slide.findall('.//p:sp', ns)
    assert len(shapes) >= 2, 'native p:sp shapes missing'
    texts = [''.join(t.text or '' for t in sp.findall('.//a:t', ns)) for sp in shapes]
    joined = '\n'.join(texts)
    assert expected in joined, ('expected editable title not found', expected, joined[:200])
    assert '配图' not in joined and 'visual_note' not in joined
    notes = ET.fromstring(z.read('ppt/notesSlides/notesSlide1.xml'))
    note_text = ''.join(t.text or '' for t in notes.findall('.//a:t', ns)).strip()
    assert note_text, 'notesSlide1 must contain speaker note text'
    media = [n for n in names if n.startswith('ppt/media/')]
    print('PPTX_OK shapes=%d notes=%d media=%d bytes=%d' % (len(shapes), len(note_text), len(media), len(open(path, 'rb').read())))
`
  const out = execFileSync(py, ['-c', script, file, expectedTitle], { encoding: 'utf8' }).trim()
  assert.match(out, /^PPTX_OK /, 'pptx python verification failed: ' + out)
  return out
}

export async function runRealServerSmoke(base, token) {
  assert.ok(base, '--real-server requires a URL')
  assert.ok(token, '--real-server requires --token <real JWT>')
  base = base.replace(/\/+$/, '')
  await mkdir(shots, { recursive: true })
  await mkdir(downloads, { recursive: true })

  const seeded = {}
  for (const [key, [title, markdown]] of Object.entries(NOTES)) seeded[key] = await ensureNote(base, token, title, markdown)
  const me0 = await api(base, token, '/me')
  for (const key of ['plan', 'plan_until', 'storage_bytes', 'storage_limit_bytes', 'ai_used', 'ai_limit', 'ai_day', 'ai_unlimited']) {
    assert.ok(key in me0, '/me missing benefits field ' + key)
  }
  const expectedSourceCount = 5

  const browser = await launchChrome()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: 'dark' })
  await context.addInitScript((t) => {
    try { localStorage.setItem('lumina_bearer_token', t); localStorage.setItem('lumina.theme', 'dark') } catch { /* opaque */ }
  }, token)
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  const app = watch(page)
  const responses = []
  page.on('response', (res) => {
    if (!res.url().startsWith(base)) return
    const headers = res.headers()
    responses.push({
      method: res.request().method(), path: pathOf(res.url()), status: res.status(),
      contentType: headers['content-type'] || '', disposition: headers['content-disposition'] || '',
      cacheControl: headers['cache-control'] || '',
    })
  })
  const count = (method, re) => responses.filter((r) => r.method === method && re.test(r.path)).length
  const insightRequests = () => count('POST', /^\/v3\/graph\/insight$/)

  async function openStudio() {
    const toggle = page.getByRole('button', { name: 'Studio 创作台', exact: true })
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
    await page.locator('.studio-dock').waitFor()
    const gridTab = page.getByRole('group', { name: 'Studio 分区' }).getByRole('button', { name: '创作台', exact: true })
    if (await gridTab.count()) await gridTab.click()
    await page.locator('.studio-side.is-on').waitFor()
  }
  const tile = (name) => page.locator('.studio-grid').getByRole('button', { name, exact: true })
  async function openTile(name, kind) {
    await openStudio()
    await tile(name).click()
    await page.locator(`.sc-dialog[data-kind="${kind}"]`).waitFor()
  }
  async function closeModal() {
    await page.keyboard.press('Escape')
    await page.locator('.sc-dialog').waitFor({ state: 'hidden' })
  }
  async function pickAllSources() {
    const pill = page.locator('.sc-source-field .sc-select-pill').first()
    await pill.waitFor()
    const label = (await pill.getAttribute('aria-label')) || ''
    if (label.includes(`已选 ${expectedSourceCount} 份`)) return
    await pill.click()
    const panel = page.locator('.sc-source-panel')
    await panel.waitFor()
    await page.waitForFunction(() => !document.querySelector('.sc-source-list .sc-muted'))
    const all = panel.getByRole('button', { name: '全选当前结果', exact: true })
    assert.equal(await all.isEnabled(), true, 'source picker must have selectable sources')
    await all.click()
    assert.equal(((await pill.getAttribute('aria-label')) || '').includes(`已选 ${expectedSourceCount} 份`), true, await pill.getAttribute('aria-label'))
    await panel.getByRole('button', { name: '关闭来源选择', exact: true }).click()
    await panel.waitFor({ state: 'hidden' })
  }
  async function waitModalClosed() { await page.locator('.sc-dialog').waitFor({ state: 'hidden', timeout: 15000 }) }
  async function closeViewer() { await page.keyboard.press('Escape'); await page.locator('.studio-sheet').waitFor({ state: 'hidden' }) }
  async function waitJobResponse(status, action) {
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && pathOf(r.url()) === '/v3/studio/jobs', { timeout: 15000 }),
      action(),
    ])
    assert.equal(res.status(), status, 'POST /v3/studio/jobs status')
    return { res, body: await res.json() }
  }

  try {
    // ---------- 0. Real boot, source list, 10 tiles ----------
    await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
    await page.locator('.workspace').waitFor()
    await openStudio()
    assert.equal(await page.locator('.studio-tile strong').allTextContents().then((a) => a.join('|')),
      '音频概览|演示文稿|视频概览|思维导图|报告|闪卡|测验|信息图|网站|漫画')
    assert.ok(count('GET', /^\/me$/) >= 1, 'real app must call /me')

    // ---------- 1. Real draft + PATCH /config + draft render + usage footer ----------
    await openTile('演示文稿', 'slides')
    await pickAllSources()
    const expectedEstimate = 1
    const expectedRemaining = Math.max(0, me0.ai_limit - me0.ai_used - expectedEstimate)
    if (me0.ai_unlimited) await page.locator('.sc-unlimited').waitFor()
    else await page.getByText(`已用 ${me0.ai_used} · 估算 ${expectedEstimate} · 剩余 ${expectedRemaining}`).waitFor()
    assert.match(await page.locator('.sc-meter[role="progressbar"]').getAttribute('aria-valuetext'), /本次估算 1/)
    const draftInstruction = '用慢查询排查主线整理索引与事务'
    await page.getByLabel('请描述您要创建的演示文稿', { exact: true }).fill(draftInstruction)
    const draftJob = await waitJobResponse(201, () => page.getByRole('button', { name: '稍后生成', exact: true }).click())
    assert.equal(draftJob.res.request().postDataJSON().mode, 'draft')
    assert.equal(draftJob.body.status, 'draft')
    assert.equal(draftJob.body.config_json.page_count, 8)
    assert.equal(draftJob.body.config_json.instruction, draftInstruction)
    const draftId = draftJob.body.id
    await waitModalClosed()
    await page.locator('.studio-hist-open').first().waitFor()
    await page.getByText('草稿', { exact: true }).first().waitFor()
    await page.getByRole('button', { name: /^继续配置草稿/ }).click()
    await page.locator('.sc-dialog[data-draft="true"]').waitFor()
    await page.locator('.sc-draft-note').getByText(/正在继续编辑草稿/).waitFor()
    assert.equal(await page.getByLabel('页数', { exact: true }).inputValue(), '8')
    assert.equal(await page.getByLabel('请描述您要创建的演示文稿', { exact: true }).inputValue(), draftInstruction)
    const draftGet = count('GET', new RegExp(`^/v3/studio/works/${draftId}$`))
    assert.ok(draftGet >= 1, 'opening draft must GET /v3/studio/works/{id}')
    await page.getByLabel('页数', { exact: true }).fill('6')
    await page.getByLabel('页数', { exact: true }).blur()
    const patchCfg = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'PATCH' && pathOf(r.url()) === `/v3/studio/works/${draftId}/config`),
      page.getByRole('button', { name: '稍后生成', exact: true }).click(),
    ]).then(([r]) => r)
    assert.equal(patchCfg.status(), 200)
    const patchedCfg = await patchCfg.json()
    assert.equal(patchedCfg.status, 'draft')
    assert.equal(patchedCfg.config_json.page_count, 6)
    assert.equal(patchedCfg.config_json.instruction, draftInstruction)
    assert.equal(patchedCfg.rev, 2)
    await waitModalClosed()
    const renderRes = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && pathOf(r.url()) === `/v3/studio/works/${draftId}/render`),
      page.getByRole('button', { name: /^立即生成草稿/ }).click(),
    ]).then(([r]) => r)
    assert.equal(renderRes.status(), 202)
    const renderBody = await renderRes.json()
    assert.equal(renderBody.status, 'running')
    assert.equal(renderBody.config_json.instruction, draftInstruction)
    await page.locator('.studio-sheet .slide-stage').waitFor({ timeout: 20000 })
    assert.equal(await page.locator('.slide-thumbs button').count(), 6)
    const draftSheetText = await page.locator('.studio-sheet').innerText()
    assert.ok(!draftSheetText.includes('配图') && !draftSheetText.includes('visual_note'), 'draft slides must not show placeholders')
    assert.ok(count('GET', new RegExp(`^/v3/studio/works/${draftId}$`)) >= 2, 'viewer must poll GET works/{id}')
    await closeViewer()

    // ---------- 2. Real outline job -> PATCH outline -> render -> editorial slide deck + PPTX ----------
    await openTile('演示文稿', 'slides')
    await pickAllSources()
    await page.getByLabel('页数', { exact: true }).fill('8')
    await page.getByLabel('页数', { exact: true }).blur()
    await page.getByLabel('请描述您要创建的演示文稿', { exact: true }).fill('面向复习的同学，用一条慢查询主线串起索引、事务与优化。')
    await page.getByRole('switch', { name: '检查幻灯片大纲', exact: true }).click()
    assert.equal(await page.getByRole('switch', { name: '检查幻灯片大纲', exact: true }).getAttribute('aria-checked'), 'true')
    const outlineJob = await waitJobResponse(202, () => page.getByRole('button', { name: '立即生成', exact: true }).click())
    assert.equal(outlineJob.res.request().postDataJSON().mode, 'outline')
    assert.equal(outlineJob.body.status, 'running')
    const outlineId = outlineJob.body.id
    await waitModalClosed()
    await page.locator('.outline-editor').waitFor({ timeout: 20000 })
    const editedTitle = '数据库系统原理：索引与事务的边界（实测）'
    await page.getByLabel('第 1 页标题', { exact: true }).fill(editedTitle)
    await page.getByLabel('第 1 页要点', { exact: true }).fill('索引扫描先看选择性与回表成本\nB+ 树叶子节点有序支撑范围查询\n把检查清单带回表设计')
    await page.getByRole('button', { name: '添加一页', exact: true }).click()
    await page.getByLabel('第 9 页标题', { exact: true }).waitFor()
    await page.getByLabel('第 9 页标题', { exact: true }).fill('补充：上线前的回归检查')
    await page.getByLabel('第 9 页要点', { exact: true }).fill('用真实数据量回放慢查询\n核对执行计划与实际行数')
    await page.getByLabel('第 9 页演讲备注', { exact: true }).fill('收尾前留出提问时间。')
    assert.match(await page.locator('.outline-head .studio-kicker').innerText(), /9 页/)

    // Scroll a below-footer outline field underneath the sticky footer and prove it is fully covered.
    await page.locator('.studio-sheet-body').evaluate((el) => {
      const footer = el.querySelector('.outline-actions')
      if (!footer) throw new Error('missing outline footer')
      el.scrollTop = 0
      const fr = footer.getBoundingClientRect()
      const inputs = [...el.querySelectorAll('input[aria-label$="页标题"]')]
      const target = inputs.find((i) => i.getBoundingClientRect().top > fr.bottom) || inputs.at(-1)
      if (!target) throw new Error('missing outline title input')
      target.setAttribute('data-e2e-under-footer', '1')
      const ir = target.getBoundingClientRect()
      el.scrollTop = Math.max(0, ir.top + ir.height / 2 - (fr.top + fr.height / 2))
    })
    await page.waitForTimeout(180)
    const footer = await page.locator('.outline-actions').evaluate((el) => {
      const cs = getComputedStyle(el), r = el.getBoundingClientRect(), body = el.closest('.studio-sheet-body')
      const br = body.getBoundingClientRect()
      const input = document.querySelector('input[data-e2e-under-footer]')
      const ir = input.getBoundingClientRect()
      const hit = document.elementFromPoint(ir.left + ir.width / 2, ir.top + ir.height / 2)
      const edge = document.elementFromPoint(br.left + br.width / 2, br.bottom - 2)
      const m = cs.backgroundColor.match(/rgba?\(([^)]+)\)/)
      const parts = m ? m[1].split(',').map((n) => Number(n.trim())) : []
      return {
        background: cs.backgroundColor, backgroundImage: cs.backgroundImage, borderTop: cs.borderTopWidth,
        alpha: parts.length === 4 ? parts[3] : parts.length === 3 ? 1 : 0,
        inputCenter: Math.round(ir.top + ir.height / 2),
        body: [Math.round(br.left), Math.round(br.top), Math.round(br.right), Math.round(br.bottom)],
        footer: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
        bottomGap: Math.round(br.bottom - r.bottom),
        edgeCovered: Boolean(edge && (edge === el || el.contains(edge))),
        hitInFooter: Boolean(hit && (hit === el || el.contains(hit))), hitTag: hit?.tagName || '',
      }
    })
    assert.equal(footer.backgroundImage, 'none', 'outline footer must not use a translucent gradient')
    assert.equal(footer.alpha, 1, 'outline footer background must be opaque, got ' + footer.background)
    assert.equal(footer.borderTop, '1px', 'outline footer needs a 1px top divider')
    assert.ok(Math.abs(footer.bottomGap) <= 1, 'outline footer must stick to the bottom with no gap: ' + JSON.stringify(footer))
    assert.ok(footer.footer[0] <= footer.body[0] + 1 && footer.footer[2] >= footer.body[2] - 1, 'outline footer must span the full sheet width: ' + JSON.stringify(footer))
    assert.equal(footer.edgeCovered, true, 'bottom edge must be covered by the opaque footer: ' + JSON.stringify(footer))
    assert.equal(footer.hitInFooter, true, 'underlying outline input must be fully covered by the footer: ' + JSON.stringify(footer))
    await shot(page, 'outline-review-polished.png')

    const outlinePatch = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'PATCH' && pathOf(r.url()) === `/v3/studio/works/${outlineId}/outline`),
      page.getByRole('button', { name: '保存大纲', exact: true }).click(),
    ]).then(([r]) => r)
    assert.equal(outlinePatch.status(), 200)
    const outlineSaved = await outlinePatch.json()
    assert.equal(outlineSaved.status, 'outline_ready')
    assert.equal(outlineSaved.outline_json.slides.length, 9)
    assert.equal(outlineSaved.outline_json.slides[0].title, editedTitle)
    assert.equal(outlineSaved.config_json.page_count, 9)
    const outlineRenderRes = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && pathOf(r.url()) === `/v3/studio/works/${outlineId}/render`),
      page.getByRole('button', { name: '确认并开始正式渲染', exact: true }).click(),
    ]).then(([r]) => r)
    assert.equal(outlineRenderRes.status(), 202)
    assert.equal((await outlineRenderRes.json()).status, 'running')
    await page.locator('.studio-sheet .slide-stage').waitFor({ timeout: 20000 })
    await page.locator('.slide-stage[data-visual-mode="editorial"]').waitFor()
    const stageBox = await page.locator('.slide-stage').boundingBox()
    assert.ok(Math.abs(stageBox.width / stageBox.height - 16 / 9) < 0.03, 'real stage must be 16:9')
    assert.equal(await page.locator('.slide-thumbs button').count(), 9)
    assert.ok(count('GET', new RegExp(`^/v3/studio/works/${outlineId}$`)) >= 1, 'outline render must fetch works/{id}')
    const layouts = new Set()
    let sawCover = false, sawAgenda = false, sawCompare = false, sawMetrics = false, sawFlow = false, sawPoints = false
    for (let i = 0; i < 9; i++) {
      await page.locator('.slide-thumbs button').nth(i).click()
      await page.waitForTimeout(60)
      const info = await page.evaluate(() => {
        const stage = document.querySelector('.slide-stage')
        const txt = stage?.textContent || ''
        return {
          layout: stage?.getAttribute('data-layout'),
          text: txt,
          cover: stage?.querySelectorAll('.sd-cover').length || 0,
          agenda: stage?.querySelectorAll('.sd-agenda li, .sl-agenda-list li').length || 0,
          compare: stage?.querySelectorAll('.sd-compare .sd-col').length || 0,
          compareHeads: [...stage.querySelectorAll('.sd-compare .sd-col strong')].map((x) => x.textContent || ''),
          metrics: stage?.querySelectorAll('.sl-metric-card').length || 0,
          flow: stage?.querySelectorAll('.sd-flow li').length || 0,
          points: stage?.querySelectorAll('.sd-points li').length || 0,
        }
      })
      layouts.add(info.layout)
      assert.ok(!info.text.includes('配图') && !info.text.includes('visual_note'), 'placeholder text on slide ' + (i + 1))
      if (info.layout === 'cover' && info.cover) sawCover = true
      if (info.layout === 'agenda' && info.agenda >= 2) sawAgenda = true
      if (info.layout === 'comparison' && info.compare >= 2 && !info.compareHeads.some((h) => h === '一侧' || h === '另一侧')) sawCompare = true
      if (info.layout === 'metrics' && info.metrics >= 2) sawMetrics = true
      if (info.layout === 'process' && info.flow >= 2) sawFlow = true
      if ((info.layout === 'summary' || info.layout === 'text_image') && info.points >= 1) sawPoints = true
    }
    for (const layout of ['cover', 'agenda', 'comparison', 'metrics', 'process', 'text_image', 'summary']) {
      assert.ok(layouts.has(layout), 'real editorial deck missing layout ' + layout)
    }
    assert.ok(sawCover && sawAgenda && sawCompare && sawMetrics && sawFlow && sawPoints, 'real diagrams not all rendered')
    await page.locator('.slide-thumbs button').first().click()
    await page.getByRole('button', { name: '显示演讲备注', exact: true }).click()
    assert.equal(await page.locator('.slide-notes').getAttribute('open'), '')
    await page.getByRole('button', { name: '隐藏演讲备注', exact: true }).click()
    await shot(page, 'real-ppt-editorial.png')
    const pptx = await downloadBy(page, () => page.getByRole('button', { name: '导出 PPTX', exact: true }).click(), 'real-editorial.pptx')
    assert.match(pptx.suggested, /\.pptx$/)
    assert.equal((await readFile(pptx.dest)).subarray(0, 2).toString(), 'PK')
    const pptxLine = checkPptx(pptx.dest, editedTitle)
    console.log(pptxLine)
    const pptxRes = responses.find((r) => r.method === 'GET' && r.path === `/v3/studio/works/${outlineId}/export.pptx`)
    assert.equal(pptxRes?.status, 200)
    assert.match(pptxRes.contentType, /application\/vnd\.openxmlformats-officedocument\.presentationml\.presentation/)
    assert.match(pptxRes.disposition, /^attachment; filename="attention-slides\.pptx"; filename\*=UTF-8''/)
    assert.equal(pptxRes.cacheControl, 'private, no-store')
    assert.equal(count('GET', new RegExp(`^/v3/studio/works/${outlineId}/export\\.pptx$`)), 1)
    await closeViewer()

    // ---------- 3. Real website export.html CSP + sandboxed iframe + download ----------
    await openTile('网站', 'website')
    await pickAllSources()
    await page.getByLabel('描述您要创建的网站', { exact: true }).fill('构建交互式视觉指南，逐一讲解主要概念。')
    const webJob = await waitJobResponse(202, () => page.getByRole('button', { name: '立即生成', exact: true }).click())
    assert.equal(webJob.res.request().postDataJSON().mode, 'generate')
    const websiteId = webJob.body.id
    await waitModalClosed()
    await page.locator('.studio-sheet .website-preview iframe.wp-frame').waitFor({ timeout: 20000 })
    const frameInfo = await page.locator('.website-preview iframe.wp-frame').evaluate((el) => ({
      sandbox: el.getAttribute('sandbox'), src: el.getAttribute('src'), title: el.getAttribute('title'),
    }))
    assert.equal(frameInfo.sandbox, 'allow-scripts')
    assert.ok(!frameInfo.sandbox.includes('allow-same-origin') && !frameInfo.sandbox.includes('allow-top-navigation') && !frameInfo.sandbox.includes('allow-popups'))
    assert.ok(frameInfo.src.startsWith('blob:'))
    assert.equal(count('GET', new RegExp(`^/v3/studio/works/${websiteId}/export\\.html$`)), 1)
    const exportRes = responses.find((r) => r.method === 'GET' && r.path === `/v3/studio/works/${websiteId}/export.html`)
    assert.equal(exportRes?.status, 200)
    assert.match(exportRes.contentType, /^text\/html/)
    assert.match(exportRes.disposition, /^attachment; filename="attention-website\.html"; filename\*=UTF-8''/)
    assert.equal(exportRes.cacheControl, 'private, no-store')
    const rawHtml = await apiText(base, token, `/v3/studio/works/${websiteId}/export.html`)
    assert.match(rawHtml, /default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:/)
    assert.match(rawHtml, /<meta http-equiv="Content-Security-Policy"/)
    assert.ok(!/<script[^>]+\bsrc=/i.test(rawHtml) && !/<iframe\b/i.test(rawHtml), 'exported website must stay self-contained')
    const frame = page.frames().find((f) => f.url().startsWith('blob:'))
    assert.ok(frame, 'sandboxed blob iframe frame exists')
    const isolated = await frame.evaluate(() => {
      let parentBlocked = false
      try { void window.parent.localStorage.getItem('lumina_bearer_token') } catch { parentBlocked = true }
      const done = document.getElementById('done'), calc = document.getElementById('calc'),
        result = document.getElementById('result'), total = document.getElementById('total')
      if (done && calc && result && total) {
        done.value = '1'
        calc.click()
        return { parentBlocked, result: result.textContent, total: Math.max(1, Number(total.value) || 1) }
      }
      return { parentBlocked, result: '', total: 1 }
    })
    assert.equal(isolated.parentBlocked, true, 'sandboxed preview must not read parent localStorage')
    assert.equal(isolated.result, Math.max(1, Math.round(1 / isolated.total * 100)) + '%')
    await shot(page, 'real-website-preview.png')
    const htmlDl = await downloadBy(page, () => page.getByRole('button', { name: '下载 HTML', exact: true }).click(), 'real-website.html')
    assert.match(htmlDl.suggested, /\.html$/)
    const downloadedHtml = await readFile(htmlDl.dest, 'utf8')
    assert.match(downloadedHtml, /default-src 'none'/)
    assert.equal(downloadedHtml, rawHtml, 'downloaded HTML must match export.html response')
    await closeViewer()

    // ---------- 4. Real Studio mindmap collapse/expand ----------
    await openTile('思维导图', 'mindmap')
    await pickAllSources()
    const mapJob = await waitJobResponse(202, () => page.getByRole('button', { name: '立即生成', exact: true }).click())
    assert.equal(mapJob.res.request().postDataJSON().mode, 'generate')
    await waitModalClosed()
    const studioMap = page.locator('.collapsible-mindmap[data-mindmap="studio"]')
    await studioMap.waitFor({ timeout: 20000 })
    await studioMap.locator('.cmm-node-wrap').first().waitFor()
    const initialNodes = await studioMap.locator('.cmm-node-wrap').count()
    assert.ok(initialNodes >= 2, 'studio mindmap root + first level expected')
    assert.equal(await studioMap.locator('.cmm-node-wrap[data-depth="2"]').count(), 0, 'deeper levels must start collapsed')
    const selectedBefore = await page.locator('.studio-map-detail strong').innerText()
    const firstToggle = studioMap.locator('.cmm-node-wrap[data-depth="1"] .cmm-toggle').first()
    assert.equal(await firstToggle.getAttribute('aria-expanded'), 'false')
    await firstToggle.click()
    await page.waitForFunction((n) => document.querySelectorAll('.collapsible-mindmap[data-mindmap="studio"] .cmm-node-wrap').length > n, initialNodes)
    assert.ok(await studioMap.locator('.cmm-node-wrap[data-depth="2"]').count() >= 1, 'expanding a first-level branch reveals level 2')
    assert.equal(await page.locator('.studio-map-detail strong').innerText(), selectedBefore, 'toggle must not change selection')
    await firstToggle.click()
    await page.waitForFunction((n) => document.querySelectorAll('.collapsible-mindmap[data-mindmap="studio"] .cmm-node-wrap').length === n, initialNodes)
    await studioMap.getByRole('button', { name: '全部展开', exact: true }).click()
    await page.waitForFunction((n) => document.querySelectorAll('.collapsible-mindmap[data-mindmap="studio"] .cmm-node-wrap').length > n, initialNodes)
    await studioMap.getByRole('button', { name: '收起到第 1 层', exact: true }).click()
    await page.waitForFunction((n) => document.querySelectorAll('.collapsible-mindmap[data-mindmap="studio"] .cmm-node-wrap').length === n, initialNodes)
    await shot(page, 'real-studio-mindmap.png')
    await closeViewer()

    // ---------- 5. Real graph NoteMindMap progressive toggle never triggers GraphInsight ----------
    const insightsBefore = insightRequests()
    await page.goto(base + '/#/graph?view=mindmap&doc=' + encodeURIComponent(seeded.ml.id), { waitUntil: 'networkidle' })
    const noteMap = page.locator('.note-mindmap')
    await noteMap.waitFor({ timeout: 20000 })
    await noteMap.locator('.nmm-node').first().waitFor()
    assert.equal(count('GET', /^\/v3\/graph\/mindmap$/), 1)
    assert.equal(await noteMap.locator('.nmm-node-wrap').count(), 4, 'note mindmap initially shows root + direct children only')
    assert.equal(await noteMap.locator('.nmm-node-wrap[data-depth="2"]').count(), 0, 'level-2 nodes must be hidden initially')
    const initialTitles = await noteMap.locator('.nmm-node-title').allTextContents()
    assert.ok(initialTitles.includes('梯度下降') && initialTitles.includes('反向传播'))
    assert.ok(!initialTitles.includes('学习率'), 'level-2 heading must be hidden initially')
    const branch = noteMap.locator('.nmm-node-wrap').filter({ has: page.locator('.nmm-node-title', { hasText: /^梯度下降$/ }) }).first()
    const branchToggle = branch.locator('.nmm-toggle')
    assert.equal(await branchToggle.getAttribute('aria-expanded'), 'false')
    await branchToggle.click()
    await page.waitForFunction(() => [...document.querySelectorAll('.note-mindmap .nmm-node-title')].some((el) => el.textContent === '学习率'))
    assert.ok(await noteMap.locator('.nmm-node-wrap[data-depth="2"]').count() >= 1)
    assert.equal(insightRequests(), insightsBefore, 'expand toggle must not POST /v3/graph/insight')
    assert.equal(await page.locator('.gi-empty').count(), 1, 'GraphInsight must remain empty after toggle')
    await branchToggle.click()
    await page.waitForFunction(() => ![...document.querySelectorAll('.note-mindmap .nmm-node-title')].some((el) => el.textContent === '学习率'))
    assert.equal(await noteMap.locator('.nmm-node-wrap').count(), 4)
    assert.equal(insightRequests(), insightsBefore, 'collapse toggle must not POST /v3/graph/insight')
    await shot(page, 'real-graph-mindmap.png')

    // ---------- 6. Log assertions ----------
    assert.ok(count('POST', /^\/v3\/studio\/jobs$/) >= 4)
    assert.ok(count('PATCH', /^\/v3\/studio\/works\/[^/]+\/config$/) >= 1)
    assert.ok(count('PATCH', /^\/v3\/studio\/works\/[^/]+\/outline$/) >= 1)
    assert.ok(count('POST', /^\/v3\/studio\/works\/[^/]+\/render$/) >= 2)
    assert.ok(count('GET', /^\/v3\/studio\/works\/[^/]+$/) >= 3)
    assert.ok(count('GET', /^\/me$/) >= 4)
    assert.ok(responses.filter((r) => r.path === '/me').every((r) => r.status === 200))
    assert.equal(insightRequests(), 0)
    assert.deepEqual(app.pageErrors, [], 'real-server pageerror: ' + app.pageErrors.join(' | '))
    assert.deepEqual(app.consoleErrors, [], 'real-server console error: ' + app.consoleErrors.join(' | '))
    assert.deepEqual(app.failed.filter((f) => !f.includes('net::ERR_ABORTED')), [], 'real-server failed requests: ' + app.failed.join(' | '))
    console.log('PASS e2e_v12_real: jobs/draft/config/outline/render/me, pptx zip verified, website CSP+sandbox, mindmap+graph toggle, 0 errors', base)
  } finally {
    await context.close()
    await browser.close()
  }
}

async function apiText(base, token, path) {
  const res = await fetch(base.replace(/\/+$/, '') + path, { headers: { Authorization: 'Bearer ' + token } })
  assert.equal(res.status, 200, path + ' status')
  return res.text()
}
