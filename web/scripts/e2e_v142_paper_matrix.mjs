import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchChrome, watch } from './e2e_v12_cold.mjs'
const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const distDir = join(webDir, 'dist')
const TOKEN = 'lane-b-token'
const NOW = '2026-12-29T00:00:00.000000Z'
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.wasm': 'application/wasm' }
const METHOD_TEXT = 'A&B <tag> | `code` \\ path\n第二行 [x](lumina://annotation/missing)'
async function shotDir() {
  const explicit = process.env.V142_SCREENSHOT_DIR?.trim()
  if (explicit) { await mkdir(explicit, { recursive: true }); return { dir: explicit, cleanup: async () => {} } }
  const dir = await mkdtemp(join(tmpdir(), 'attention-v142-shots-'))
  return { dir, cleanup: async () => rm(dir, { recursive: true, force: true }) }
}
async function captureShot(page, dir, name) {
  await page.evaluate(() => document.fonts.ready)
  if (await page.locator('.toast').count()) await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 4500 }).catch(() => {})
  await page.waitForTimeout(120)
  await page.screenshot({ path: join(dir, name), animations: 'disabled', caret: 'hide' })
  console.log('SHOT ' + name)
}
function send(res, status, body, headers = {}) {
  if (body === undefined || body === null) { res.writeHead(status, headers); res.end(); return }
  if (Buffer.isBuffer(body) || typeof body === 'string') { res.writeHead(status, headers); res.end(body); return }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(JSON.stringify(body))
}
async function readBody(req) {
  let raw = ''
  for await (const chunk of req) raw += chunk
  if (!raw) return {}
  try { return JSON.parse(raw) } catch { return {} }
}
function seedDocs() {
  const note = (id, title, markdown) => ({ id, parent_id: null, kind: 'note', title, tags: [], rev: 1, updated_at: NOW, markdown, breadcrumbs: [{ id, title }] })
  return [
    { id: 'fld_over', parent_id: null, kind: 'folder', title: '超限目录', tags: [], rev: 1, updated_at: NOW, markdown: '', breadcrumbs: [] },
    note('doc_fm', '已有 frontmatter 的笔记', '---\nread_pass: 2\nquestion: 旧问题\n---\n\n# 原有正文\n\n保留我的旧内容。'),
    note('doc_plain', '普通笔记', '# 普通笔记\n\n第一段正文。'),
    note('doc_empty', '空笔记', ''),
    note('doc_bad', '坏 YAML 笔记', '---\nread_pass: 9\nquestion: bad\n'),
  ]
}
function emptyCell() {
  return { text: null, citations: [], has_verified_evidence: false }
}
function matrixDocs() {
  const good = {
    id: 'm_good', title: '论文 A&B <预印本> | 复现\n[草稿]', rev: 3, updated_at: NOW, parse_status: 'ok', parse_reason: null, read_pass: '2',
    cells: {
      question: { text: '注意力机制能否替代循环结构并在长序列上保持并行', citations: [{ id: 'ann_1', verified: true, source_id: 'src_1', source_title: '论文A [预印本].pdf', source_kind: 'pdf', page: 4, label: '第 4 页' }], has_verified_evidence: true },
      method: { text: METHOD_TEXT, citations: [], has_verified_evidence: false },
      finding: { text: '自注意力在长序列上训练更快', citations: [{ id: 'ann_2', verified: true, source_id: 'src_2', source_title: '会议论文', source_kind: 'pdf', page: null, label: '第 2 段' }], has_verified_evidence: true },
      limitation: { text: '缺少低资源语言实验', citations: [{ id: 'ann_unver', verified: false }], has_verified_evidence: false },
      source: { text: '来源单元格不应导出', citations: [], has_verified_evidence: false },
    },
  }
  const bad = { id: 'm_bad', title: '坏 YAML 笔记', rev: 1, updated_at: NOW, parse_status: 'invalid_frontmatter', parse_reason: 'unclosed_frontmatter', read_pass: null, cells: { question: emptyCell(), method: emptyCell(), finding: emptyCell(), limitation: emptyCell(), source: emptyCell() } }
  const plain = { id: 'm_plain', title: '无 frontmatter 笔记', rev: 2, updated_at: NOW, parse_status: 'no_frontmatter', parse_reason: null, read_pass: null, cells: { question: emptyCell(), method: emptyCell(), finding: emptyCell(), limitation: emptyCell(), source: emptyCell() } }
  return { good, bad, plain }
}
async function startFixture() {
  const docs = seedDocs()
  const { good, bad, plain } = matrixDocs()
  const state = {
    profile: { learning_stage: 'middle_high', paper_suite_enabled: false },
    profilePatches: [], profileGets: 0, meCalls: 0, mePatches: [], matrixRequests: [], patches: [],
    failNextMatrix: null, failMe: 0, badRequests: [],
  }
  const meta = (doc) => ({ id: doc.id, parent_id: doc.parent_id, kind: doc.kind, title: doc.title, tags: doc.tags, rev: doc.rev, updated_at: doc.updated_at, ai_excluded: 0, effective_ai_excluded: 0 })
  const profileValid = (body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false
    const keys = Object.keys(body)
    if (keys.length !== 2 || !keys.includes('learning_stage') || !keys.includes('paper_suite_enabled')) return false
    if (!['middle_high', 'general', 'exam_self', 'undergrad', 'grad_research'].includes(body.learning_stage)) return false
    if (typeof body.paper_suite_enabled !== 'boolean') return false
    if (body.paper_suite_enabled && !['undergrad', 'grad_research'].includes(body.learning_stage)) return false
    return true
  }
  function snapshot(parent) {
    if (parent === 'fld_over') return { parent_id: 'fld_over', limit: 30, scanned_count: 30, over_limit: true, docs: [good] }
    return { parent_id: null, limit: 30, scanned_count: 3, over_limit: false, docs: [good, bad, plain] }
  }
  const meBody = () => ({ user_id: 'lane-b-user', plan: 'pro', quota_month: '2026-12', voice_limit_sec: 3600, voice_used_sec: 0, ai_unlimited: true, ai_used: 0, ai_limit: 100, ai_day: '2026-12-29', plan_until: null, storage_bytes: 1024, storage_limit_bytes: 1073741824, avatar: { vrm_url: '', voice_id: '', persona: { name: '小禾', style: '温暖清晰' } }, learning_profile: { ...state.profile } })
  function api(req, res, url, body) {
    const { pathname } = url, query = Object.fromEntries(url.searchParams.entries()), method = req.method
    if (method === 'GET' && pathname === '/me') {
      state.meCalls += 1
      if (state.failMe > 0) { state.failMe -= 1; return send(res, 503, { detail: 'unavailable' }) }
      return send(res, 200, meBody())
    }
    if (method === 'PATCH' && pathname === '/me') {
      state.mePatches.push(body)
      return send(res, 200, { ...meBody(), avatar: body?.avatar ?? meBody().avatar })
    }
    if (method === 'GET' && pathname === '/v3/entitlements') {
      return send(res, 200, { plan: 'pro', storage_bytes: 1024, storage_limit_bytes: 1073741824, ai_used: 0, ai_limit: 100, ai_unlimited: true, plan_until: null })
    }
    if (method === 'GET' && (pathname === '/v3/ai/capabilities' || pathname === '/v3/studio/capabilities')) {
      return send(res, 200, { configured: true, provider: 'bailian', chat_model: 'qwen-plus', chat_models: [{ id: 'qwen-plus', tag: '推荐' }], vision_enabled: true, tts_enabled: true, embedding_enabled: false, image_enabled: false, asr_enabled: false, note_context_limit: 60000, studio_context_limit: 100000 })
    }
    if (method === 'GET' && pathname === '/v3/study/settings') {
      return send(res, 200, { settings: { mode: 'free', minutes: 30, tz: 'Asia/Shanghai', source_ids: [], reminder: null, recall: false }, rev: 1 })
    }
    if (pathname === '/v3/settings/learning-profile') {
      if (method === 'GET') { state.profileGets += 1; return send(res, 200, { ...state.profile }) }
      if (method === 'PATCH') {
        state.profilePatches.push(body)
        if (!profileValid(body)) return send(res, 422, { detail: 'invalid_learning_profile' })
        state.profile = { learning_stage: body.learning_stage, paper_suite_enabled: body.paper_suite_enabled }
        return send(res, 200, { ...state.profile })
      }
    }
    if (method === 'GET' && pathname === '/v3/sources') return send(res, 200, { items: [], next_cursor: null })
    if (method === 'GET' && pathname === '/v3/tags') return send(res, 200, { items: [], next_cursor: null })
    if (method === 'GET' && pathname === '/v3/documents/suggest') {
      return send(res, 200, { items: docs.filter((d) => d.kind === 'note').map((d) => ({ id: d.id, title: d.title, path: d.title })), next_cursor: null })
    }
    if (method === 'GET' && pathname === '/v3/documents/paper-matrix') {
      const parent = query.parent_id ?? null
      state.matrixRequests.push({ parent, url: url.toString() })
      if (state.failNextMatrix) {
        const status = state.failNextMatrix
        state.failNextMatrix = null
        return send(res, status, { detail: status === 413 ? 'paper_matrix_too_large' : 'paper_matrix_failed' })
      }
      if (!state.profile.paper_suite_enabled) return send(res, 403, { detail: 'paper_suite_disabled' })
      if (parent === 'fld_over') return send(res, 200, snapshot(parent))
      if (parent === null) return send(res, 200, snapshot(null))
      return send(res, 404, { detail: 'document_not_found' })
    }
    if (method === 'GET' && pathname === '/v3/documents') {
      const parent = query.parent_id ?? null
      return send(res, 200, { items: docs.filter((d) => (d.parent_id ?? null) === parent).map(meta), next_cursor: null })
    }
    const docMatch = pathname.match(/^\/v3\/documents\/([^/]+)(\/(links|backlinks))?$/)
    if (docMatch) {
      const id = decodeURIComponent(docMatch[1])
      const doc = docs.find((d) => d.id === id)
      if (!doc) return send(res, 404, { detail: 'document_not_found' })
      if (method === 'GET' && docMatch[3]) return send(res, 200, { items: [], next_cursor: null })
      if (method === 'GET' && !docMatch[3]) return send(res, 200, doc)
      if (method === 'PATCH' && !docMatch[3]) {
        if (body.base_rev !== doc.rev) return send(res, 409, { detail: 'revision_conflict', current_rev: doc.rev })
        if (typeof body.markdown === 'string') doc.markdown = body.markdown
        if (typeof body.title === 'string') doc.title = body.title
        if (Array.isArray(body.tags)) doc.tags = body.tags
        if ('parent_id' in body) doc.parent_id = body.parent_id
        doc.rev += 1
        doc.updated_at = NOW
        state.patches.push({ id, body })
        return send(res, 200, doc)
      }
    }
    if (method === 'GET' && pathname === '/v3/graph') return send(res, 200, { nodes: [], edges: [] })
    state.badRequests.push(`${method} ${pathname}`)
    return send(res, 404, { detail: 'not_found' })
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const pathname = decodeURIComponent(url.pathname)
      if (pathname === '/me' || pathname.startsWith('/v3/')) {
        if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { detail: 'unauthorized' })
        const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req)
        return api(req, res, url, body)
      }
      const rel = pathname === '/' || pathname === '/index.html' ? 'index.html' : pathname.replace(/^\/+/, '')
      if (rel.includes('..')) return send(res, 403, 'forbidden', { 'Content-Type': 'text/plain' })
      const file = join(distDir, rel)
      if (!existsSync(file)) {
        if (!extname(rel)) return send(res, 200, readFileSync(join(distDir, 'index.html')), { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' })
        state.badRequests.push(`GET ${pathname}`)
        return send(res, 404, 'not_found', { 'Content-Type': 'text/plain' })
      }
      return send(res, 200, readFileSync(file), { 'Content-Type': MIME[extname(rel).toLowerCase()] || 'application/octet-stream', 'Cache-Control': rel === 'index.html' ? 'no-store' : 'public, max-age=3600' })
    } catch (error) { send(res, 500, { detail: String(error?.message || error) }) }
  })
  await new Promise((resolveStart, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveStart) })
  return {
    base: `http://127.0.0.1:${server.address().port}`, state, docs,
    async close() { await new Promise((r) => server.close(r)) },
  }
}
const waitFor = async (fn, label, timeout = 8000) => {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 60))
  }
  throw new Error('timeout waiting for ' + label)
}
function splitRow(line) {
  assert.ok(line.startsWith('|') && line.endsWith('|'), 'markdown row must be pipe wrapped: ' + line)
  const cells = []
  let cur = ''
  for (let i = 1; i < line.length - 1; i++) {
    const ch = line[i]
    if (ch === '\\' && i + 1 < line.length - 1) { cur += ch + line[i + 1]; i += 1; continue }
    if (ch === '|') { cells.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  cells.push(cur.trim())
  return cells
}
async function runStub() {
  const fixture = await startFixture()
  const shots = await shotDir()
  const browser = await launchChrome()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', acceptDownloads: true })
  await context.addInitScript((token) => { localStorage.setItem('lumina_bearer_token', token); localStorage.setItem('lumina.theme', 'light') }, TOKEN)
  const page = await context.newPage()
  const app = watch(page)
  const reqs = []
  page.on('request', (req) => reqs.push({ method: req.method(), path: new URL(req.url()).pathname, url: req.url() }))
  const doc = (id) => fixture.docs.find((d) => d.id === id)
  const matrixReqs = () => reqs.filter((r) => r.path === '/v3/documents/paper-matrix')
  const go = async (hash, ready) => {
    await page.evaluate((value) => { location.hash = value }, hash)
    if (ready) await page.locator(ready).first().waitFor({ timeout: 15000 })
    await page.waitForTimeout(180)
  }
  try {
    await page.goto(fixture.base + '/#/learn?doc=doc_plain', { waitUntil: 'networkidle' })
    await page.locator('.rail').waitFor({ timeout: 20000 })
    await page.locator('.cm-content').waitFor({ timeout: 20000 })
    assert.equal(await page.locator('[data-paper-template-insert]').count(), 0, 'closed suite must hide template button')
    assert.equal(await page.locator('[data-paper-matrix-open]').count(), 0, 'closed suite must hide matrix entries')
    assert.ok(!reqs.some((r) => r.path.includes('paper-matrix') || r.path.includes('learning-profile')), 'closed cold load must not call paper APIs')
    assert.ok(!app.requests.some((p) => /PaperMatrixModal|template-/.test(p)), 'closed cold load must not fetch paper chunks')
    console.log('PASS closed default: 0 paper DOM entry, 0 request, 0 lazy paper chunk')
    await go('/settings?section=general', '[data-learning-stage-card]')
    const select = page.locator('[data-learning-stage-select]')
    const toggle = page.locator('[data-paper-suite-toggle]')
    const saveBtn = page.locator('[data-learning-stage-save]')
    const options = await select.locator('option').evaluateAll((items) => items.map((item) => [item.value, item.textContent]))
    assert.deepEqual(options, [
      ['middle_high', '中学阶段'], ['general', '通识与考证'], ['exam_self', '自律备考'],
      ['undergrad', '大学本科'], ['grad_research', '研究生与科研'],
    ])
    assert.equal(await select.inputValue(), 'middle_high')
    assert.equal(await toggle.isDisabled(), true, 'middle_high toggle must be disabled')
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    assert.match(await page.locator('[data-paper-suite-hint]').innerText(), /仅「大学本科」与「研究生与科研」/)
    assert.equal(fixture.state.profileGets, 0, 'settings card must not GET learning-profile')
    await select.selectOption('undergrad')
    assert.equal(await toggle.isDisabled(), false, 'undergrad toggle must be enabled')
    await toggle.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'true')
    const meBefore = fixture.state.meCalls
    await saveBtn.click()
    await waitFor(() => fixture.state.profile.learning_stage === 'undergrad' && fixture.state.profile.paper_suite_enabled === true, 'undergrad save')
    await waitFor(() => fixture.state.meCalls > meBefore, 'refreshMe after save')
    assert.deepEqual(fixture.state.profilePatches.at(-1), { learning_stage: 'undergrad', paper_suite_enabled: true })
    assert.equal(Object.keys(fixture.state.profilePatches.at(-1)).length, 2, 'PATCH must carry both fields')
    await select.selectOption('general')
    assert.equal(await toggle.isDisabled(), true, 'general toggle must disable')
    assert.equal(await toggle.getAttribute('aria-checked'), 'false', 'non-paper stage must force false')
    await select.selectOption('grad_research')
    assert.equal(await toggle.isDisabled(), false)
    assert.equal(await toggle.getAttribute('aria-checked'), 'false', 'switching back must not auto-enable')
    await toggle.click()
    await saveBtn.click()
    await waitFor(() => fixture.state.profile.learning_stage === 'grad_research' && fixture.state.profile.paper_suite_enabled === true, 'grad_research save')
    assert.deepEqual(fixture.state.profilePatches.at(-1), { learning_stage: 'grad_research', paper_suite_enabled: true })
    await page.locator('[data-learning-stage-card]').scrollIntoViewIfNeeded()
    await captureShot(page, shots.dir, 'settings-learning-stage-1440.png')
    console.log('PASS settings learning stage gate: disabled at middle_high, explicit two-field PATCH + refreshMe')
    await go('/learn?doc=doc_plain', '[data-paper-template-insert]')
    await page.locator('[data-paper-matrix-open][data-paper-parent=""]').waitFor()
    await page.locator('[data-paper-matrix-open][data-paper-parent="fld_over"]').waitFor()
    assert.equal(await page.locator('[data-paper-matrix-open]').count(), 2, 'only root header + folder row get matrix entry')
    assert.equal(await page.locator('.tree-row [data-paper-matrix-open]').count(), 1, 'note rows must not render matrix entry')
    assert.equal(matrixReqs().length, 0, 'matrix API must wait for click')
    assert.ok(!app.requests.some((p) => /PaperMatrixModal/.test(p)), 'matrix modal chunk must wait for click')
    const templatePattern = /\/assets\/template-[^/]+\.js$/
    let releaseTemplate
    const templateGate = new Promise((resolveReady) => { releaseTemplate = resolveReady })
    await page.route(templatePattern, async (route) => { await templateGate; await route.continue() })
    const templateLoaded = page.waitForResponse((res) => templatePattern.test(new URL(res.url()).pathname))
    const bRev = doc('doc_empty').rev, bText = doc('doc_empty').markdown
    await page.locator('.cm-content').click()
    await page.locator('[data-paper-template-insert]').click()
    await page.waitForTimeout(80)
    await go('/learn?doc=doc_empty', '.note-pane')
    await page.waitForFunction(() => document.querySelector('.note-title-input')?.value === '空笔记')
    releaseTemplate()
    await templateLoaded
    await page.waitForTimeout(700)
    assert.equal(doc('doc_empty').markdown, bText, 'switching note while template chunk loads must not modify B')
    assert.equal(doc('doc_empty').rev, bRev, 'B rev must stay 1 after abandoned insert')
    assert.equal(fixture.state.patches.filter((p) => p.id === 'doc_empty').length, 0, 'no PATCH for B after abandoned insert')
    await page.unroute(templatePattern)
    console.log('PASS template race: switching note during lazy import leaves B untouched')
    const fmBefore = doc('doc_fm').markdown
    await go('/learn?doc=doc_fm', '.note-pane')
    await waitFor(() => page.locator('.cm-content').innerText().then((t) => t.includes('原有正文')), 'doc_fm loaded')
    await page.locator('[data-paper-template-insert]').click()
    await page.locator('.toast').filter({ hasText: '已有 frontmatter，未覆盖；请手动合并论文三遍模板' }).waitFor({ timeout: 5000 })
    await page.waitForTimeout(900)
    assert.equal(doc('doc_fm').markdown, fmBefore, 'existing frontmatter note must never be overwritten')
    assert.equal(fixture.state.patches.filter((p) => p.id === 'doc_fm').length, 0, 'blocked insert must not PATCH')
    await go('/learn?doc=doc_empty', '.note-pane')
    await page.locator('.cm-content').waitFor()
    await page.locator('.cm-content').click()
    await page.locator('[data-paper-template-insert]').click()
    await waitFor(() => doc('doc_empty').markdown.startsWith('---\nread_pass: 1\n') && doc('doc_empty').markdown.includes('# 论文三遍研读模板'), 'empty note template save')
    assert.ok(!doc('doc_empty').markdown.includes('[['), 'template must never contain wiki link token')
    const insertedEmpty = doc('doc_empty').markdown
    assert.ok(insertedEmpty.endsWith('待读参考文献。'), 'empty note inserts template alone')
    await page.keyboard.press('Meta+z')
    await waitFor(() => doc('doc_empty').markdown === '', 'single undo restores empty note')
    assert.ok(!(await page.locator('.cm-content').innerText()).includes('论文三遍研读模板'), 'undo removes template from editor')
    const plainBefore = doc('doc_plain').markdown
    await go('/learn?doc=doc_plain', '.note-pane')
    await waitFor(() => page.locator('.cm-content').innerText().then((t) => t.includes('第一段正文。')), 'doc_plain loaded')
    await page.locator('.cm-content').click()
    await page.locator('[data-paper-template-insert]').click()
    await waitFor(() => doc('doc_plain').markdown.startsWith('---\nread_pass: 1\n') && doc('doc_plain').markdown.includes('# 普通笔记'), 'non-empty note template save')
    const insertedPlain = doc('doc_plain').markdown
    assert.ok(insertedPlain.includes('待读参考文献。\n\n# 普通笔记\n\n第一段正文。'), 'non-empty note prepends template + blank line')
    assert.ok(!insertedPlain.includes('[['), 'inserted template must not add wiki links')
    await page.keyboard.press('Meta+z')
    await waitFor(() => doc('doc_plain').markdown === plainBefore, 'single undo restores non-empty note')
    console.log('PASS template: frontmatter untouched, empty/non-empty top insert, autosave, one-step undo')
    assert.equal(matrixReqs().length, 0, 'matrix API still untouched before opening')
    const meBeforeMatrix = fixture.state.meCalls
    await page.locator('[data-paper-matrix-open][data-paper-parent=""]').click()
    const modal = page.getByTestId('paper-matrix-modal')
    await modal.waitFor({ timeout: 15000 })
    assert.equal(await modal.getAttribute('role'), 'dialog')
    assert.equal(await modal.getAttribute('aria-modal'), 'true')
    assert.ok(app.requests.some((p) => /PaperMatrixModal-[^/]+\.js$/.test(p)), 'click must lazy-load modal JS')
    assert.ok(app.requests.some((p) => /PaperMatrixModal-[^/]+\.css$/.test(p)), 'click must lazy-load modal CSS')
    assert.equal(matrixReqs().length, 1)
    assert.equal(matrixReqs()[0].url.includes('parent_id'), false, 'root matrix omits parent_id')
    await page.locator('[data-paper-matrix-table]').waitFor()
    assert.equal(fixture.state.meCalls, meBeforeMatrix, 'opening matrix must not request /me')
    assert.equal(await page.locator('[data-paper-matrix-over-limit]').count(), 0, 'root snapshot not over limit')
    const goodRow = page.locator('[data-paper-doc-id="m_good"]')
    assert.equal(await goodRow.locator('[data-paper-pass-badge]').innerText(), '2（自记）')
    assert.ok((await goodRow.locator('[data-paper-no-evidence]').count()) >= 2, 'non-empty cells without verified evidence show 无出处')
    assert.equal(await goodRow.locator('[data-paper-no-evidence]').first().innerText(), '无出处')
    assert.equal(await goodRow.locator('[data-paper-citation-jump]').count(), 2, 'only verified citations are clickable')
    assert.match(await goodRow.locator('[data-paper-citation-jump]').first().innerText(), /论文A \[预印本\]\.pdf · 第 4 页/)
    assert.match(await goodRow.innerText(), /来源单元格不应导出/, 'source cell stays visible in modal UI')
    const badRow = page.locator('[data-paper-doc-id="m_bad"]')
    assert.match(await badRow.locator('[data-paper-parse-diagnostic]').innerText(), /非法 frontmatter：unclosed_frontmatter/)
    assert.match(await page.locator('[data-paper-doc-id="m_plain"] [data-paper-parse-diagnostic]').innerText(), /无 frontmatter/)
    await captureShot(page, shots.dir, 'paper-matrix-modal-1440.png')
    const downloadMd = async () => {
      const [download] = await Promise.all([page.waitForEvent('download'), page.locator('[data-paper-matrix-export]').click()])
      assert.equal(download.suggestedFilename(), 'paper-matrix.md')
      return readFileSync(await download.path())
    }
    const buf1 = await downloadMd()
    const buf2 = await downloadMd()
    assert.ok(buf1.equals(buf2), 'two exports from the same snapshot must be byte-identical')
    assert.notDeepEqual([...buf1.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'export must have no BOM')
    const md = buf1.toString('utf8')
    assert.ok(!md.includes('\r'), 'export must use LF only')
    assert.ok(md.endsWith('\n'))
    const lines = md.replace(/\n$/, '').split('\n')
    assert.equal(lines.length, 5, 'header + separator + 3 docs')
    assert.equal(lines[0], '| 笔记 | 自记轮次 | 研究问题 | 核心方法 | 关键结论 | 局限与反例 |')
    assert.deepEqual(splitRow(lines[1]), ['---', '---', '---', '---', '---', '---'])
    const rows = lines.slice(2).map(splitRow)
    rows.forEach((cells) => assert.equal(cells.length, 6, 'every exported row must parse to 6 columns: ' + JSON.stringify(cells)))
    const goodCells = rows.find((cells) => cells[0].includes('论文 A'))
    assert.ok(goodCells, 'good doc row present')
    assert.equal(goodCells[0], '论文 A&amp;B &lt;预印本&gt; \\| 复现<br>\\[草稿\\]')
    assert.equal(goodCells[1], '2（自记）')
    assert.equal(goodCells[2], '注意力机制能否替代循环结构并在长序列上保持并行 [论文A \\[预印本\\].pdf p.4](lumina://annotation/ann_1)')
    assert.equal(goodCells[3], 'A&amp;B &lt;tag&gt; \\| \\`code\\` \\\\ path<br>第二行 \\[x\\](lumina://annotation/missing)（无出处）')
    assert.equal(goodCells[4], '自注意力在长序列上训练更快 [会议论文 第 2 段](lumina://annotation/ann_2)')
    assert.equal(goodCells[5], '缺少低资源语言实验（无出处）')
    assert.ok(!md.includes('来源单元格不应导出'), 'source cell is excluded from export')
    assert.ok(!md.includes('ann_unver'), 'unverified citation must not be linked')
    const badCells = rows.find((cells) => cells[0] === '坏 YAML 笔记')
    assert.deepEqual(badCells, ['坏 YAML 笔记', '—', '', '', '', ''])
    const plainCells = rows.find((cells) => cells[0] === '无 frontmatter 笔记')
    assert.deepEqual(plainCells, ['无 frontmatter 笔记', '—', '', '', '', ''])
    assert.equal(matrixReqs().length, 1, 'export must not re-fetch snapshot')
    await page.locator('[aria-label="关闭矩阵"]').click()
    await modal.waitFor({ state: 'detached' })
    await page.locator('[data-paper-matrix-open][data-paper-parent="fld_over"]').click()
    await modal.waitFor()
    const over = page.locator('[data-paper-matrix-over-limit]')
    await over.waitFor()
    assert.equal(await over.innerText(), '超过 30 篇，仅显示前 30 篇，请缩小目录')
    assert.equal(new URL(matrixReqs().at(-1).url).searchParams.get('parent_id'), 'fld_over')
    assert.equal(await page.locator('[data-paper-matrix-table]').count(), 1)
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'detached' })
    await page.locator('[data-paper-matrix-open][data-paper-parent=""]').click()
    await modal.waitFor()
    await page.locator('[data-paper-matrix-table]').waitFor()
    const beforeRefresh = fixture.state.matrixRequests.length
    fixture.state.failNextMatrix = 413
    await page.locator('[data-paper-matrix-refresh]').click()
    const errBox = page.locator('[data-paper-matrix-error]')
    await errBox.waitFor()
    assert.match(await errBox.innerText(), /413/)
    assert.match(await errBox.innerText(), /过大/)
    assert.equal(await page.locator('[data-paper-matrix-table]').count(), 0, 'error state clears snapshot')
    await page.locator('[data-paper-matrix-retry]').click()
    await page.locator('[data-paper-matrix-table]').waitFor()
    assert.ok(fixture.state.matrixRequests.length >= beforeRefresh + 2, 'refresh + retry re-request matrix')
    await page.locator('[data-paper-doc-id="m_good"] [data-paper-citation-jump]').first().click()
    await modal.waitFor({ state: 'detached' })
    await page.waitForFunction(() => {
      const query = location.hash.split('?')[1] || ''
      const params = new URLSearchParams(query)
      return params.get('source') === 'src_1' && params.get('annotation') === 'ann_1'
    }, { timeout: 5000 })
    console.log('PASS matrix+export: lazy chunk, over-limit, bad YAML, no-evidence, 6-col export, refresh/retry, jump')
    const raceDoc = { rev: doc('doc_plain').rev, markdown: doc('doc_plain').markdown }
    await go('/settings?section=privacy', '[data-settings-section="privacy"]')
    const refreshAccount = page.getByRole('button', { name: /刷新账户信息/ })
    await refreshAccount.waitFor()
    const origin = new URL(fixture.base).origin
    const entPattern = (url) => url.origin === origin && url.pathname === '/v3/entitlements'
    let releaseEnt, entHeld = false
    const entGate = new Promise((resolveReady) => { releaseEnt = resolveReady })
    const entRoute = async (route) => { if (entHeld) return route.continue(); entHeld = true; await entGate; await route.continue() }
    await page.route(entPattern, entRoute)
    await refreshAccount.click()
    await waitFor(() => entHeld, 'stale entitlements held')
    await go('/settings?section=general', '[data-learning-stage-card]')
    const offToggle = page.locator('[data-paper-suite-toggle]')
    assert.equal(await offToggle.getAttribute('aria-checked'), 'true')
    await offToggle.click()
    assert.equal(await offToggle.getAttribute('aria-checked'), 'false')
    const meBeforeDisable = fixture.state.meCalls
    fixture.state.failMe = 1
    await page.locator('[data-learning-stage-save]').click()
    await waitFor(() => fixture.state.profile.paper_suite_enabled === false, 'disable PATCH saved')
    await waitFor(() => fixture.state.meCalls > meBeforeDisable, 'refreshMe attempted after disable')
    releaseEnt()
    await page.waitForTimeout(400)
    assert.equal(await offToggle.getAttribute('aria-checked'), 'false', 'stale entitlements must not reopen gate')
    await page.unroute(entPattern, entRoute)
    await go('/learn?doc=doc_plain', '.note-pane')
    await page.waitForTimeout(250)
    assert.equal(await page.locator('[data-paper-template-insert]').count(), 0, 'failed /me must not restore template entry')
    assert.equal(await page.locator('[data-paper-matrix-open]').count(), 0, 'failed /me must not restore matrix entry')
    assert.deepEqual({ rev: doc('doc_plain').rev, markdown: doc('doc_plain').markdown }, raceDoc, 'race must not mutate note')
    console.log('PASS disable gate sync: delayed entitlements + /me 503 cannot reopen closed gate')
    await go('/settings?section=general', '[data-learning-stage-card]')
    await page.locator('[data-paper-suite-toggle]').click()
    await page.locator('[data-learning-stage-save]').click()
    await waitFor(() => fixture.state.profile.paper_suite_enabled === true, 'suite re-enabled')
    await page.waitForTimeout(250)
    await go('/settings?section=privacy', '[data-settings-section="privacy"]')
    await refreshAccount.waitFor()
    const mePattern = (url) => url.origin === origin && url.pathname === '/me'
    let releaseMe, meHeld = false
    const meGate = new Promise((resolveReady) => { releaseMe = resolveReady })
    const meRoute = async (route) => {
      if (route.request().method() !== 'GET' || meHeld) return route.continue()
      meHeld = true
      const held = await route.fetch()
      await meGate
      await route.fulfill({ response: held })
    }
    await page.route(mePattern, meRoute)
    const meBeforeRace = fixture.state.meCalls
    await refreshAccount.click()
    await waitFor(() => fixture.state.meCalls > meBeforeRace, 'stale /me held')
    await go('/settings?section=general', '[data-learning-stage-card]')
    const raceToggle = page.locator('[data-paper-suite-toggle]')
    assert.equal(await raceToggle.getAttribute('aria-checked'), 'true')
    await raceToggle.click()
    await page.locator('[data-learning-stage-save]').click()
    await waitFor(() => fixture.state.profile.paper_suite_enabled === false, 'disable PATCH saved during /me race')
    await waitFor(() => fixture.state.meCalls > meBeforeRace + 1, 'fresh /me must bypass stale in-flight promise')
    releaseMe()
    await page.waitForTimeout(400)
    assert.equal(await raceToggle.getAttribute('aria-checked'), 'false', 'stale /me must not reopen gate')
    await page.unroute(mePattern, meRoute)
    await go('/learn?doc=doc_plain', '.note-pane')
    await page.waitForTimeout(250)
    assert.equal(await page.locator('[data-paper-template-insert]').count(), 0, 'stale /me must not restore template entry')
    assert.equal(await page.locator('[data-paper-matrix-open]').count(), 0, 'stale /me must not restore matrix entry')
    assert.deepEqual({ rev: doc('doc_plain').rev, markdown: doc('doc_plain').markdown }, raceDoc, 'me race must not mutate note')
    console.log('PASS stale /me race: fresh /me bypasses held old promise and closed gate sticks')
    await go('/settings?section=general', '[data-learning-stage-card]')
    await page.locator('[data-paper-suite-toggle]').click()
    await page.locator('[data-learning-stage-save]').click()
    await waitFor(() => fixture.state.profile.paper_suite_enabled === true, 're-enable before companion race')
    await page.routeWebSocket(/\/ws\/tutor\//, () => {})
    await go('/settings?section=companions', '[data-setting-switch="companion-switch"]')
    await page.locator('[data-setting-switch="companion-switch"]').click()
    await go('/learn?doc=doc_plain', '.note-pane')
    const personaGroup = page.getByRole('group', { name: '人设与皮套' })
    await personaGroup.waitFor({ timeout: 15000 })
    let releaseAvatar, avatarHeld = false
    const avatarGate = new Promise((resolveReady) => { releaseAvatar = resolveReady })
    const avatarRoute = async (route) => {
      if (route.request().method() !== 'PATCH' || avatarHeld) return route.continue()
      avatarHeld = true
      const held = await route.fetch()
      await avatarGate
      await route.fulfill({ response: held })
    }
    const avatarPattern = (url) => url.origin === origin && url.pathname === '/me'
    await page.route(avatarPattern, avatarRoute)
    const patchesBefore = fixture.state.mePatches.length
    await personaGroup.getByRole('button', { name: '白羽' }).click()
    await waitFor(() => fixture.state.mePatches.length > patchesBefore, 'PATCH /me held')
    await go('/settings?section=general', '[data-learning-stage-card]')
    const avatarToggle = page.locator('[data-paper-suite-toggle]')
    assert.equal(await avatarToggle.getAttribute('aria-checked'), 'true')
    await avatarToggle.click()
    await page.locator('[data-learning-stage-save]').click()
    await waitFor(() => fixture.state.profile.paper_suite_enabled === false, 'disable during PATCH /me race')
    releaseAvatar()
    await page.waitForTimeout(400)
    assert.equal(await avatarToggle.getAttribute('aria-checked'), 'false', 'stale PATCH /me must not reopen gate')
    await page.unroute(avatarPattern, avatarRoute)
    await go('/learn?doc=doc_plain', '.note-pane')
    await page.waitForTimeout(250)
    assert.equal(await page.locator('[data-paper-template-insert]').count(), 0)
    assert.equal(await page.locator('[data-paper-matrix-open]').count(), 0)
    assert.deepEqual({ rev: doc('doc_plain').rev, markdown: doc('doc_plain').markdown }, raceDoc, 'companion race must not mutate note')
    console.log('PASS companion PATCH /me race: stale avatar response cannot reopen gate')
    fixture.state.profile = { learning_stage: 'grad_research', paper_suite_enabled: true }
    await context.addInitScript(() => {
      window.__authListeners = []
      window.__fireAuth = (state) => window.__authListeners.forEach((fn) => fn(state))
      const config = { relayUrl: '', relayToken: '', hasRelayToken: false, relayTokenPreview: '', updateUrl: '', autoCheckUpdates: false, aiMode: 'relay', customProvider: 'bailian', customBaseUrl: '', customModel: '', hasCustomApiKey: false, customApiKeyPreview: '', dataDir: '/tmp', appVersion: '1.4.1', platform: 'darwin', arch: 'arm64', packaged: false }
      window.attentionDesktop = {
        platform: 'darwin', getSettings: async () => ({ ...config }), saveSettings: async () => ({ ok: true, restarted: false, settings: { ...config } }),
        testRelay: async () => ({ ok: true, latencyMs: 1, configured: true, models: [] }), openDataDir: async () => {},
        getUpdateState: async () => ({ currentVersion: '1.4.1', phase: 'idle' }), checkForUpdates: async () => ({ currentVersion: '1.4.1', phase: 'idle' }),
        downloadUpdate: async () => ({ currentVersion: '1.4.1', phase: 'idle' }), installAndRestart: async () => ({ ok: true }),
        onUpdateState: () => () => {}, onAuthState: (fn) => { window.__authListeners.push(fn); return () => {} },
      }
    })
    await page.reload({ waitUntil: 'networkidle' })
    await page.locator('.cm-content').waitFor({ timeout: 20000 })
    await page.locator('[data-paper-template-insert]').waitFor({ timeout: 15000 })
    let releaseAuthMe, authMeHeld = false
    const authMeGate = new Promise((resolveReady) => { releaseAuthMe = resolveReady })
    const authMeRoute = async (route) => {
      if (route.request().method() !== 'GET' || authMeHeld) return route.continue()
      authMeHeld = true
      const held = await route.fetch()
      await authMeGate
      await route.fulfill({ response: held })
    }
    const getMePattern = (url) => url.origin === origin && url.pathname === '/me'
    await page.route(getMePattern, authMeRoute)
    const meBeforeAuth = fixture.state.meCalls
    await page.evaluate(() => window.__fireAuth({ loggedIn: true, mode: 'online', user: { user_id: 'lane-b-user', display_name: '林同学', plan: 'pro' } }))
    await waitFor(() => fixture.state.meCalls > meBeforeAuth, 'desktop onAuthState GET /me held')
    await go('/settings?section=general', '[data-learning-stage-card]')
    const desktopToggle = page.locator('[data-paper-suite-toggle]')
    assert.equal(await desktopToggle.getAttribute('aria-checked'), 'true')
    await desktopToggle.click()
    await page.locator('[data-learning-stage-save]').click()
    await waitFor(() => fixture.state.profile.paper_suite_enabled === false, 'disable during desktop auth race')
    releaseAuthMe()
    await page.waitForTimeout(500)
    assert.equal(await desktopToggle.getAttribute('aria-checked'), 'false', 'stale desktop /me must not reopen gate')
    await page.unroute(getMePattern, authMeRoute)
    await go('/learn?doc=doc_plain', '.note-pane')
    await page.waitForTimeout(250)
    assert.equal(await page.locator('[data-paper-template-insert]').count(), 0)
    assert.equal(await page.locator('[data-paper-matrix-open]').count(), 0)
    assert.deepEqual({ rev: doc('doc_plain').rev, markdown: doc('doc_plain').markdown }, raceDoc, 'desktop race must not mutate note')
    console.log('PASS desktop auth-state race: delayed GET /me cannot reopen gate')
    const pageErrors = app.pageErrors.filter((line) => !/^unexpected WebSocket .*\/ws\/tutor\//.test(line))
    assert.deepEqual(pageErrors, [], 'pageerror: ' + pageErrors.join(' | '))
    const consoleErrors = app.consoleErrors.filter((line) => !/413|503|paper-matrix/.test(line))
    assert.deepEqual(consoleErrors, [], 'console error: ' + consoleErrors.join(' | '))
    assert.deepEqual(app.failed, [], 'failed requests: ' + app.failed.join(' | '))
    assert.deepEqual(fixture.state.badRequests, [], 'unexpected 404 requests: ' + fixture.state.badRequests.join(' | '))
    console.log('PASS e2e_v142_paper_matrix (stub): all gates green')
  } finally {
    await context.close()
    await browser.close()
    await fixture.close()
    await shots.cleanup()
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--real-server')) await (await import('./e2e_v142_real.mjs')).runRealServer()
  else await runStub()
}
