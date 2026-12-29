// v1.3.0 Wave 1 Chrome E2E: contract stub by default; --real-server self-hosts Uvicorn SQLite and seeds a quiz work.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { launchChrome, rootDir, watch, webDir } from './e2e_v12_cold.mjs'
const distDir = join(webDir, 'dist')
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.mp4': 'video/mp4', '.wasm': 'application/wasm' }
const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
function deadCodeFree() {
  const studio = join(webDir, 'src/views/studio')
  for (const name of ['FlashcardDeck.tsx', 'QuizRunner.tsx']) assert.equal(existsSync(join(studio, name)), false, name + ' must be deleted')
  const walk = (dir) => readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
  for (const file of walk(join(webDir, 'src')).filter((path) => /\.(ts|tsx)$/.test(path))) {
    const text = readFileSync(file, 'utf8')
    assert.doesNotMatch(text, /FlashcardDeck|QuizRunner/, 'dead import in ' + file)
  }
}
function send(res, status, body, headers = {}) {
  if (body === undefined || body === null) { res.writeHead(status, headers); res.end(); return }
  if (Buffer.isBuffer(body) || typeof body === 'string') { res.writeHead(status, headers); res.end(body); return }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(JSON.stringify(body))
}
async function readBody(req) { let raw = ''; for await (const chunk of req) raw += chunk; if (!raw) return {}; try { return JSON.parse(raw) } catch { return {} } }
function quizContent() {
  return { questions: [
    { id: 'q1', type: 'single', question: 'softmax 的作用是什么？', options: ['把分数变成概率', '按大小排序', '只保留正数'], answer_index: 0, explanation: '归一化。' },
    { id: 'q2', type: 'single', question: '温度升高时分布？', options: ['更尖', '更平', '归零'], answer_index: 1, explanation: '高温更平。' },
    { id: 'q3', type: 'judge', question: '通读时应逐句抄写。', options: ['对', '错'], answer_index: 1, explanation: '只划重点。' },
    { id: 'q4', type: 'fill', question: '事务的 A 是？', options: [], answer_index: 0, accepted_answers: ['原子性'], explanation: 'Atomicity。' },
    { id: 'q5', type: 'single', question: '一张卡片装几件事？', options: ['一件', '一整章', '所有公式'], answer_index: 0, explanation: '一件。' },
    { id: 'q6', type: 'short', question: '用自己的话解释 MVCC。', options: [], answer_index: 0, rubric: '提到版本链与读不阻塞写', explanation: '版本链支撑快照读。' },
  ] }
}
async function startStub() {
  const now = () => new Date().toISOString()
  const token = 'wave1-token'
  const docs = new Map([
    ['doc_db', { id: 'doc_db', parent_id: null, kind: 'note', title: '数据库笔记', tags: ['数据库'], rev: 2, updated_at: now(), markdown: '# 数据库笔记\n\n索引与事务。', breadcrumbs: [{ id: 'doc_db', title: '数据库笔记' }] }],
  ])
  const works = new Map()
  const baseWork = (id, kind, title, extra = {}) => ({ id, studio_kind: kind, title, mode: 'local', source_count: 1, source_refs: ['doc:doc_db'], created_at: now(), updated_at: now(),
    summary: '已完成', schema_version: 2, status: 'ready', rev: 1, content_rev: 5, estimated_calls: 1, actual_calls: 1, error: null,
    content: null, config_json: null, outline_json: null, progress_json: { quiz: null, report: null }, enrollments: [], note_save: null, ...extra })
  works.set('stu_quiz', baseWork('stu_quiz', 'quiz', '数据库测验', { content: quizContent() }))
  works.set('stu_delay', baseWork('stu_delay', 'quiz', '延迟测验', { content: quizContent() }))
  works.set('stu_cards', baseWork('stu_cards', 'flashcards', '数据库闪卡', { content_rev: 1, enrollments: [{ content_rev: 1, indices: [0, 1], source_id: 'src_review_cards' }],
    content: { cards: [{ front: 'A？', back: '甲', tag: '索引' }, { front: 'B？', back: '乙', tag: '事务' }] } }))
  works.set('stu_report', baseWork('stu_report', 'report', '数据库报告', { content_rev: 2, progress_json: { quiz: null, report: { completed_checkpoint_ids: [] } },
    content: { style: 'guide', format: 'interactive', markdown: '## 学习指南\n\n### 归一化', sections: [{ title: '核心', icon: '1', body: '先理解再复述。' }], checkpoints: [{ id: 'cp1', prompt: '能解释 B+ 树吗？', detail: '有序叶子。', options: [] }] } }))
  const state = { token, sources: [
    { source_id: 'src_priv', kind: 'text', title: '私有讲义', url: null, origin: 'imported', compiled: true, unit_count: 4, ownership: 'private' },
    { source_id: 'src_shared', kind: 'video', title: '公开公开课', url: null, origin: 'provided', compiled: true, unit_count: 6, ownership: 'shared' },
    { source_id: 'src_busy', kind: 'pdf', title: '使用中的讲义', url: null, origin: 'imported', compiled: true, unit_count: 2, ownership: 'private' }],
    docs, works, storage_bytes: 50000, storage_limit_bytes: 1073741824, dueTotal: 3, conflictNext: false, delayProgress: false, progressActive: 0, progressMax: 0,
    requests: [], deletes: [], progressCalls: [], enrollCalls: [], saveNoteCalls: [], dueRequests: [], enrollments: [], docSeq: 0,
    day: { local_day: '2026-12-25', tz: 'Asia/Shanghai', mode: 'gentle', rev: 1, running: false, focus_sec: 0, quiz_state: 'none', checked_at: null, items: [
      { item_id: 'it1', source_id: 'src_priv', node_id: 'n1', from: 0, to: 10, through: 0, unit: 'char', budget_sec: 300 },
      { item_id: 'it2', source_id: 'src_priv', node_id: 'n2', from: 0, to: 10, through: 0, unit: 'char', budget_sec: 300 }] } }
  const docMeta = (doc) => ({ id: doc.id, parent_id: doc.parent_id ?? null, kind: doc.kind, title: doc.title, tags: doc.tags ?? [], rev: doc.rev ?? 1, updated_at: doc.updated_at ?? now() })
  const summaryOf = (work) => ({ id: work.id, studio_kind: work.studio_kind, title: work.title, mode: work.mode, source_count: work.source_count,
    created_at: work.created_at, summary: work.summary, schema_version: 2, status: work.status, rev: work.rev,
    updated_at: work.updated_at, estimated_calls: work.estimated_calls, actual_calls: work.actual_calls, error: work.error })
  const makeDoc = (title, markdown) => { const id = 'doc_saved_' + (++state.docSeq); const doc = { id, parent_id: null, kind: 'note', title, tags: [], rev: 1, updated_at: now(), markdown, breadcrumbs: [] }; docs.set(id, doc); return doc }
  async function api(req, res, url, body) {
    const path = url.pathname, query = Object.fromEntries(url.searchParams.entries()), method = req.method
    state.requests.push({ method, path, query, body })
    if (method === 'GET' && path === '/me') return send(res, 200, { user_id: 'wave1_user', email: 'wave1@example.com', display_name: 'Wave1', plan: 'pro_month', plan_until: null,
      quota_month: '2026-12', voice_limit_sec: 3600, voice_used_sec: 0, ai_unlimited: false, ai_used: 0, ai_limit: 100, ai_day: '2026-12-25',
      storage_bytes: state.storage_bytes, storage_limit_bytes: state.storage_limit_bytes, avatar: { vrm_url: '', voice_id: '', persona: { name: '小禾', style: '温暖清晰' } } })
    if (method === 'GET' && path === '/v3/entitlements') return send(res, 200, { plan: 'pro_month', plan_until: null, storage_bytes: state.storage_bytes, storage_limit_bytes: state.storage_limit_bytes,
      ai_used: 0, ai_limit: 100, ai_day: '2026-12-25', ai_unlimited: false, features: { multiple_sources: true, deep_model: true } })
    if (method === 'GET' && (path === '/v3/ai/capabilities' || path === '/v3/studio/capabilities')) return send(res, 200, { configured: true, provider: 'bailian', chat_model: 'qwen-plus', chat_models: [{ id: 'qwen-plus', tag: '推荐' }],
      vision_enabled: true, tts_enabled: true, embedding_enabled: false, image_enabled: true, image_model: 'qwen-image', asr_enabled: false, note_context_limit: 60000, studio_context_limit: 100000,
      ai_mode: 'custom', agent_available: false, agent_route: 'none', text_configured: true, image_configured: false, tts_configured: false })
    if (method === 'GET' && path === '/v3/sources') return send(res, 200, { items: state.sources, next_cursor: null })
    const srcDelete = path.match(/^\/v3\/sources\/([^/]+)$/)
    if (method === 'DELETE' && srcDelete) {
      const id = decodeURIComponent(srcDelete[1]); state.deletes.push({ id, body: body ?? null, query })
      const hit = state.sources.find((s) => s.source_id === id)
      if (!hit) return send(res, 404, { detail: 'source_not_found' })
      if (id === 'src_busy') return send(res, 409, { detail: 'source_in_use' })
      const freed = hit.ownership === 'shared' ? 2048 : 12345
      state.sources = state.sources.filter((s) => s.source_id !== id); state.storage_bytes = Math.max(0, state.storage_bytes - freed)
      return send(res, 200, { source_id: id, action: hit.ownership === 'shared' ? 'removed' : 'deleted', freed_bytes: freed, deleted_nodes: hit.ownership === 'shared' ? 2 : 4, deleted_annotations: 1, deleted_review_logs: 3 })
    }
    if (method === 'GET' && path === '/v3/tags') return send(res, 200, { items: [{ tag: '数据库', count: 1 }], next_cursor: null })
    if (method === 'GET' && path === '/v3/documents/suggest') return send(res, 200, { items: [...docs.values()].map((d) => ({ id: d.id, title: d.title, path: d.title })), next_cursor: null })
    if (method === 'GET' && path === '/v3/documents') return send(res, 200, { items: [...docs.values()].filter((d) => (d.parent_id ?? null) === (query.parent_id ?? null)).map(docMeta), next_cursor: null })
    if (method === 'POST' && path === '/v3/documents') { const doc = makeDoc(String(body.title || '未命名').slice(0, 80), String(body.markdown || '')); docs.set(doc.id, doc); return send(res, 201, doc) }
    const docMatch = path.match(/^\/v3\/documents\/([^/]+)(?:\/(links|backlinks))?$/)
    if (docMatch) {
      if (docMatch[2]) return send(res, 200, { items: [], next_cursor: null })
      const doc = docs.get(decodeURIComponent(docMatch[1]))
      return doc ? send(res, 200, doc) : send(res, 404, { detail: 'document_not_found' })
    }
    if (method === 'GET' && path === '/v3/graph') return send(res, 200, { nodes: [], edges: [], tags: [], stats: { documents: docs.size, sources: state.sources.length, concepts: 0, tags: 0, links: 0 }, folders: [] })
    if (method === 'GET' && path === '/v3/studio/sources') return send(res, 200, { items: [{ ref: 'doc:doc_db', kind: 'note', title: '数据库笔记', chars: 14800, updated_at: now() }, { ref: 'src:priv', kind: 'text', title: '私有讲义', chars: 4000, updated_at: now() }] })
    if (method === 'GET' && path === '/v3/studio/artifacts') return send(res, 200, { items: [...works.values()].map(summaryOf) })
    if (method === 'GET' && path === '/reviews/due') {
      const limit = Number(query.limit || 20); state.dueRequests.push(limit)
      const items = Array.from({ length: Math.min(limit, state.dueTotal) }, (_, i) => ({ node_id: 'n' + i, source_id: 'src_shared', concept_key: 'c' + i, title: '到期 ' + (i + 1), body: '复习内容',
        stability: 2, difficulty: 5, retrievability: 0.5, next_review_at: now(), last_review_at: null, review_count: 1 }))
      return send(res, 200, { items, total: state.dueTotal })
    }
    if (method === 'GET' && path === '/reviews/summary') return send(res, 200, { review_count: 0, distinct_nodes: 0, days: [] })
    if (method === 'GET' && path === '/reviews/calendar') return send(res, 200, { range: query.range || 'week', anchor: query.anchor || state.day.local_day, today: state.day.local_day,
      start: state.day.local_day, end: state.day.local_day, tz: state.day.tz, summary: { due: state.dueTotal, overdue: 0, done: 0, scheduled: state.dueTotal }, days: [] })
    if (method === 'GET' && path === '/v3/study/settings') return send(res, 200, { settings: { mode: 'gentle', minutes: 30, tz: state.day.tz, source_ids: ['src_priv'], reminder: null, recall: true }, rev: 1 })
    if (method === 'POST' && path === '/v3/study/today') return send(res, 200, state.day)
    if (method === 'GET' && path === '/v3/study/activity') return send(res, 200, { year: Number(query.year) || 2026, today: state.day.local_day, tz: state.day.tz, total: 0, active_days: 0, focus_minutes: 0, current_streak: 0, longest_streak: 0, days: [] })
    if (method === 'POST' && path === '/v3/study/progress') {
      const item = state.day.items.find((i) => i.item_id === body.item_id); if (!item) return send(res, 404, { detail: 'task_not_found' })
      item.through = Math.max(item.through, Number(body.through) || 0); state.day.rev += 1; return send(res, 200, state.day)
    }
    if (method === 'POST' && path === '/v3/study/focus') {
      if (body.action === 'start') state.day.running = true; else { state.day.running = false; state.day.focus_sec += 3600 }
      state.day.rev += 1; return send(res, 200, state.day)
    }
    const workMatch = path.match(/^\/v3\/studio\/works\/([^/]+)(?:\/(progress))?$/)
    if (workMatch) {
      const id = decodeURIComponent(workMatch[1]), work = works.get(id)
      if (!work) return send(res, 404, { detail: 'artifact_not_found' })
      if (method === 'GET' && !workMatch[2]) return send(res, 200, work)
      if (method === 'DELETE' && !workMatch[2]) { works.delete(id); return send(res, 204, null) }
      if (method === 'PATCH' && workMatch[2] === 'progress') {
        const entry = { id, base_rev: body.base_rev, progress: body.progress, status: 0 }
        state.progressCalls.push(entry); state.progressActive += 1; state.progressMax = Math.max(state.progressMax, state.progressActive)
        try {
          if (state.delayProgress) { state.delayProgress = false; await new Promise((resolve) => setTimeout(resolve, 450)) }
          if (state.conflictNext) { state.conflictNext = false; work.rev += 10; work.progress_json = { quiz: { cursor: 0, answers: {} }, report: null }; entry.status = 409; return send(res, 409, { detail: 'revision_conflict', current_rev: work.rev }) }
          if (body.base_rev !== work.rev) { entry.status = 409; return send(res, 409, { detail: 'revision_conflict', current_rev: work.rev }) }
          work.progress_json = body.progress; work.rev += 1; work.updated_at = now(); entry.status = 200; return send(res, 200, work)
        } finally { state.progressActive -= 1 }
      }
    }
    const artMatch = path.match(/^\/v3\/studio\/artifacts\/([^/]+)(?:\/(save-note|enroll-fsrs))?$/)
    if (artMatch) {
      const id = decodeURIComponent(artMatch[1]), action = artMatch[2], work = works.get(id)
      if (!work) return send(res, 404, { detail: 'artifact_not_found' })
      if (method === 'GET' && !action) return send(res, 204, null)
      if (method === 'POST' && action === 'enroll-fsrs') {
        state.enrollCalls.push({ id, body })
        const n = work.content?.questions?.length || work.content?.cards?.length || 0
        const picked = [...new Set(Array.isArray(body.indices) ? body.indices : Array.from({ length: n }, (_, i) => i))].sort((a, b) => a - b)
        if (!picked.length || picked.some((i) => !Number.isInteger(i) || i < 0 || i >= n)) return send(res, 422, { detail: 'invalid_indices' })
        const hit = work.enrollments.find((e) => e.content_rev === work.content_rev && e.indices.length === picked.length && e.indices.every((v, i) => v === picked[i]))
        if (hit) return send(res, 200, { source_id: hit.source_id, enrolled: picked.length, already_enrolled: true, rev: work.rev })
        const source_id = 'src_review_' + id + '_' + work.content_rev + '_' + picked.join('_')
        work.enrollments.push({ content_rev: work.content_rev, indices: picked, source_id }); work.rev += 1; work.updated_at = now()
        state.enrollments.push({ id, content_rev: work.content_rev, indices: picked, source_id }); return send(res, 201, { source_id, enrolled: picked.length, already_enrolled: false, rev: work.rev })
      }
      if (method === 'POST' && action === 'save-note') {
        const mode = body.mode === 'copy' ? 'copy' : 'open_or_create'; state.saveNoteCalls.push({ id, mode })
        if (mode !== 'copy' && work.note_save && docs.has(work.note_save.doc_id)) { const doc = docs.get(work.note_save.doc_id); return send(res, 200, { doc_id: doc.id, title: doc.title, already_saved: true, rev: doc.rev }) }
        const doc = makeDoc(work.title.slice(0, 80), '# ' + work.title + '\n\n' + String(work.content?.markdown || work.summary || ''))
        if (mode !== 'copy' || !work.note_save) { work.note_save = { doc_id: doc.id, title: doc.title }; work.rev += 1; work.updated_at = now() }
        return send(res, 201, { doc_id: doc.id, title: doc.title, already_saved: false, rev: doc.rev })
      }
    }
    return send(res, 404, { detail: 'not_found' })
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const path = decodeURIComponent(url.pathname)
      if (path === '/me' || path.startsWith('/v3/') || path.startsWith('/reviews/')) {
        if (req.headers.authorization !== 'Bearer ' + token) return send(res, 401, { detail: 'unauthorized' })
        const body = req.method === 'GET' || req.method === 'DELETE' ? undefined : await readBody(req)
        return await api(req, res, url, body)
      }
      const rel = path === '/' || path === '/index.html' ? 'index.html' : path.replace(/^\/+/, '')
      if (rel.includes('..')) return send(res, 403, 'forbidden', { 'Content-Type': 'text/plain' })
      const file = join(distDir, rel)
      if (!existsSync(file)) return extname(rel) ? send(res, 404, 'not_found', { 'Content-Type': 'text/plain' }) : send(res, 200, readFileSync(join(distDir, 'index.html')), { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' })
      return send(res, 200, readFileSync(file), { 'Content-Type': MIME[extname(rel).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' })
    } catch (err) { send(res, 500, { detail: String(err?.message || err) }) }
  })
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen) })
  return { base: `http://127.0.0.1:${server.address().port}`, state, token, close: () => new Promise((resolveClose) => server.close(resolveClose)) }
}
async function openPage(browser, base, token, extraInit) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
  await context.addInitScript((t) => { localStorage.setItem('lumina_bearer_token', t); localStorage.setItem('lumina.theme', 'light') }, token)
  if (extraInit) await context.addInitScript(extraInit)
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const app = watch(page)
  return { context, page, app }
}
async function runByok(browser, base, token) {
  const byok = await openPage(browser, base, token, () => {
      const config = {
        relayUrl: 'https://study.example.org', relayToken: '', hasRelayToken: true, relayTokenPreview: 'rel••••••9f3a',
        updateUrl: '', autoCheckUpdates: true, aiMode: 'relay', customProvider: 'bailian', customBaseUrl: '', customModel: '',
        hasCustomApiKey: true, customApiKeyPreview: 'sk-••••••Lm4N', dataDir: '~/data', appVersion: '1.3.0',
        platform: 'darwin', arch: 'arm64', packaged: true,
      }
      const update = { currentVersion: '1.3.0', phase: 'available', latestVersion: '1.3.1' }
      window.calls = []
      window.attentionDesktop = {
        getSettings: async () => ({ ...config }),
        saveSettings: async (patch) => { window.calls.push(['save', patch]); Object.assign(config, patch); return { ok: true, restarted: true, settings: { ...config } } },
        testRelay: async () => ({ ok: true, latencyMs: 20, configured: true, models: ['qwen'] }),
        testAi: async () => ({ ok: true, latencyMs: 25, configured: true, models: ['deepseek-chat'] }),
        revealSecret: async () => 'secret',
        openDataDir: async () => {},
        getUpdateState: async () => update,
        checkForUpdates: async () => update,
        downloadUpdate: async () => update,
        installAndRestart: async () => ({ ok: true }),
        onUpdateState: () => () => {},
      }
    })
    const b = byok.page
    await b.goto(base + '/#/settings', { waitUntil: 'networkidle' }); await b.locator('.settings-center').waitFor()
    await b.locator('.sc-sidebar [data-settings-nav="ai-accounts"]').click(); await b.locator('[data-settings-section="ai-accounts"]').waitFor()
    const boundary = await b.locator('[data-settings-section="ai-accounts"]').innerText()
    for (const needle of ['文本模型直连', '文件、目录、联网 Agent', 'v1.3.0', '不新增第二套 Agent', '元数据', '图片理解', 'vision_enabled', '64 页', '1000 页', '不免会员', 'plan 到期', '中心功能门槛', '中转服务与 BYOK']) {
      assert.ok(boundary.includes(needle), 'settings missing: ' + needle)
    }
    await b.getByRole('tab', { name: '自有 AI（自带 Key）' }).click(); await b.locator('[data-preset="deepseek"]').click()
    await b.getByLabel('API 密钥', { exact: true }).fill('sk-wave1-key-123456')
    await b.locator('[data-ai-save]').click(); await b.locator('.sc-alert.is-ok').filter({ hasText: '设置已保存' }).waitFor()
    let calls = await b.evaluate(() => window.calls)
    assert.equal(calls.length, 1)
    assert.equal(calls[0][1].aiMode, 'custom'); assert.equal(calls[0][1].customApiKey, 'sk-wave1-key-123456')
    // Second entry uses the same bridge config and saves once.
    await b.locator('[data-back-to-app]').click(); await b.locator('.rail').waitFor()
    await b.evaluate(() => window.dispatchEvent(new Event('attention:open-desktop-settings'))); await b.locator('.desktop-panel').waitFor()
    const panel = b.locator('.desktop-panel')
    await panel.getByRole('tab', { name: '自有 AI（自带 Key）' }).waitFor()
    assert.equal(await panel.getByRole('tab', { name: '自有 AI（自带 Key）' }).getAttribute('aria-selected'), 'true')
    const panelText = await panel.innerText()
    for (const needle of ['文本模型直连', '文件、目录、联网 Agent', 'vision_enabled', '64 页', '1000 页', '不免会员']) assert.ok(panelText.includes(needle), 'desktop panel missing: ' + needle)
    await panel.getByLabel('默认模型（可选）').fill('deepseek-reasoner')
    await panel.getByRole('button', { name: '保存设置', exact: true }).click(); await panel.getByText('设置已保存').waitFor()
    calls = await b.evaluate(() => window.calls)
    assert.equal(calls.length, 2)
    assert.equal(calls[1][1].aiMode, 'custom'); assert.equal(calls[1][1].customModel, 'deepseek-reasoner')
    assert.deepEqual(byok.app.pageErrors, [], 'byok pageerror: ' + byok.app.pageErrors.join(' | '))
    assert.deepEqual(byok.app.consoleErrors, [], 'byok console error: ' + byok.app.consoleErrors.join(' | '))
    await byok.context.close()
    console.log('PASS wave1 byok: boundary copy + capabilities, settings/desktop share one save path')
}
async function runStub() {
  deadCodeFree()
  const stub = await startStub(), browser = await launchChrome()
  try {
    // ---------- Today: /reviews/due?limit=1, task confirm, focus finish, navigation ----------
    const today = await openPage(browser, stub.base, stub.token)
    await today.page.goto(stub.base + '/#/today', { waitUntil: 'networkidle' })
    await today.page.locator('.study-page').waitFor(); await today.page.getByText('今天还有 3 张到期').waitFor()
    assert.ok(stub.state.dueRequests.includes(1), 'TodayView must request /reviews/due?limit=1')
    assert.ok(stub.state.requests.some((r) => r.path === '/reviews/due' && r.query.limit === '1'))
    await today.page.getByRole('button', { name: '确认读完本段', exact: true }).click(); const backReview = today.page.getByRole('button', { name: '去复习（3）', exact: true }); await backReview.waitFor(); await backReview.click()
    await today.page.waitForFunction(() => location.hash.startsWith('#/review'))
    await today.page.goto(stub.base + '/#/today', { waitUntil: 'networkidle' })
    await today.page.locator('.study-page').waitFor()
    stub.state.dueTotal = 0
    await today.page.getByRole('button', { name: '确认读完本段', exact: true }).click(); await today.page.getByText('今日复习已完成').waitFor()
    stub.state.dueTotal = 2
    await today.page.evaluate(() => {
      const real = window.setTimeout.bind(window)
      window.__fastPomodoro = true
      window.setTimeout = (fn, ms, ...args) => real(fn, window.__fastPomodoro && typeof ms === 'number' && ms >= 5000 ? 20 : ms, ...args)
    })
    const dueCallsBefore = stub.state.dueRequests.length
    await today.page.getByRole('button', { name: '开始', exact: true }).click()
    await today.page.locator('.pomo-review').getByRole('button', { name: '去复习（2）', exact: true }).waitFor()
    assert.ok(stub.state.dueRequests.length > dueCallsBefore, 'natural pomodoro done refreshes due total')
    await today.page.locator('.pomo-review').getByRole('button', { name: '去复习（2）', exact: true }).click()
    await today.page.waitForFunction(() => location.hash.startsWith('#/review'))
    assert.deepEqual(today.app.pageErrors, [], 'today pageerror: ' + today.app.pageErrors.join(' | '))
    assert.deepEqual(today.app.consoleErrors, [], 'today console error: ' + today.app.consoleErrors.join(' | '))
    await today.context.close()
    console.log('PASS wave1 today: due limit=1, task/focus review prompts N=3/N=0/N=2, navigation')
    // ---------- Library delete: confirm, freed_bytes, list/quota refresh, shared & failure ----------
    const lib = await openPage(browser, stub.base, stub.token, () => {
      localStorage.setItem('lumina:pinned:wave1_user', JSON.stringify([{ kind: 'source', id: 'src_priv' }]))
    })
    await lib.page.goto(stub.base + '/#/learn', { waitUntil: 'networkidle' })
    await lib.page.locator('.library-v8').waitFor(); await lib.page.locator('.library-v8').getByText('私有讲义').first().waitFor()
    await lib.page.getByRole('button', { name: '删除资料 私有讲义', exact: true }).click()
    const deleteDialog = lib.page.getByRole('dialog')
    await deleteDialog.getByText('会同时删除该资料在本账号中的阅读位置、批注、笔迹和复习记录，无法恢复').waitFor()
    const delResponse = lib.page.waitForResponse((res) => res.url().endsWith('/v3/sources/src_priv') && res.request().method() === 'DELETE')
    await deleteDialog.getByRole('button', { name: '确认删除', exact: true }).click()
    assert.equal((await delResponse).status(), 200)
    await lib.page.locator('.toast').filter({ hasText: '12345' }).waitFor()
    await lib.page.locator('.library-sources').getByText('私有讲义').waitFor({ state: 'detached' })
    await lib.page.getByText(/37 KiB/).waitFor()
    assert.equal(stub.state.deletes[0].body, null); assert.equal(stub.state.deletes[0].query && Object.keys(stub.state.deletes[0].query).length, 0)
    // Shared removal keeps the public course and only clears the requesting account's cache.
    await lib.page.evaluate(() => {
      const meta = JSON.stringify([{ id: 'src_shared', title: '公开公开课', kind: 'video', url: null }])
      localStorage.setItem('lumina.sources.jwt.wave1_user', meta)
      localStorage.setItem('lumina.sources.jwt.peer_user', meta)
    })
    await lib.page.getByRole('button', { name: '从我的库移除 公开公开课', exact: true }).click()
    await lib.page.getByText(/公开课程本体仍保留/).waitFor()
    const sharedResponse = lib.page.waitForResponse((res) => res.url().endsWith('/v3/sources/src_shared') && res.request().method() === 'DELETE')
    await lib.page.getByRole('dialog').getByRole('button', { name: '确认移除', exact: true }).click()
    const sharedJson = await (await sharedResponse).json()
    assert.equal(sharedJson.action, 'removed'); assert.equal(sharedJson.freed_bytes, 2048)
    await lib.page.locator('.toast').filter({ hasText: '2048' }).waitFor()
    await lib.page.getByText(/35 KiB/).waitFor()
    const caches = await lib.page.evaluate(() => ['jwt.wave1_user', 'jwt.peer_user'].map((s) => JSON.parse(localStorage.getItem('lumina.sources.' + s) || '[]').length))
    assert.deepEqual(caches, [0, 1])
    // Failure keeps the row and shows a readable error.
    await lib.page.getByRole('button', { name: '删除资料 使用中的讲义', exact: true }).click()
    await lib.page.getByRole('dialog').getByRole('button', { name: '确认删除', exact: true }).click()
    await lib.page.getByRole('alert').filter({ hasText: '仍被其他账号使用' }).waitFor()
    assert.ok(await lib.page.locator('.library-sources').getByText('使用中的讲义').count() > 0)
    await lib.page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
    assert.deepEqual(lib.app.pageErrors, [], 'library pageerror: ' + lib.app.pageErrors.join(' | '))
    assert.equal(lib.app.consoleErrors.length, 1, 'only the intentional 409 is logged: ' + lib.app.consoleErrors.join(' | '))
    assert.match(lib.app.consoleErrors[0], /409.*src_busy/)
    await lib.context.close()
    console.log('PASS wave1 delete: private/shared confirm, freed_bytes, list+quota refresh, failure keeps row')
    // ---------- Studio: short excluded, progress debounce/restore/409, enroll, saved note, cards reopen ----------
    const studio = await openPage(browser, stub.base, stub.token)
    const p = studio.page
    await p.goto(stub.base + '/#/studio?artifact=stu_quiz', { waitUntil: 'networkidle' })
    await p.locator('.studio-sheet').waitFor()
    await p.locator('.studio-quiz').waitFor()
    await p.getByText(/得分 0 \/ 5/).waitFor()
    await p.getByRole('button', { name: '把分数变成概率', exact: true }).click()
    await p.getByText(/得分 1 \/ 5/).waitFor()
    await p.getByRole('button', { name: '下一题', exact: true }).click()
    await p.getByRole('button', { name: '更尖', exact: true }).click()
    for (let i = 0; i < 4; i++) await p.getByRole('button', { name: '下一题', exact: true }).click()
    await p.getByText('第 6 / 6 题').waitFor(); await p.getByLabel('简答作答').fill('MVCC 用版本链让读不阻塞写')
    await p.getByRole('button', { name: '提交本题', exact: true }).click()
    await p.locator('.quiz-self-rate').getByText('待自评', { exact: true }).waitFor()
    await p.getByText(/简答待自评 1/).waitFor()
    await p.getByText(/得分 1 \/ 5/).waitFor()
    await p.getByRole('button', { name: '需要复习', exact: true }).click()
    await p.getByText(/简答待自评 0/).waitFor()
    for (let i = 0; i < 20 && stub.state.progressCalls.length < 1; i++) await wait(100)
    assert.equal(stub.state.progressCalls.length, 1)
    const firstPatch = stub.state.progressCalls[0]
    assert.equal(firstPatch.base_rev, 1)
    assert.equal(firstPatch.progress.quiz.cursor, 5)
    assert.equal(firstPatch.progress.report, null)
    assert.deepEqual(firstPatch.progress.quiz.answers.q1.picked, [0])
    assert.equal(firstPatch.progress.quiz.answers.q6.self_rating, 'needs_review')
    assert.equal(firstPatch.progress.quiz.answers.q6.text, 'MVCC 用版本链让读不阻塞写')
    assert.equal(firstPatch.progress.quiz.answers.q2.self_rating, null)
    await p.getByRole('button', { name: '错题加入复习', exact: true }).click()
    await p.getByRole('button', { name: '已加入，去复习', exact: true }).waitFor()
    assert.deepEqual(stub.state.enrollCalls[0].body, { indices: [1, 5] })
    // Reopen restores cursor, answers, self-rating and enrollment from progress_json/enrollments.
    await p.reload({ waitUntil: 'networkidle' })
    await p.locator('.studio-quiz').waitFor()
    await p.getByText('第 6 / 6 题').waitFor()
    await p.locator('.quiz-self-rate').getByText('需要复习', { exact: true }).first().waitFor()
    await p.getByRole('button', { name: '已加入，去复习', exact: true }).waitFor()
    assert.equal(await p.getByRole('button', { name: '错题加入复习', exact: true }).count(), 0)
    // 409 keeps local draft and refreshes live rev.
    const patchCount = stub.state.progressCalls.length
    stub.state.conflictNext = true
    await p.getByRole('button', { name: '达到要点', exact: true }).click()
    for (let i = 0; i < 30 && stub.state.progressCalls.length < patchCount + 1; i++) await wait(100)
    await p.locator('.toast').filter({ hasText: '本地修改已保留' }).waitFor()
    await p.locator('.quiz-self-rate').getByRole('button', { name: '达到要点', exact: true }).waitFor()
    assert.equal(await p.locator('.quiz-self-rate').getByRole('button', { name: '达到要点', exact: true }).getAttribute('aria-pressed'), 'true')
    assert.equal(stub.state.works.get('stu_quiz').rev, 13)
    await p.getByRole('button', { name: '保留我的进度并重试保存', exact: true }).click(); await p.locator('.studio-conflict').waitFor({ state: 'hidden' }); await p.locator('.studio-sheet').getByRole('button', { name: '关闭', exact: true }).click()
    const delayStart = stub.state.progressCalls.length
    stub.state.delayProgress = true
    await p.goto(stub.base + '/#/studio?artifact=stu_delay', { waitUntil: 'networkidle' })
    await p.locator('.studio-quiz').waitFor()
    await p.getByRole('button', { name: '下一题', exact: true }).click()
    for (let i = 0; i < 20 && stub.state.progressCalls.length === delayStart; i++) await wait(100)
    assert.equal(stub.state.progressCalls.length, delayStart + 1)
    await p.getByRole('button', { name: '下一题', exact: true }).click()
    await p.locator('.studio-sheet').getByRole('button', { name: '关闭', exact: true }).click()
    await p.locator('.studio-sheet').waitFor({ state: 'detached' })
    const delayed = stub.state.progressCalls.slice(delayStart)
    assert.deepEqual(delayed.map((c) => [c.base_rev, c.progress.quiz.cursor, c.status]), [[1, 1, 200], [2, 2, 200]])
    assert.equal(stub.state.progressMax, 1)
    assert.equal(stub.state.works.get('stu_delay').progress_json.quiz.cursor, 2)
    // Reopened pre-enrolled cards navigate directly to review without re-enrolling.
    const enrollBeforeCards = stub.state.enrollCalls.length
    await p.goto(stub.base + '/#/studio?artifact=stu_cards', { waitUntil: 'networkidle' })
    await p.locator('.studio-cards').waitFor()
    await p.getByRole('button', { name: '已加入，去复习', exact: true }).click()
    await p.waitForFunction(() => location.hash.startsWith('#/review'))
    assert.equal(stub.state.enrollCalls.length, enrollBeforeCards)
    // Save note open_or_create, open real doc, then copy without overwriting mapping.
    await p.goto(stub.base + '/#/studio?artifact=stu_report', { waitUntil: 'networkidle' })
    await p.locator('.studio-sheet').waitFor()
    await p.getByRole('button', { name: '保存到笔记', exact: true }).click()
    await p.getByRole('button', { name: '打开已存笔记', exact: true }).waitFor()
    await p.getByRole('button', { name: '另存副本', exact: true }).waitFor()
    assert.deepEqual(stub.state.saveNoteCalls[0], { id: 'stu_report', mode: 'open_or_create' })
    await p.getByRole('button', { name: '打开已存笔记', exact: true }).click()
    await p.waitForFunction(() => location.hash.startsWith('#/learn') && location.hash.includes('doc=doc_saved_1'))
    await wait(150)
    await p.goto(stub.base + '/#/studio?artifact=stu_report', { waitUntil: 'networkidle' })
    await p.locator('.studio-sheet').waitFor()
    await p.getByRole('button', { name: '另存副本', exact: true }).click()
    await p.getByRole('dialog').getByRole('button', { name: '确认另存副本', exact: true }).click()
    await p.locator('.toast').filter({ hasText: '已另存副本' }).waitFor()
    assert.deepEqual(stub.state.saveNoteCalls.at(-1), { id: 'stu_report', mode: 'copy' })
    assert.equal(stub.state.works.get('stu_report').note_save.doc_id, 'doc_saved_1')
    await p.getByRole('button', { name: '打开已存笔记', exact: true }).click()
    await p.waitForFunction(() => location.hash.includes('doc=doc_saved_1'))
    assert.deepEqual(studio.app.pageErrors, [], 'studio pageerror: ' + studio.app.pageErrors.join(' | '))
    assert.equal(studio.app.consoleErrors.length, 1, 'only the intentional 409 is logged: ' + studio.app.consoleErrors.join(' | '))
    assert.match(studio.app.consoleErrors[0], /409.*stu_quiz/)
    await studio.context.close()
    console.log('PASS wave1 studio: short excluded, debounce+flush, 409 draft, enroll idempotent/reopen, saved note/copy')
    await runByok(browser, stub.base, stub.token)
  } finally {
    await browser.close()
    await stub.close()
  }
}
const enc = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (secret, sub) => {
  const body = [enc({ alg: 'HS256', typ: 'JWT' }), enc({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })].join('.')
  return body + '.' + createHmac('sha256', secret).update(body).digest('base64url')
}
async function api(base, token, path, { method = 'GET', body } = {}) {
  const res = await fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const text = await res.text(); let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  return { status: res.status, data }
}
const SEED_PY = `
from lumina import db, studio_store
conn=db.connect(); db.init_db(conn); db.ensure_user(conn,'wave1_user'); now=db.fmt(db.now())
def q(i,t,text,opts,ans,acc=None,rubric=None):
    d=dict(id=i,type=t,question=text,options=opts,answer_index=ans,explanation='解析',trap_tag='要点')
    if acc: d['accepted_answers']=acc
    if rubric: d['rubric']=rubric
    return d
qs=[q('q1','single','softmax 的作用是什么？',['把分数变成概率','按大小排序','只保留正数'],0),
    q('q2','single','温度升高时分布？',['更尖','更平','归零'],1),
    q('q3','judge','通读时应逐句抄写。',['对','错'],1),
    q('q4','fill','事务的 A 是？',[],0,['原子性']),
    q('q5','single','一张卡片装几件事？',['一件','一整章','所有公式'],0),
    q('q6','short','用自己的话解释 MVCC。',[],0,None,'提到版本链与读不阻塞写')]
work=dict(schema_version=2,id='stu_real_quiz',studio_kind='quiz',title='真实联调测验',mode='local',status='ready',rev=1,content_rev=5,source_refs=[],source_count=0,created_at=now,updated_at=now,summary='',content={'questions':qs},config_json={},outline_json=None,estimated_calls=0,actual_calls=0,error=None,progress_json={'quiz':None,'report':None},enrollments=[],note_save=None)
studio_store.insert((conn,{'id':'wave1_user'}),work)
`
async function startReal() {
  const dir = await mkdtemp(join(tmpdir(), 'wave1-real-')), secret = randomBytes(24).toString('hex')
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(LUMINA_|OPENAI_|DASHSCOPE_|BAILIAN_|ATTENTION_|LIVEKIT_|PG)|proxy/i.test(key))),
    LUMINA_DATABASE_URL: join(dir, 'lumina.sqlite3'), LUMINA_LIBRARY_DIR: join(dir, 'library'),
    LUMINA_STATIC_DIR: distDir, LUMINA_JWT_SECRET: secret, PYTHONUTF8: '1',
  }
  const python = join(rootDir, '.venv/bin/python')
  const seeded = spawnSync(python, ['-c', SEED_PY], { cwd: rootDir, env, encoding: 'utf8' })
  assert.equal(seeded.status, 0, 'seed failed: ' + seeded.stderr)
  const child = spawn(python, ['-m', 'uvicorn', 'lumina.app:app', '--host', '127.0.0.1', '--port', '0', '--no-use-colors', '--no-access-log'], { cwd: rootDir, env, stdio: ['ignore', 'ignore', 'pipe'] })
  let log = ''
  const base = await new Promise((resolveBase, reject) => {
    const timer = setTimeout(() => reject(Error(log || 'uvicorn start timeout')), 30000)
    child.stderr.on('data', (chunk) => { log = (log + chunk).slice(-8000); const hit = log.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/); if (hit) { clearTimeout(timer); resolveBase(hit[1]) } })
    child.once('exit', (code) => { clearTimeout(timer); reject(Error('uvicorn exit ' + code + '\n' + log)) })
    child.once('error', reject)
  })
  return {
    base, secret, log: () => log,
    async close() {
      if (child.exitCode === null && !child.signalCode) { const done = new Promise((resolveExit) => child.once('exit', resolveExit)); child.kill(); const force = setTimeout(() => child.kill('SIGKILL'), 5000); await done; clearTimeout(force) }
      await rm(dir, { recursive: true, force: true })
    },
  }
}
function usageText(value) {
  if (value >= 1024 ** 3) return (value / 1024 ** 3).toFixed(1) + ' GiB'
  if (value >= 1024 ** 2) return (value / 1024 ** 2).toFixed(value >= 10 * 1024 ** 2 ? 0 : 1) + ' MiB'
  return value >= 1024 ? Math.round(value / 1024) + ' KiB' : Math.max(0, Math.round(value)) + ' B'
}
async function runReal() {
  deadCodeFree()
  const real = await startReal(), browser = await launchChrome(), { base, secret } = real
  const tokenA = jwt(secret, 'wave1_user'), tokenB = jwt(secret, 'peer_user'), tag = base.slice(-5) + '_' + Date.now().toString(36).slice(-4)
  const privTitle = '真实私有讲义 ' + tag, sharedTitle = '真实公开课 ' + tag, todayTitle = '今日资料 ' + tag, workId = 'stu_real_quiz'
  try {
    const priv = await api(base, tokenA, '/v3/sources', { method: 'POST', body: { kind: 'article', title: privTitle, text: Array.from({ length: 400 }, (_, i) => `折射定律描述了入射角与折射角的关系，第 ${i} 条要点用于配额释放校验。`).join('\n\n') } }); assert.equal(priv.status, 201, JSON.stringify(priv.data))
    const course = { kind: 'course', title: sharedTitle, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', text: '[0-12] 极限：函数趋近的值。\n\n[12-28] 导数：瞬时变化率。' }
    const shared = await api(base, tokenA, '/sources', { method: 'POST', body: course }); assert.equal(shared.status, 201, JSON.stringify(shared.data))
    const sharedB = await api(base, tokenB, '/sources', { method: 'POST', body: course }); assert.equal(sharedB.status, 200); assert.equal(sharedB.data.source_id, shared.data.source_id)
    const todaySrc = await api(base, tokenA, '/v3/sources', { method: 'POST', body: { kind: 'article', title: todayTitle, text: Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 段学习内容：数据库把读写一行拆成页、索引与日志三条线索，缓冲区与事务共同保证持久性和隔离性。`).join('\n\n') } }); assert.equal(todaySrc.status, 201)
    const prefs = await api(base, tokenA, '/v3/study/settings'); assert.equal(prefs.status, 200)
    const patched = await api(base, tokenA, '/v3/study/settings', { method: 'PATCH', body: { ...prefs.data.settings, base_rev: prefs.data.rev, source_ids: [todaySrc.data.source_id] } })
    assert.equal(patched.status, 200, JSON.stringify(patched.data))
    const day = await api(base, tokenA, '/v3/study/today', { method: 'POST', body: {} }); assert.equal(day.status, 200); assert.ok(day.data.items.some((item) => 'item_id' in item))
    // 1. Real delete UI: private delete + quota release; shared removal keeps shared row for peer.
    const beforeMe = await api(base, tokenA, '/me'), lib = await openPage(browser, base, tokenA)
    const lp = lib.page
    await lp.goto(base + '/#/learn', { waitUntil: 'networkidle' }); await lp.locator('.library-v8').waitFor(); await lp.locator('.library-sources').getByText(privTitle).waitFor()
    await lp.getByRole('button', { name: '删除资料 ' + privTitle, exact: true }).click()
    await lp.getByRole('dialog').getByText('会同时删除该资料在本账号中的阅读位置、批注、笔迹和复习记录，无法恢复').waitFor()
    const delWait = lp.waitForResponse((res) => res.url().endsWith('/v3/sources/' + priv.data.source_id) && res.request().method() === 'DELETE')
    await lp.getByRole('dialog').getByRole('button', { name: '确认删除', exact: true }).click()
    const delRes = await delWait, delBody = await delRes.json(); assert.equal(delRes.status(), 200)
    assert.deepEqual(Object.keys(delBody).sort(), ['action', 'deleted_annotations', 'deleted_nodes', 'deleted_review_logs', 'freed_bytes', 'source_id'])
    assert.equal(delBody.action, 'deleted'); assert.ok(delBody.freed_bytes > 0 && delBody.deleted_nodes > 0)
    await lp.locator('.toast').filter({ hasText: String(delBody.freed_bytes) }).waitFor()
    await lp.locator('.library-sources').getByText(privTitle).waitFor({ state: 'detached' })
    const afterMe = await api(base, tokenA, '/me'); assert.equal(afterMe.data.storage_bytes, beforeMe.data.storage_bytes - delBody.freed_bytes)
    await lp.waitForFunction((expected) => (document.querySelector('.sidebar-usage')?.textContent ?? '').includes(expected), usageText(afterMe.data.storage_bytes))
    await lp.getByRole('button', { name: '从我的库移除 ' + sharedTitle, exact: true }).click(); await lp.getByText(/公开课程本体仍保留/).waitFor()
    const sharedWait = lp.waitForResponse((res) => res.url().endsWith('/v3/sources/' + shared.data.source_id) && res.request().method() === 'DELETE')
    await lp.getByRole('dialog').getByRole('button', { name: '确认移除', exact: true }).click()
    const sharedRes = await sharedWait, sharedJson = await sharedRes.json(); assert.equal(sharedRes.status(), 200); assert.equal(sharedJson.action, 'removed'); assert.ok(sharedJson.deleted_nodes > 0 && sharedJson.freed_bytes > 0)
    await lp.locator('.toast').filter({ hasText: String(sharedJson.freed_bytes) }).waitFor(); await lp.locator('.library-sources').getByText(sharedTitle).waitFor({ state: 'detached' })
    assert.equal((await api(base, tokenA, '/v3/sources/' + shared.data.source_id)).status, 404); assert.equal((await api(base, tokenB, '/v3/sources/' + shared.data.source_id)).status, 200)
    assert.equal((await api(base, tokenB, '/v3/sources')).data.items.find((item) => item.source_id === shared.data.source_id)?.ownership, 'shared')
    assert.deepEqual(lib.app.pageErrors, [], 'real delete pageerror'); assert.deepEqual(lib.app.consoleErrors, [], 'real delete console error')
    await lib.context.close(); console.log('PASS real delete: private freed_bytes+quota, shared removed keeps shared row for peer')
    // 2. Real Studio UI: short excluded, pending/needs_review, progress restore, 409 draft, enroll replay, note open/copy.
    const st = await openPage(browser, base, tokenA), p = st.page, reqs = []
    p.on('request', (req) => reqs.push(req.url()))
    await p.goto(base + '/#/studio?artifact=' + workId, { waitUntil: 'networkidle' }); await p.locator('.studio-quiz').waitFor(); await p.getByText(/得分 0 \/ 5/).waitFor()
    await p.getByRole('button', { name: '把分数变成概率', exact: true }).click(); await p.getByText(/得分 1 \/ 5/).waitFor()
    await p.getByRole('button', { name: '下一题', exact: true }).click(); await p.getByRole('button', { name: '更尖', exact: true }).click()
    for (let i = 0; i < 4; i++) await p.getByRole('button', { name: '下一题', exact: true }).click()
    await p.getByText('第 6 / 6 题').waitFor(); await p.getByLabel('简答作答').fill('MVCC 用版本链让读不阻塞写')
    await p.getByRole('button', { name: '提交本题', exact: true }).click()
    await p.locator('.quiz-self-rate').getByText('待自评', { exact: true }).waitFor(); await p.getByText(/简答待自评 1/).waitFor(); await p.getByText(/得分 1 \/ 5/).waitFor()
    await p.getByRole('button', { name: '需要复习', exact: true }).click(); await p.getByText(/简答待自评 0/).waitFor()
    let work
    for (let i = 0; i < 40; i++) { work = (await api(base, tokenA, '/v3/studio/works/' + workId)).data; if (work.progress_json?.quiz?.answers?.q6?.self_rating === 'needs_review') break; await wait(100) }
    assert.equal(work.progress_json.quiz.cursor, 5); assert.equal(work.progress_json.report, null); assert.deepEqual(work.progress_json.quiz.answers.q1.picked, [0]); assert.equal(work.progress_json.quiz.answers.q1.self_rating, null)
    assert.equal(work.progress_json.quiz.answers.q6.text, 'MVCC 用版本链让读不阻塞写')
    const enrollBefore = reqs.filter((url) => url.includes('/enroll-fsrs')).length
    await p.getByRole('button', { name: '错题加入复习', exact: true }).click(); await p.getByRole('button', { name: '已加入，去复习', exact: true }).waitFor()
    work = (await api(base, tokenA, '/v3/studio/works/' + workId)).data
    const enrollment = work.enrollments.at(-1); assert.equal(enrollment.content_rev, 5); assert.deepEqual(enrollment.indices, [1, 5])
    const replay = await api(base, tokenA, '/v3/studio/artifacts/' + workId + '/enroll-fsrs', { method: 'POST', body: { indices: [5, 1] } }); assert.equal(replay.status, 200); assert.equal(replay.data.already_enrolled, true); assert.equal(replay.data.source_id, enrollment.source_id); assert.equal(replay.data.rev, work.rev)
    await p.reload({ waitUntil: 'networkidle' }); await p.locator('.studio-quiz').waitFor()
    await p.getByText('第 6 / 6 题').waitFor(); await p.locator('.quiz-self-rate').getByText('需要复习', { exact: true }).first().waitFor()
    await p.getByRole('button', { name: '已加入，去复习', exact: true }).click(); await p.waitForFunction(() => location.hash.startsWith('#/review'))
    assert.equal(reqs.filter((url) => url.includes('/enroll-fsrs')).length, enrollBefore + 1)
    await p.goto(base + '/#/studio?artifact=' + workId, { waitUntil: 'networkidle' }); await p.reload({ waitUntil: 'networkidle' }); await p.locator('.studio-quiz').waitFor()
    work = (await api(base, tokenA, '/v3/studio/works/' + workId)).data
    const ext = await api(base, tokenA, '/v3/studio/works/' + workId + '/progress', { method: 'PATCH', body: { base_rev: work.rev, progress: { quiz: { cursor: 0, answers: {} }, report: null } } }); assert.equal(ext.status, 200)
    await p.locator('.quiz-self-rate').getByRole('button', { name: '达到要点', exact: true }).click()
    await p.locator('.toast').filter({ hasText: '本地修改已保留' }).waitFor(); assert.equal(await p.locator('.quiz-self-rate').getByRole('button', { name: '达到要点', exact: true }).getAttribute('aria-pressed'), 'true')
    assert.match(await p.locator('.studio-quiz .studio-kicker').innerText(), /第 6 \/ 6 题/); assert.equal((await api(base, tokenA, '/v3/studio/works/' + workId)).data.progress_json.quiz.cursor, 0)
    await p.getByRole('button', { name: '保留我的进度并重试保存', exact: true }).click(); await p.locator('.studio-conflict').waitFor({ state: 'hidden' })
    const noteWait = p.waitForResponse((res) => res.url().includes('/save-note') && res.request().method() === 'POST')
    await p.getByRole('button', { name: '保存到笔记', exact: true }).click()
    const noteRes = await noteWait, noteJson = await noteRes.json(); assert.equal(noteRes.status(), 201); assert.equal(noteRes.request().postDataJSON().mode, 'open_or_create'); assert.equal(noteJson.already_saved, false)
    await p.getByRole('button', { name: '打开已存笔记', exact: true }).waitFor(); await p.getByRole('button', { name: '另存副本', exact: true }).waitFor()
    const noteReplay = await api(base, tokenA, '/v3/studio/artifacts/' + workId + '/save-note', { method: 'POST', body: { mode: 'open_or_create' } }); assert.equal(noteReplay.status, 200); assert.equal(noteReplay.data.already_saved, true); assert.equal(noteReplay.data.doc_id, noteJson.doc_id)
    await p.getByRole('button', { name: '另存副本', exact: true }).click(); const copyWait = p.waitForResponse((res) => res.url().includes('/save-note') && res.request().method() === 'POST')
    await p.getByRole('dialog').getByRole('button', { name: '确认另存副本', exact: true }).click()
    const copyRes = await copyWait, copyJson = await copyRes.json(); assert.equal(copyRes.status(), 201); assert.equal(copyRes.request().postDataJSON().mode, 'copy'); assert.equal(copyJson.already_saved, false); assert.notEqual(copyJson.doc_id, noteJson.doc_id)
    await p.locator('.toast').filter({ hasText: '已另存副本' }).waitFor(); assert.equal((await api(base, tokenA, '/v3/studio/works/' + workId)).data.note_save.doc_id, noteJson.doc_id)
    const docWait = p.waitForResponse((res) => new URL(res.url()).pathname === '/v3/documents/' + noteJson.doc_id && res.request().method() === 'GET'); await p.getByRole('button', { name: '打开已存笔记', exact: true }).click()
    await p.waitForFunction((id) => location.hash.startsWith('#/learn') && location.hash.includes('doc=' + id), noteJson.doc_id); const docRes = await docWait; await docRes.finished(); assert.equal(docRes.status(), 200); assert.equal((await api(base, tokenA, '/v3/documents/' + noteJson.doc_id)).status, 200)
    assert.equal((await api(base, tokenA, '/v3/sources/' + enrollment.source_id, { method: 'DELETE' })).status, 200); assert.equal((await api(base, tokenA, '/v3/documents/' + noteJson.doc_id + '?base_rev=1', { method: 'DELETE' })).status, 204)
    const pruned = await api(base, tokenA, '/v3/studio/works/' + workId); assert.equal(pruned.data.note_save, null); assert.deepEqual(pruned.data.enrollments, [])
    await p.goto(base + '/#/studio?artifact=' + workId, { waitUntil: 'networkidle' }); await p.reload({ waitUntil: 'networkidle' }); await p.locator('.studio-sheet').waitFor()
    await p.getByRole('button', { name: '保存到笔记', exact: true }).waitFor()
    assert.equal(await p.getByRole('button', { name: '打开已存笔记', exact: true }).count(), 0); await p.locator('.studio-quiz').waitFor()
    const rebuiltNote = p.waitForResponse((res) => res.url().includes('/save-note') && res.request().method() === 'POST'); await p.getByRole('button', { name: '保存到笔记', exact: true }).click()
    assert.equal((await rebuiltNote).status(), 201); for (let i = 0; i < 3; i++) await p.getByRole('button', { name: '上一题', exact: true }).click(); await p.getByRole('button', { name: '对', exact: true }).click(); await p.getByRole('button', { name: '错题加入复习', exact: true }).click(); await p.getByRole('button', { name: '已加入，去复习', exact: true }).waitFor()
    const rebuilt = (await api(base, tokenA, '/v3/studio/works/' + workId)).data; assert.ok(rebuilt.note_save?.doc_id && rebuilt.note_save.doc_id !== noteJson.doc_id)
    assert.equal(rebuilt.enrollments.length, 1); assert.notEqual(rebuilt.enrollments[0].source_id, enrollment.source_id); assert.deepEqual(st.app.pageErrors, [], 'real studio pageerror'); assert.equal(st.app.consoleErrors.length, 1, 'only intentional 409: ' + st.app.consoleErrors.join(' | ')); assert.match(st.app.consoleErrors[0], /409.*progress/)
    await st.context.close(); console.log('PASS real studio: short excluded, progress restore/409 draft, enroll replay+review jump, save-note default/copy')
    // 3. Real Today: /reviews/due?limit=1 total, task confirm and focus finish navigation.
    const due = (await api(base, tokenA, '/reviews/due?limit=1')).data.total; assert.ok(due > 0)
    const td = await openPage(browser, base, tokenA), tq = []; td.page.on('request', (req) => tq.push(req.url()))
    await td.page.goto(base + '/#/today', { waitUntil: 'networkidle' }); await td.page.locator('.study-page').waitFor(); await td.page.getByText(`今天还有 ${due} 张到期`).waitFor()
    assert.ok(tq.some((url) => { const u = new URL(url); return u.pathname === '/reviews/due' && u.searchParams.get('limit') === '1' }))
    await td.page.getByRole('button', { name: '确认读完本段', exact: true }).click()
    await td.page.locator('.study-review-prompt').getByRole('button', { name: `去复习（${due}）`, exact: true }).waitFor(); await td.page.locator('.study-focus').getByRole('button', { name: '开始', exact: true }).click()
    await td.page.locator('.study-focus').getByRole('button', { name: '暂停', exact: true }).waitFor(); await td.page.locator('.study-focus').getByRole('button', { name: '停止', exact: true }).click()
    const reviewButton = td.page.locator('.pomo-review').getByRole('button', { name: `去复习（${due}）`, exact: true })
    await reviewButton.waitFor(); await reviewButton.click(); await td.page.waitForFunction(() => location.hash.startsWith('#/review'))
    assert.deepEqual(td.app.pageErrors, [], 'real today pageerror'); assert.deepEqual(td.app.consoleErrors, [], 'real today console error')
    await td.context.close(); console.log('PASS real today: due limit=1 total=' + due + ', task/focus review navigation')
    // 4. Real static + BYOK dual entry consistency.
    await runByok(browser, base, tokenA); assert.doesNotMatch(real.log(), /Traceback/, 'backend log must have no traceback')
  } finally {
    await browser.close(); await real.close()
  }
}
const argv = process.argv.slice(2)
if (argv.includes('--real-server')) await runReal()
else await runStub()
