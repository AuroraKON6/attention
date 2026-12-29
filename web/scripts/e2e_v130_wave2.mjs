// v1.3.0 Wave 2 Lane 2B Chrome E2E: contract stub by default; --real-server self-hosts Uvicorn SQLite.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import { crc32 } from 'node:zlib'
import { createHmac, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { launchChrome, rootDir, watch, webDir } from './e2e_v12_cold.mjs'
const distDir = join(webDir, 'dist')
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.mp4': 'video/mp4', '.wasm': 'application/wasm', '.woff2': 'font/woff2' }
const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
const SENTINEL = 'b'.repeat(64)
const ARCHIVE_SHA = 'c'.repeat(64)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1f8AAAAASUVORK5CYII=', 'base64')
function send(res, status, body, headers = {}) {
  if (body === undefined || body === null || Buffer.isBuffer(body) || typeof body === 'string') { res.writeHead(status, headers); res.end(body ?? undefined); return }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(body))
}
async function rawBody(req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks) }
const user = { user_id: 'w2_user', email: 'w2@example.com', display_name: 'Wave2', plan: 'pro', plan_until: null, role: 'user' }
function buildSources() {
  const unit = (node_id, ordinal, body, extra = {}) => ({ node_id, ordinal, body, ...extra })
  const long = Array.from({ length: 320 }, (_, i) => unit('n' + i, i, `第 ${i} 段正文：窗口化阅读器只挂载视口附近的页面，并保留锚点、划词与笔迹。`, { kind: i % 10 === 0 ? 'heading' : 'paragraph', level: i % 10 === 0 ? 2 : undefined, locator: { type: 'article', block_id: `blk_${i}` } }))
  const tiny = [
    unit('t0', 0, '小讲义', { kind: 'heading', level: 1, locator: { type: 'article', block_id: 'tb0' } }),
    unit('t1', 1, '光合作用把光能转化为化学能，叶绿体完成这一过程。', { kind: 'paragraph', locator: { type: 'article', block_id: 'tb1' } }),
    unit('t2', 2, '光路示意图', { kind: 'image', image_id: 'img_1', alt: '光路示意图', locator: { type: 'article', block_id: 'tb2' } }),
    unit('t3', 3, '第二段用于划词和笔迹验证。', { kind: 'paragraph', locator: { type: 'article', block_id: 'tb3' } }),
  ]
  const ppt = Array.from({ length: 360 }, (_, i) => {
    const page = Math.floor(i / 3) + 1, k = i % 3
    return unit('p' + i, i, k === 0 ? `幻灯片 ${page} 标题` : `幻灯片 ${page} 要点 ${k}`, { kind: k === 0 ? 'heading' : 'paragraph', level: k === 0 ? 2 : undefined, page, locator: { type: 'article', block_id: `pb_${i}`, page } })
  })
  const mk = (id, title, origin, units) => ({ source_id: id, title, origin, units, reader_rev: 1, resume: null, snapshot_hash: 'snap_' + id })
  return new Map([['src_long', mk('src_long', '长文窗口化讲义', 'imported', long)], ['src_tiny', mk('src_tiny', '小讲义', 'imported', tiny)], ['src_ppt', mk('src_ppt', '演示文稿讲义', 'pptx', ppt)]])
}
const detailOf = (src) => ({ source_id: src.source_id, kind: 'article', title: src.title, url: null, origin: src.origin, ownership: 'private', compiled: true, unit_count: src.units.length, snapshot_hash: src.snapshot_hash, reader_rev: src.reader_rev, resume: src.resume, capabilities: { text_layer: true, timeline: false, seek: false, attach_image: true } })
const summaryOf = (src) => ({ source_id: src.source_id, kind: 'article', title: src.title, url: null, origin: src.origin, compiled: true, unit_count: src.units.length, ownership: 'private' })
function pageUnits(units, query) {
  let rows = [...units].sort((a, b) => a.ordinal - b.ordinal || a.node_id.localeCompare(b.node_id))
  if (query.around) { const index = rows.findIndex((u) => u.node_id === query.around); if (index < 0) return null; rows = rows.slice(Math.max(0, index - Math.floor((Number(query.limit) || 100) / 2))) }
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50))
  if (query.cursor) { const after = JSON.parse(Buffer.from(query.cursor, 'base64url').toString()); rows = rows.filter((u) => u.ordinal > after[0] || (u.ordinal === after[0] && u.node_id > after[1])) }
  const items = rows.slice(0, limit), last = items[items.length - 1]
  return { items, next_cursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.ordinal, last.node_id])).toString('base64url') : null }
}
async function startStub() {
  const sources = buildSources(), state = {
    backupAvailable: true, restoreCalls: 0, importCalls: [], exportCalls: 0, annotations: [], resumeCalls: [], resumeConflict: false, ink: new Map(), aroundRequests: [], unitCalls: [],
    aiRequests: 0, meCalls: 0, sourceListCalls: 0, docsCalls: 0, notes: [{ id: 'doc_1', title: '示例笔记' }], restoreSha: SENTINEL,
  }
  const json = async (req) => JSON.parse((await rawBody(req)).toString() || '{}')
  async function api(req, res, url, method) {
    const path = decodeURIComponent(url.pathname), query = Object.fromEntries(url.searchParams.entries())
    if ((path.startsWith('/v3/ai/') && path !== '/v3/ai/capabilities') || path.startsWith('/v3/studio/') || path.startsWith('/v3/vibe/') || path === '/v3/search/ask') { state.aiRequests++; return send(res, 503, { detail: 'ai_unavailable' }) }
    if (method === 'GET' && path === '/me') { state.meCalls++; return send(res, 200, { ...user, quota_month: '2026-12', voice_limit_sec: 3600, voice_used_sec: 0, ai_unlimited: false, ai_used: 0, ai_limit: 100, ai_day: '2026-12-25', storage_bytes: 5000, storage_limit_bytes: 1073741824, avatar: { vrm_url: '', voice_id: '', persona: { name: '小禾', style: '温暖清晰' } } }) }
    if (method === 'GET' && path === '/v3/entitlements') return send(res, 200, { plan: 'pro_month', plan_until: null, storage_bytes: 5000, storage_limit_bytes: 1073741824, ai_used: 0, ai_limit: 100, ai_day: '2026-12-25', ai_unlimited: false, features: { multiple_sources: true, deep_model: true } })
    if (method === 'GET' && (path === '/v3/ai/capabilities' || path === '/v3/studio/capabilities')) return send(res, 200, { configured: false, provider: 'local', chat_model: null, vision_enabled: false, tts_enabled: false, embedding_enabled: false })
    if (method === 'GET' && path === '/auth/config') return send(res, 200, { auth_required: true, channels: ['email'], dev_otp: false, smtp_configured: false, sms_configured: false, password_login_enabled: true, otp_login_enabled: true, allow_self_register: true, test_accounts: [] })
    if (method === 'GET' && path === '/v3/sources') { state.sourceListCalls++; return send(res, 200, { items: [...sources.values()].map(summaryOf), next_cursor: null }) }
    let m = path.match(/^\/v3\/sources\/([^/]+)\/units$/), src = m && sources.get(m[1])
    if (method === 'GET' && m) {
      if (!src) return send(res, 404, { detail: 'source_not_found' })
      state.unitCalls.push({ id: src.source_id, ...query }); if (query.around) state.aroundRequests.push({ id: src.source_id, around: query.around })
      const page = pageUnits(src.units, query); return page ? send(res, 200, page) : send(res, 404, { detail: 'node_not_found' })
    }
    m = path.match(/^\/v3\/sources\/([^/]+)\/ink\/(\d+)$/)
    if (m) {
      const key = m[1] + ':' + m[2], page = Number(m[2])
      if (method === 'GET') return send(res, 200, { reader_rev: 1, page, client_id: null, strokes: state.ink.get(key) ?? [] })
      const body = await json(req); state.ink.set(key, body.strokes ?? []); return send(res, 200, { reader_rev: 2, page, client_id: body.client_id ?? null, strokes: body.strokes ?? [] })
    }
    if (method === 'GET' && /^\/v3\/sources\/[^/]+\/images\/[^/]+$/.test(path)) return send(res, 200, PNG, { 'Content-Type': 'image/png', 'Content-Length': PNG.length })
    m = path.match(/^\/v3\/sources\/([^/]+)\/resume$/)
    if (method === 'PATCH' && m) {
      src = sources.get(m[1]); const body = await json(req); state.resumeCalls.push({ id: m[1], body })
      if (state.resumeConflict) { state.resumeConflict = false; return send(res, 409, { detail: 'revision_conflict', rev: src.reader_rev + 3 }) }
      src.reader_rev += 1; src.resume = { node_id: body.node_id, locator: body.locator }; return send(res, 200, { reader_rev: src.reader_rev, resume: src.resume })
    }
    m = path.match(/^\/v3\/sources\/([^/]+)$/)
    if (method === 'GET' && m) { src = sources.get(m[1]); return src ? send(res, 200, detailOf(src)) : send(res, 404, { detail: 'source_not_found' }) }
    if (method === 'GET' && path === '/v3/annotations') return send(res, 200, { items: state.annotations.filter((item) => !query.source_id || item.source_id === query.source_id), next_cursor: null })
    if (method === 'POST' && path === '/v3/annotations') { const body = await json(req), item = { ...body, id: 'ann_' + (state.annotations.length + 1), markdown: `> ${body.quote ?? ''}` }; state.annotations.push(item); return send(res, 201, item) }
    m = path.match(/^\/v3\/annotations\/([^/]+)$/)
    if (method === 'GET' && m) { const hit = state.annotations.find((item) => item.id === m[1]); return hit ? send(res, 200, hit) : send(res, 404, { detail: 'annotation_not_found' }) }
    if (method === 'GET' && path === '/v3/documents') { state.docsCalls++; return send(res, 200, { items: state.notes.map((n) => ({ id: n.id, parent_id: null, kind: 'note', title: n.title, tags: [], rev: 1, updated_at: '2026-12-25T00:00:00Z' })), next_cursor: null }) }
    if (method === 'GET' && (path === '/v3/tags' || path === '/v3/documents/suggest')) return send(res, 200, { items: [], next_cursor: null })
    if (method === 'GET' && path === '/v3/graph') return send(res, 200, { nodes: [], edges: [], tags: [], stats: { documents: 1, sources: sources.size, concepts: 0, tags: 0, links: 0 }, folders: [] })
    if (method === 'GET' && path === '/v3/backup/capabilities') return send(res, 200, state.backupAvailable ? { available: true, reason: 'ok', apply: 'desktop_ipc' } : { available: false, reason: 'desktop_only', apply: 'desktop_ipc' })
    if (method === 'GET' && path === '/v3/backup/export') return send(res, 200, Buffer.from('PK\x05\x06' + '\x00'.repeat(18), 'binary'), { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="attention-v3-backup.zip"', 'X-Manifest-SHA256': SENTINEL })
    if (method === 'POST' && path === '/v3/backup/restore') {
      const raw = await rawBody(req); state.restoreCalls++; state.restoreBytes = raw.length
      if (!/multipart\/form-data/.test(req.headers['content-type'] ?? '') || !raw.includes(Buffer.from('filename="'))) return send(res, 422, { detail: 'invalid_upload' })
      return send(res, 200, { ok: true, status: 'validated', candidate_id: 'restore_cand_1', manifest_sha256: state.restoreSha, files: 12, tables: { users: 1, sources: 2, nodes: 3, documents: 4, edges: 0, annotations: 1, review_logs: 5, study_days: 2 }, expires_at: '2026-12-25T12:30:00.000000Z' })
    }
    if (method === 'POST' && path === '/v3/notes/obsidian/import-zip') {
      const raw = await rawBody(req), dry = query.dry_run !== '0'; state.importCalls.push({ dry_run: dry, bytes: raw.length })
      const base = { archive_sha256: ARCHIVE_SHA, counts: { create: 2, skip: 1, conflict: 1, folders: 2, attachments: 3 }, entries: [
        { path: 'folder/a.md', kind: 'note', action: 'create', reason: null, doc_id: null }, { path: 'folder/b.md', kind: 'note', action: 'skip', reason: 'identical', doc_id: 'doc_1' },
        { path: 'folder/c.md', kind: 'note', action: 'conflict', reason: 'name_conflict', doc_id: 'doc_2' }, { path: 'folder', kind: 'folder', action: 'create', reason: null, doc_id: null },
        { path: 'assets/a.png', kind: 'attachment', action: 'create', reason: null, doc_id: null }] }
      return send(res, 200, dry ? { dry_run: true, ...base } : { dry_run: false, ...base, created_doc_ids: ['doc_new_1', 'doc_new_2'] })
    }
    if (method === 'GET' && path === '/v3/notes/obsidian/export-zip') { state.exportCalls++; return send(res, 200, Buffer.from('PK\x05\x06' + '\x00'.repeat(18), 'binary'), { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="attention-obsidian.zip"', 'X-Archive-SHA256': ARCHIVE_SHA }) }
    return send(res, 404, { detail: 'not_found' })
  }
  const server = createServer((req, res) => { void (async () => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1'), path = decodeURIComponent(url.pathname)
      if (path === '/me' || path.startsWith('/v3/') || path.startsWith('/auth/') || path.startsWith('/reviews/')) return await api(req, res, url, req.method || 'GET')
      const rel = path === '/' || path === '/index.html' ? 'index.html' : path.replace(/^\/+/, '')
      if (rel.includes('..')) return send(res, 403, 'forbidden', { 'Content-Type': 'text/plain' })
      const file = join(distDir, rel)
      if (!existsSync(file)) return extname(rel) ? send(res, 404, 'not_found', { 'Content-Type': 'text/plain' }) : send(res, 200, readFileSync(join(distDir, 'index.html')), { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' })
      return send(res, 200, readFileSync(file), { 'Content-Type': MIME[extname(rel).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' })
    } catch (err) { send(res, 500, { detail: String(err?.message || err) }) }
  })() })
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen) })
  return { base: `http://127.0.0.1:${server.address().port}`, state, sources, close: () => new Promise((resolveClose) => server.close(resolveClose)) }
}
function desktopInit() {
  const opts = window.__deskOpts || {}, desk = window.__desk = { calls: [], retryCalls: 0, applied: [], failApply: false }
  let state = opts.initialState || { loggedIn: true, mode: 'online', user: opts.user || null, canEnterOffline: false, offlineReason: null, offlineSince: null, authServerUrl: 'https://auth.example.org' }
  const settings = { relayUrl: '', relayToken: '', hasRelayToken: false, relayTokenPreview: '', updateUrl: '', autoCheckUpdates: true, aiMode: 'relay', customProvider: 'bailian', customBaseUrl: '', customModel: '', hasCustomApiKey: false, customApiKeyPreview: '', dataDir: '~/data', appVersion: '1.3.0', platform: 'darwin', arch: 'arm64', packaged: true }
  const update = { phase: 'idle', currentVersion: '1.3.0' }, ok = async () => ({ ok: true })
  window.attentionDesktop = {
    platform: 'darwin', setTitleBarTheme: async () => 'light', getSettings: async () => settings, saveSettings: async (patch) => ({ ok: true, restarted: false, settings: { ...settings, ...patch } }),
    testRelay: async () => ({ ok: true, latencyMs: 1, configured: true, models: [] }), testAi: async () => ({ ok: true, latencyMs: 1, configured: true, models: [] }), revealSecret: async () => '', openDataDir: ok,
    getUpdateState: async () => update, checkForUpdates: async () => update, downloadUpdate: async () => update, installAndRestart: ok, onUpdateState: () => () => {}, onAuthState: () => () => {},
    uiPrefsLoad: async (userId) => { try { const raw = JSON.parse(localStorage.getItem('attention.settings.v1:' + userId) || 'null'); return raw ? { version: 1, settings: raw } : null } catch { return null } }, uiPrefsSave: async () => true,
    authState: async () => state, authConfig: async () => opts.configFail ? { ok: false, status: 503, detail: 'offline' } : { ok: true, status: 200, data: { auth_required: true, channels: ['email'], dev_otp: false, smtp_configured: false, sms_configured: false, password_login_enabled: true, otp_login_enabled: true, allow_self_register: true, test_accounts: [] } },
    authSendCode: async () => ({ ok: false, status: 503, detail: 'offline' }), authVerify: async () => ({ loggedIn: false, error: 'offline', errorStatus: 503 }), authPasswordLogin: async () => ({ loggedIn: false, error: 'offline', errorStatus: 503 }),
    authLogout: async () => { state = { loggedIn: false, mode: 'online', user: null, canEnterOffline: false, offlineReason: null, authServerUrl: '' }; return state },
    authEnterOffline: async () => { desk.calls.push('enterOffline'); if (opts.offlineState) { state = opts.offlineState; return state } return { loggedIn: false, mode: 'online', user: null, canEnterOffline: false, offlineReason: null } },
    authRetryOnline: async () => { desk.retryCalls++; if (opts.retryDelay) await new Promise((r) => setTimeout(r, opts.retryDelay)); const list = opts.retries || []; state = list[Math.min(desk.retryCalls - 1, list.length - 1)] || state; return state },
    applyStagedBackup: async (candidateId) => {
      desk.applied.push(candidateId)
      if (opts.realApply && typeof window.__w2aApplyStagedBackup === 'function') return await window.__w2aApplyStagedBackup(candidateId)
      if (desk.failApply) return { ok: false, error: 'injected_apply_failure' }
      if (opts.applyDelay) await new Promise((r) => setTimeout(r, opts.applyDelay))
      return { ok: true, manifest_sha256: opts.appliedSha || 'a'.repeat(64), restarted: true }
    },
  }
}
async function openDesk(browser, base, deskOpts = {}, extraInit) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN', acceptDownloads: true })
  await context.addInitScript((opts) => { window.__deskOpts = opts; localStorage.setItem('lumina.theme', 'light') }, deskOpts); await context.addInitScript(desktopInit)
  if (extraInit) await context.addInitScript(extraInit)
  const page = await context.newPage(); page.setDefaultTimeout(15000); return { context, page, app: watch(page) }
}
async function verifyOffline(browser, stub) {
  const offlineUser = { ...user, display_name: '离线用户' }, url = stub.base + '/#/learn', auth = 'https://auth.example.org'
  const base = (extra = {}) => ({ loggedIn: false, mode: 'online', user: null, canEnterOffline: true, offlineReason: null, authServerUrl: auth, ...extra })
  for (const status of [401, 403]) {
    const run = await openDesk(browser, stub.base, { initialState: base({ errorStatus: status }), configFail: true })
    await run.page.goto(url, { waitUntil: 'networkidle' }); await run.page.locator('.auth-gate').waitFor()
    assert.equal(await run.page.locator('[data-offline-enter]').count(), 0, status + ' must never offer offline entry'); await run.context.close()
  }
  const web = await browser.newContext({ viewport: { width: 1440, height: 900 } }), webPage = await web.newPage()
  await webPage.goto(url, { waitUntil: 'networkidle' }); await webPage.locator('.auth-gate').waitFor(); assert.equal(await webPage.locator('[data-offline-enter]').count(), 0); await web.close()
  const noGrant = await openDesk(browser, stub.base, { initialState: base({ canEnterOffline: false, offlineReason: 'network' }), configFail: true })
  await noGrant.page.goto(url, { waitUntil: 'networkidle' }); await noGrant.page.locator('.auth-gate').waitFor(); assert.equal(await noGrant.page.locator('[data-offline-enter]').count(), 0); await noGrant.context.close()
  for (const reason of ['network', 'timeout', 'server_5xx']) {
    const offlineState = { loggedIn: true, mode: 'offline', user: offlineUser, canEnterOffline: true, offlineReason: reason, offlineSince: '2026-12-25T08:00:00.000Z', authServerUrl: auth }
    const run = await openDesk(browser, stub.base, { initialState: base({ offlineReason: reason }), offlineState, retryDelay: 300,
      retries: [{ ...offlineState }, base({ canEnterOffline: false, errorStatus: 401 })] })
    const p = run.page; await p.goto(url, { waitUntil: 'networkidle' }); await p.locator('.auth-gate').waitFor()
    const enter = p.locator('[data-offline-enter]'); await enter.waitFor(); assert.match(await enter.innerText(), /离线进入本机数据/)
    await enter.click(); await p.locator('.rail').waitFor(); const banner = p.locator('[data-offline-banner]'); await banner.waitFor(); assert.match(await banner.innerText(), /离线模式：正在使用本机数据/)
    if (reason !== 'network') { assert.deepEqual(run.app.pageErrors, []); await run.context.close(); continue }
    const hashBefore = await p.evaluate(() => location.hash); await p.locator('.rail-item[aria-label^="全库 AI"]').click()
    await p.locator('.toast').filter({ hasText: 'AI 需要联网，当前仅可使用本机学习功能' }).waitFor(); assert.equal(await p.evaluate(() => location.hash), hashBefore)
    assert.equal(await p.evaluate(async () => (await fetch('/v3/ai/extract-concepts', { method: 'POST' })).status), 503); assert.equal(stub.state.aiRequests, 0)
    const retry = p.locator('[data-offline-retry]'); await retry.click(); await p.waitForFunction(() => window.__desk.retryCalls === 1)
    assert.equal(await retry.isDisabled(), true); await retry.click({ force: true }); assert.equal(await p.evaluate(() => window.__desk.retryCalls), 1)
    await banner.locator('[data-offline-note]').filter({ hasText: '仍无法连接' }).waitFor(); assert.equal(await banner.isVisible(), true)
    await retry.click(); await p.locator('.auth-gate').waitFor(); assert.equal(await p.locator('[data-offline-banner]').count(), 0); assert.equal(await p.locator('[data-offline-enter]').count(), 0)
    assert.deepEqual(run.app.pageErrors, [], 'offline pageerror: ' + run.app.pageErrors.join(' | ')); await run.context.close()
  }
  const offlineState = { loggedIn: true, mode: 'offline', user: offlineUser, canEnterOffline: true, offlineReason: 'network', offlineSince: null, authServerUrl: auth }
  const onlineState = { loggedIn: true, mode: 'online', user, canEnterOffline: false, offlineReason: null, offlineSince: null, authServerUrl: auth }
  const recover = await openDesk(browser, stub.base, { initialState: base({ offlineReason: 'network' }), offlineState, retries: [onlineState] })
  await recover.page.goto(url, { waitUntil: 'networkidle' }); await recover.page.locator('[data-offline-enter]').click(); await recover.page.locator('[data-offline-banner]').waitFor()
  await recover.page.locator('[data-offline-retry]').click(); await recover.page.locator('[data-offline-banner]').waitFor({ state: 'detached' }); await recover.page.locator('.rail').waitFor()
  assert.deepEqual(recover.app.pageErrors, []); await recover.context.close()
  console.log('PASS wave2 offline: 401/403/web hidden, network/timeout/5xx explicit entry, banner, AI notice, retry guard/recovery/401 exit')
}
async function verifyDataManagement(browser, stub) {
  const makeZip = () => ({ name: 'backup.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\x05\x06' + '\x00'.repeat(18), 'binary') })
  const online = { loggedIn: true, mode: 'online', user, canEnterOffline: false, offlineReason: null, authServerUrl: 'https://auth.example.org' }
  const run = await openDesk(browser, stub.base, { applyDelay: 450, initialState: online }), p = run.page, settings = stub.base + '/#/settings?section=library-settings'
  await p.goto(settings, { waitUntil: 'networkidle' }); await p.locator('[data-data-management]').waitFor(); await p.locator('[data-backup-group]').waitFor()
  const text = await p.locator('[data-data-management]').innerText()
  assert.ok(text.includes('完整灾难备份 / 校验恢复（单 ZIP）') && text.includes('Obsidian 笔记库导入 / 导出（保目录 ZIP）')); assert.equal(await p.locator('[data-library-export]').count(), 0)
  const downloads = []; p.on('download', (download) => downloads.push(download.suggestedFilename()))
  await p.locator('[data-backup-export]').click(); await p.locator('[data-backup-sha]').filter({ hasText: SENTINEL }).waitFor(); await wait(250); assert.deepEqual(downloads, ['attention-v3-backup.zip'])
  await p.locator('[data-backup-file]').setInputFiles(makeZip()); await p.locator('[data-backup-validate]').click(); const staged = p.locator('[data-backup-staged]'); await staged.waitFor()
  const stagedText = await staged.innerText(); for (const needle of ['restore_cand_1', SENTINEL, '文件 12 个', 'users: 1', 'study_days: 2']) assert.ok(stagedText.includes(needle), 'staged missing ' + needle)
  assert.equal(stub.state.restoreCalls, 1); assert.deepEqual(await p.evaluate(() => window.__desk.applied), [])
  await p.locator('[data-backup-apply]').click(); await p.locator('[data-backup-confirm]').waitFor(); assert.deepEqual(await p.evaluate(() => window.__desk.applied), [])
  await p.locator('[data-backup-cancel]').click(); assert.equal(await p.locator('[data-backup-confirm]').count(), 0)
  await p.locator('[data-backup-apply]').click(); await p.locator('[data-backup-apply-confirm]').click(); await p.locator('[data-backup-applying]').waitFor()
  await p.locator('[data-back-to-app]').click({ force: true }); await p.locator('.toast').filter({ hasText: '恢复进行中' }).waitFor(); assert.ok((await p.evaluate(() => location.hash)).includes('settings'))
  await p.locator('[data-backup-applied]').filter({ hasText: '原库已切换' }).waitFor(); assert.deepEqual(await p.evaluate(() => window.__desk.applied), ['restore_cand_1'])
  await p.evaluate(() => { window.__desk.failApply = true }); await p.locator('[data-backup-file]').setInputFiles(makeZip())
  await p.locator('[data-backup-validate]').click(); await p.locator('[data-backup-staged]').waitFor(); await p.locator('[data-backup-apply]').click(); await p.locator('[data-backup-apply-confirm]').click()
  await p.locator('[data-backup-error]').filter({ hasText: '原库未切换' }).waitFor()
  await p.locator('[data-obsidian-file]').setInputFiles(makeZip()); await p.locator('[data-obsidian-preview]').click(); await p.locator('[data-obsidian-preview-result]').waitFor()
  const previewText = await p.locator('[data-obsidian-preview-result]').innerText()
  for (const needle of ['create 2', 'skip 1', 'conflict 1', 'folders 2', 'attachments 3', 'folder/a.md', 'identical', 'name_conflict', 'assets/a.png']) assert.ok(previewText.includes(needle), 'preview missing ' + needle)
  assert.deepEqual(stub.state.importCalls.map((call) => call.dry_run), [true]); const beforeReq = { docs: stub.state.docsCalls, me: stub.state.meCalls, list: stub.state.sourceListCalls }
  await p.locator('[data-obsidian-apply]').click(); await p.locator('[data-obsidian-result]').waitFor(); assert.deepEqual(stub.state.importCalls.map((call) => call.dry_run), [true, false]); assert.match(await p.locator('[data-obsidian-result]').innerText(), /新建 2 篇笔记/)
  await wait(250); assert.ok(stub.state.docsCalls > beforeReq.docs && stub.state.sourceListCalls > beforeReq.list && stub.state.meCalls > beforeReq.me)
  await p.locator('[data-obsidian-export]').click(); await p.locator('[data-obsidian-sha]').filter({ hasText: ARCHIVE_SHA }).waitFor(); await wait(250)
  assert.deepEqual(downloads, ['attention-v3-backup.zip', 'attention-obsidian.zip']); assert.equal(stub.state.exportCalls, 1); assert.deepEqual(run.app.pageErrors, []); await run.context.close()
  stub.state.backupAvailable = false
  const hidden = await openDesk(browser, stub.base, { initialState: online }); await hidden.page.goto(settings, { waitUntil: 'networkidle' }); await hidden.page.locator('[data-backup-unavailable]').waitFor()
  assert.match(await hidden.page.locator('[data-backup-unavailable]').innerText(), /仅桌面本机可用/); assert.equal(await hidden.page.locator('[data-backup-export]').count() + await hidden.page.locator('[data-backup-file]').count(), 0); await hidden.context.close(); stub.state.backupAvailable = true
  const off = await openDesk(browser, stub.base, { initialState: online }, () => localStorage.setItem('attention.settings.v1:w2_user', JSON.stringify({ plugins: { obsidian: false } })))
  await off.page.goto(settings, { waitUntil: 'networkidle' }); await off.page.locator('[data-obsidian-disabled]').waitFor()
  assert.equal(await off.page.locator('[data-obsidian-export]').count() + await off.page.locator('[data-obsidian-file]').count(), 0); await off.context.close()
  console.log('PASS wave2 data management: backup export/validate/confirm/lock/failure, obsidian preview/apply/single ZIP, unavailable + plugin gates')
}
async function openWeb(browser, base, extraInit) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN', acceptDownloads: true })
  await context.addInitScript(() => { localStorage.setItem('lumina_bearer_token', 'web2-token'); localStorage.setItem('lumina.theme', 'light') }); if (extraInit) await context.addInitScript(extraInit)
  const page = await context.newPage(); page.setDefaultTimeout(15000); return { context, page, app: watch(page) }
}
const selInBlock = (page, blockId, start, end) => page.evaluate(({ blockId, start, end }) => {
  const block = document.querySelector(`[data-block="${blockId}"]`), node = document.createTreeWalker(block, NodeFilter.SHOW_TEXT).nextNode()
  window.getSelection().setBaseAndExtent(node, start, node, end)
}, { blockId, start, end })
const inViewport = (page, selector) => page.waitForFunction((sel) => { const el = document.querySelector(sel); if (!el) return false; const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight }, selector)
async function waitResume(stub, id, node) { for (let i = 0; i < 30; i++) { if (stub.state.resumeCalls.some((c) => c.id === id && c.body.node_id === node)) return true; await wait(100) } return false }
async function verifyReader(browser, stub) {
  const run = await openWeb(browser, stub.base), p = run.page, url = stub.base + '/#/learn?source='
  await p.goto(url + 'src_long', { waitUntil: 'networkidle' }); await p.locator('.reader-article [data-block]').first().waitFor()
  const firstCalls = stub.state.unitCalls.filter((c) => c.id === 'src_long')
  assert.ok(firstCalls.length <= 2 && firstCalls.every((c) => !c.around), 'first screen must page units without serial full collection')
  const dom = await p.evaluate(() => ({ pages: document.querySelectorAll('.article-page').length, canvases: document.querySelectorAll('.ink-canvas').length, blocks: document.querySelectorAll('.reader-article [data-block]').length }))
  assert.ok(dom.pages >= 1 && dom.pages <= 5 && dom.canvases <= 5 && dom.blocks <= 200, 'initial window ' + JSON.stringify(dom))
  const scroll = await p.evaluate(async () => {
    const root = document.querySelector('.pane-scroll'), sample = () => [document.querySelectorAll('.article-page').length, document.querySelectorAll('.ink-canvas').length]
    let maxPages = 0, maxCanvases = 0, [pages, canvases] = sample()
    const timer = setInterval(() => { [pages, canvases] = sample(); maxPages = Math.max(maxPages, pages); maxCanvases = Math.max(maxCanvases, canvases) }, 16)
    for (let i = 1; i <= 18; i++) { root.scrollTop = Math.round((root.scrollHeight - root.clientHeight) * i / 18); const [pg, cv] = sample(); maxPages = Math.max(maxPages, pg); maxCanvases = Math.max(maxCanvases, cv); await new Promise((r) => setTimeout(r, 45)) }
    await new Promise((r) => setTimeout(r, 400)); clearInterval(timer); return { maxPages, maxCanvases, steady: sample() }
  })
  assert.ok(scroll.maxPages <= 7 && scroll.maxCanvases <= 7, 'transient window ' + JSON.stringify(scroll)); assert.ok(scroll.steady[0] <= 5 && scroll.steady[1] <= 5, 'steady window ' + JSON.stringify(scroll))
  await p.locator('.reader-article').getByText('第 319 段正文').waitFor(); stub.state.aroundRequests.length = 0
  await p.goto(url + 'src_long&node=n280', { waitUntil: 'networkidle' }); await p.reload({ waitUntil: 'networkidle' })
  const jump = p.locator('[data-block="blk_280"]'); await jump.waitFor(); await inViewport(p, '[data-block="blk_280"]')
  assert.ok(stub.state.aroundRequests.some((c) => c.id === 'src_long' && c.around === 'n280'), 'anchor jump must request around node'); assert.match(await jump.innerText(), /第 280 段正文/)
  assert.ok(await waitResume(stub, 'src_long', 'n280'), 'anchor jump records progress')
  await selInBlock(p, 'blk_280', 0, 5); await p.locator('.reader-selection').waitFor()
  const annWait = p.waitForResponse((res) => res.url().endsWith('/v3/annotations') && res.request().method() === 'POST')
  await p.locator('.reader-selection').getByRole('button', { name: '存摘录', exact: true }).click(); const ann = await (await annWait).json()
  assert.equal(ann.node_id, 'n280'); assert.equal(ann.anchor.block_id, 'blk_280'); assert.equal(ann.quote, '第 280'); assert.deepEqual([ann.anchor.from, ann.anchor.to], [0, 5])
  await p.locator('.reader-selection').waitFor({ state: 'detached' }); stub.state.aroundRequests.length = 0
  await p.goto(url + 'src_ppt&node=p297', { waitUntil: 'networkidle' }); await p.locator('.article-page[data-page="100"] .article-page-head').filter({ hasText: '幻灯片 100' }).waitFor()
  assert.ok(stub.state.aroundRequests.some((c) => c.id === 'src_ppt' && c.around === 'p297')); await wait(350); assert.ok(await p.locator('.article-page').count() <= 5)
  stub.sources.get('src_long').resume = { node_id: 'n240', locator: { type: 'article', block_id: 'blk_240' } }
  await p.goto(url + 'src_long', { waitUntil: 'networkidle' }); await p.locator('[data-block="blk_240"]').waitFor(); await inViewport(p, '[data-block="blk_240"]')
  stub.state.resumeConflict = true; await p.evaluate(() => { document.querySelector('.pane-scroll').scrollTop += 260 })
  await p.locator('.toast').filter({ hasText: '其他设备更新了阅读位置' }).waitFor(); stub.sources.get('src_long').resume = null
  assert.deepEqual(run.app.pageErrors, []); assert.ok(run.app.consoleErrors.every((text) => /409/.test(text))); await run.context.close()
  const ink = await openWeb(browser, stub.base), q = ink.page
  await q.goto(url + 'src_tiny', { waitUntil: 'networkidle' }); await q.locator('.article-figure img').waitFor()
  await q.locator('.article-figure').getByRole('button', { name: '放大', exact: true }).click(); await q.locator('.article-image-zoom').waitFor(); await q.getByRole('button', { name: '关闭大图', exact: true }).click()
  await q.locator('.article-figure').getByRole('button', { name: '问 AI', exact: true }).click(); await q.locator('.reader-selection').filter({ hasText: '本地预览 · 确认后才上传裁图' }).waitFor()
  await q.locator('.reader-selection').getByRole('button', { name: '取消摘录', exact: true }).click(); await q.getByRole('button', { name: '画笔标注', exact: true }).click(); await q.locator('.ink-toolbar').waitFor()
  const loaded = (sel) => q.waitForFunction((s) => document.querySelector(s)?.getAttribute('data-ink-loaded') === 'true', sel)
  await loaded('.ink-canvas[data-ink-page="1"]')
  const draw = async (selector, [x1, y1, x2, y2]) => {
    const box = await q.locator(selector).boundingBox(); assert.ok(box && box.width > 20 && box.height > 20)
    await q.mouse.move(box.x + box.width * x1, box.y + box.height * y1); await q.mouse.down(); await q.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 4 }); await q.mouse.up()
  }
  const put = () => q.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname.includes('/ink/1'))
  let pending = put(); await draw('.ink-canvas[data-ink-page="1"]', [0.2, 0.25, 0.6, 0.45]); let saved = await (await pending).json(); assert.equal(saved.strokes.length, 1); assert.equal(saved.strokes[0].tool, 'pen')
  pending = put(); await q.getByRole('button', { name: '撤销', exact: true }).click(); assert.equal((await (await pending).json()).strokes.length, 0)
  pending = put(); await draw('.ink-canvas[data-ink-page="1"]', [0.25, 0.5, 0.65, 0.6]); await pending
  pending = put(); await q.getByRole('button', { name: '清空本页', exact: true }).click(); assert.equal((await (await pending).json()).strokes.length, 0)
  pending = put(); await draw('.ink-canvas[data-ink-page="1"]', [0.3, 0.3, 0.7, 0.5]); saved = await (await pending).json(); assert.equal(saved.strokes.length, 1); assert.equal((stub.state.ink.get('src_tiny:1') ?? []).length, 1)
  await q.getByRole('button', { name: '退出画笔', exact: true }).click(); await q.goto(url + 'src_long', { waitUntil: 'networkidle' })
  await q.locator('.article-page[data-page="1"] .ink-canvas').waitFor(); await q.getByRole('button', { name: '画笔标注', exact: true }).click(); await loaded('.article-page[data-page="1"] .ink-canvas')
  const longPut = q.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname.includes('/src_long/ink/1'))
  await draw('.article-page[data-page="1"] .ink-canvas', [0.2, 0.025, 0.6, 0.045]); await longPut
  await q.evaluate(() => { const root = document.querySelector('.pane-scroll'); root.scrollTop = root.scrollHeight }); await q.locator('.article-page[data-page="4"]').waitFor(); await wait(400)
  assert.equal(await q.locator('.article-page[data-page="1"]').count(), 0); assert.ok(await q.locator('.ink-canvas').count() <= 5)
  await q.evaluate(() => { const root = document.querySelector('.pane-scroll'); root.scrollTop = 0 }); await loaded('.article-page[data-page="1"] .ink-canvas')
  assert.equal((stub.state.ink.get('src_long:1') ?? []).length, 1); assert.ok(await q.locator('.ink-canvas').count() <= 5)
  assert.deepEqual(ink.app.pageErrors, []); assert.deepEqual(ink.app.consoleErrors, []); await ink.context.close()
  console.log('PASS wave2 reader: paged feed, around jump, windowed DOM/InkCanvas, quote mapping, images, ink undo/clear/persist, resume + 409')
}
const enc = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (secret, sub) => {
  const body = [enc({ alg: 'HS256', typ: 'JWT' }), enc({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })].join('.')
  return body + '.' + createHmac('sha256', secret).update(body).digest('base64url')
}
async function apiCall(base, token, path, { method = 'GET', body } = {}) {
  const res = await fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const text = await res.text(); let data = null; try { data = text ? JSON.parse(text) : null } catch { data = text }
  return { status: res.status, data }
}
function makeZip(entries) {
  const locals = [], centrals = []; let offset = 0
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8'), data = Buffer.from(content), crc = crc32(data)
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26)
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42)
    locals.push(local, nameBuf, data); centrals.push(central, nameBuf); offset += 30 + nameBuf.length + data.length
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}
async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createNetServer(); server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolvePort(port)) })
  })
}
async function startReal(nonDesktop = false) {
  const dir = await mkdtemp(join(tmpdir(), 'wave2-real-')), secret = randomBytes(24).toString('hex'), port = await freePort()
  const python = join(rootDir, '.venv/bin/python'), executable = process.platform === 'win32' ? 'attention-backend.exe' : 'attention-backend'
  const compiled = join(rootDir, 'dist', 'attention-backend', executable), helper = process.env.ATTENTION_BACKEND_BINARY || (existsSync(compiled) ? compiled : '')
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(LUMINA_|OPENAI_|DASHSCOPE_|BAILIAN_|ATTENTION_|LIVEKIT_|PG)|proxy/i.test(key))),
    LUMINA_DB: join(dir, 'lumina.sqlite3'), LUMINA_LIBRARY_DIR: join(dir, 'library'), LUMINA_STATIC_DIR: distDir, LUMINA_JWT_SECRET: secret, ...(nonDesktop ? {} : { ATTENTION_PARENT_PIPE: '1' }), PYTHONUTF8: '1' }
  let child = null, log = ''
  const start = async () => {
    log = ''
    child = spawn(python, ['-m', 'uvicorn', 'lumina.app:app', '--host', '127.0.0.1', '--port', String(port), '--no-use-colors', '--no-access-log'], { cwd: rootDir, env, stdio: ['ignore', 'ignore', 'pipe'] })
    await new Promise((resolveReady, reject) => {
      const timer = setTimeout(() => reject(Error(log || 'uvicorn start timeout')), 30000)
      child.stderr.on('data', (chunk) => { log = (log + chunk).slice(-8000); if (/Uvicorn running on http:\/\/127\.0\.0\.1:/.test(log)) { clearTimeout(timer); resolveReady() } })
      child.once('exit', (code) => { clearTimeout(timer); reject(Error('uvicorn exit ' + code + '\n' + log)) }); child.once('error', reject)
    })
  }
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode) return
    const done = new Promise((resolveExit) => child.once('exit', resolveExit)); child.kill()
    const force = setTimeout(() => child.kill('SIGKILL'), 5000); await done; clearTimeout(force)
  }
  await start()
  return { base: `http://127.0.0.1:${port}`, secret, dir, env, python, helper, log: () => log, stop, start,
    async close() { await stop(); await rm(dir, { recursive: true, force: true }) } }
}
function runHelper(real, args) {
  return new Promise((resolveHelper) => {
    const child = spawn(real.helper || real.python, real.helper ? args : ['desktop/backend_entry.py', ...args], { cwd: rootDir, env: real.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', (chunk) => { out += chunk }); child.stderr.on('data', (chunk) => { err += chunk })
    child.on('close', (code) => resolveHelper({ code, out: out.trim(), err: err.slice(-600) }))
    child.on('error', (error) => resolveHelper({ code: -1, out: '', err: String(error) }))
  })
}
async function realApplyStaged(real, candidateId, userId, afterHealth) {
  await real.stop()
  try {
    const applied = await runHelper(real, ['--apply-staged-backup', '--data-dir', real.dir, '--candidate-id', candidateId, '--user-id', userId])
    if (applied.code !== 0) throw Error(applied.out || applied.err || 'apply helper failed')
    const manifest = JSON.parse(applied.out).manifest_sha256
    await real.start()
    const health = await fetch(real.base + '/health'), healthData = await health.json()
    if (!health.ok || healthData.ok !== true || healthData.schema_tables !== 8) throw Error('post-apply live health failed')
    if (afterHealth) await afterHealth()
    const verified = await runHelper(real, ['--verify-staged-backup', '--data-dir', real.dir, '--candidate-id', candidateId])
    if (verified.code !== 0) throw Error(verified.out || verified.err || 'verify helper failed')
    const candidateRoot = join(real.dir, 'restore-candidates', candidateId)
    assert.ok(existsSync(join(candidateRoot, 'candidate.json')) && existsSync(join(candidateRoot, 'rollback', 'lumina.sqlite3')), 'verify preserves candidate and rollback')
    const finalized = await runHelper(real, ['--finalize-staged-backup', '--data-dir', real.dir, '--candidate-id', candidateId])
    if (finalized.code !== 0) throw Error(finalized.out || finalized.err || 'finalize helper failed')
    assert.equal(existsSync(candidateRoot), false)
    return { ok: true, manifest_sha256: manifest, restarted: true }
  } catch (error) {
    await real.stop()
    const rolled = await runHelper(real, ['--rollback-staged-backup', '--data-dir', real.dir, '--candidate-id', candidateId])
    if (rolled.code !== 0) throw Error('rollback failed after ' + String(error.message || error) + ': ' + rolled.out + rolled.err)
    await real.start()
    return { ok: false, error: String(error.message || error) }
  }
}
async function allUnits(base, token, sid) {
  const items = []; let cursor = ''
  do {
    const page = await apiCall(base, token, `/v3/sources/${sid}/units?limit=100${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`)
    assert.equal(page.status, 200); items.push(...page.data.items); cursor = page.data.next_cursor ?? ''
  } while (cursor)
  return items
}
const visibleInkBox = (page, selector) => page.evaluate((sel) => {
  const pane = document.querySelector('.pane-scroll').getBoundingClientRect(), canvas = document.querySelector(sel)
  if (!canvas) return null
  const rect = canvas.getBoundingClientRect(); const top = Math.max(rect.top, pane.top + 24, 80), bottom = Math.min(rect.bottom, pane.bottom - 24, innerHeight - 80)
  return bottom > top + 40 && rect.width > 40 ? { x: rect.left, y: top, width: rect.width, height: bottom - top } : null
}, selector)
async function inkStroke(page, selector) {
  const box = await visibleInkBox(page, selector); assert.ok(box, 'visible ink canvas: ' + selector)
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.25); await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.5, { steps: 4 }); await page.mouse.up()
}
async function runReal() {
  const real = await startReal(), browser = await launchChrome(), { base, secret } = real
  const token = jwt(secret, 'wave2_user'), userId = 'wave2_user'
  try {
    const plain = await startReal(true)
    assert.deepEqual((await apiCall(plain.base, jwt(plain.secret, userId), '/v3/backup/capabilities')).data, { available: false, reason: 'desktop_only', apply: 'desktop_ipc' })
    await plain.close()
    // 1. Real offline gate + banner + AI guard + retry recovery.
    const offCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
    await offCtx.addInitScript((t) => { localStorage.setItem('lumina_bearer_token', t); localStorage.setItem('lumina.theme', 'light') }, token)
    await offCtx.addInitScript(({ user }) => {
      window.__deskOpts = { initialState: { loggedIn: false, mode: 'online', user: null, canEnterOffline: true, offlineReason: 'network', offlineSince: null, authServerUrl: 'https://auth.example.org' },
        offlineState: { loggedIn: true, mode: 'offline', user, canEnterOffline: true, offlineReason: 'network', offlineSince: '2026-12-25T08:00:00.000Z', authServerUrl: 'https://auth.example.org' },
        retries: [{ loggedIn: true, mode: 'online', user, canEnterOffline: false, offlineReason: null, offlineSince: null, authServerUrl: 'https://auth.example.org' }] }
    }, { user })
    await offCtx.addInitScript(desktopInit)
    const offPage = await offCtx.newPage(); offPage.setDefaultTimeout(20000); const offName = watch(offPage)
    await offPage.goto(base + '/#/learn', { waitUntil: 'networkidle' }); await offPage.locator('.auth-gate').waitFor()
    await offPage.locator('[data-offline-enter]').click(); await offPage.locator('.rail').waitFor()
    await offPage.locator('[data-offline-banner]').filter({ hasText: '离线模式：正在使用本机数据' }).waitFor()
    await offPage.locator('.rail-item[aria-label^="全库 AI"]').click()
    await offPage.locator('.toast').filter({ hasText: 'AI 需要联网，当前仅可使用本机学习功能' }).waitFor()
    assert.equal((await offPage.evaluate(async () => (await fetch('/v3/ai/capabilities')).status)), 503, 'offline AI fetch guard')
    await offPage.locator('[data-offline-retry]').click(); await offPage.locator('[data-offline-banner]').waitFor({ state: 'detached' })
    assert.deepEqual(offName.pageErrors, [], 'offline real pageerror: ' + offName.pageErrors.join(' | ')); await offCtx.close()
    console.log('PASS real offline: explicit entry, banner, AI guard, retry recovery')
    // 2. Main desktop bridge against real Uvicorn SQLite (backup + obsidian + reader).
    const mainCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN', acceptDownloads: true })
    await mainCtx.addInitScript((t) => { localStorage.setItem('lumina_bearer_token', t); localStorage.setItem('lumina.theme', 'light') }, token)
    await mainCtx.addInitScript(({ user }) => { window.__deskOpts = { realApply: true, initialState: { loggedIn: true, mode: 'online', user, canEnterOffline: false, offlineReason: null, offlineSince: null, authServerUrl: 'https://auth.example.org' } } }, { user })
    await mainCtx.addInitScript(desktopInit)
    await mainCtx.exposeFunction('__w2aApplyStagedBackup', (candidateId) => realApplyStaged(real, candidateId, userId))
    const page = await mainCtx.newPage(); page.setDefaultTimeout(25000); const app = watch(page); const reqs = []
    page.on('request', (req) => reqs.push(req.url()))
    assert.equal((await apiCall(base, token, '/v3/documents', { method: 'POST', body: { kind: 'note', title: '备份前笔记', markdown: '# 备份前\n\n应随完整备份保留。' } })).status, 201)
    await page.goto(base + '/#/settings?section=library-settings', { waitUntil: 'networkidle' }); await page.locator('[data-backup-group]').waitFor()
    assert.equal(await page.locator('[data-library-export]').count(), 0)
    const [backupDl] = await Promise.all([page.waitForEvent('download'), page.locator('[data-backup-export]').click()])
    assert.equal(backupDl.suggestedFilename(), 'attention-v3-backup.zip')
    const uiSha = (await page.locator('[data-backup-sha]').innerText()).match(/[0-9a-f]{64}/)?.[0]; assert.match(uiSha ?? '', /^[0-9a-f]{64}$/)
    const exportRes = await fetch(base + '/v3/backup/export', { headers: { Authorization: 'Bearer ' + token } }); assert.equal(exportRes.status, 200); assert.match(exportRes.headers.get('content-disposition') ?? '', /attention-v3-backup\.zip/)
    const manifestSha = exportRes.headers.get('x-manifest-sha256') ?? '', backupZip = Buffer.from(await exportRes.arrayBuffer())
    assert.match(manifestSha, /^[0-9a-f]{64}$/); assert.equal(backupZip.subarray(0, 2).toString(), 'PK')
    assert.equal((await apiCall(base, token, '/v3/documents', { method: 'POST', body: { kind: 'note', title: '备份后临时笔记', markdown: '恢复后应消失。' } })).status, 201)
    const docsBefore = (await apiCall(base, token, '/v3/documents')).data.items.map((d) => d.title); assert.ok(docsBefore.includes('备份前笔记') && docsBefore.includes('备份后临时笔记'))
    await page.locator('[data-backup-file]').setInputFiles({ name: 'backup.zip', mimeType: 'application/zip', buffer: backupZip })
    await page.locator('[data-backup-validate]').click(); await page.locator('[data-backup-staged]').waitFor()
    const stagedText = await page.locator('[data-backup-staged]').innerText()
    const candidateId = stagedText.match(/restore_[0-9a-f]{48}/)?.[0]; assert.ok(candidateId, 'real candidate id in staged summary')
    assert.ok(stagedText.includes(manifestSha) && /文件 \d+ 个/.test(stagedText)); for (const table of ['users', 'sources', 'nodes', 'documents', 'edges', 'annotations', 'review_logs', 'study_days']) assert.ok(stagedText.includes(table + ':'), 'staged table ' + table)
    assert.deepEqual(await page.evaluate(() => window.__desk.applied), [], 'real IPC must wait for confirmation')
    await page.locator('[data-backup-apply]').click(); await page.locator('[data-backup-apply-confirm]').click()
    await page.locator('[data-backup-applied]').filter({ hasText: '原库已切换' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.__desk.applied), [candidateId])
    assert.match(await page.locator('[data-backup-applied]').innerText(), new RegExp(manifestSha))
    const docsAfter = (await apiCall(base, token, '/v3/documents')).data.items.map((d) => d.title)
    assert.ok(docsAfter.includes('备份前笔记') && !docsAfter.includes('备份后临时笔记'), 'real apply replaced SQLite with backup: ' + docsAfter.join(','))
    console.log('PASS real backup: capabilities/export header, validate tables/files/sha, confirm IPC apply/live health/verify/finalize via ' + (real.helper ? 'compiled CLI' : 'source CLI'))
    const failedExport = await fetch(base + '/v3/backup/export', { headers: { Authorization: 'Bearer ' + token } }), failedZip = Buffer.from(await failedExport.arrayBuffer())
    const failedForm = new FormData(); failedForm.append('file', new Blob([failedZip], { type: 'application/zip' }), 'rollback.zip')
    const failedStage = await fetch(base + '/v3/backup/restore?expected_sha256=' + failedExport.headers.get('x-manifest-sha256'), { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: failedForm })
    assert.equal(failedStage.status, 200); const failedCandidate = (await failedStage.json()).candidate_id
    assert.equal((await apiCall(base, token, '/v3/documents', { method: 'POST', body: { kind: 'note', title: 'rollback-survivor', markdown: 'keep' } })).status, 201)
    const failedApply = await realApplyStaged(real, failedCandidate, userId, () => writeFile(join(real.dir, 'library', 'verify-drift.bin'), 'drift'))
    assert.equal(failedApply.ok, false); assert.match(failedApply.error, /audit failed/); assert.equal(existsSync(join(real.dir, 'restore-candidates', failedCandidate)), false)
    const rolledTitles = (await apiCall(base, token, '/v3/documents')).data.items.map((d) => d.title)
    assert.ok(rolledTitles.includes('rollback-survivor') && existsSync(join(real.dir, 'library', 'verify-drift.bin')) === false)
    console.log('PASS real backup failure: apply/live health/verify audit failure/rollback restores original SQLite and library')
    // 3. Real Obsidian import -> export -> identical dry-run; single ZIP download.
    const importZip = makeZip([
      ['folder/真实导入.md', '---\ntags: [真实标签, 导入]\n---\n\n# 真实导入笔记\n\n用于 Obsidian 保目录 ZIP 往返。\n'],
      ['assets/data.txt', 'attachment-content-real'],
    ])
    await page.locator('[data-obsidian-file]').setInputFiles({ name: 'vault.zip', mimeType: 'application/zip', buffer: importZip })
    await page.locator('[data-obsidian-preview]').click(); await page.locator('[data-obsidian-preview-result]').waitFor()
    const previewText = await page.locator('[data-obsidian-preview-result]').innerText()
    assert.match(previewText, /create [1-9]/); assert.match(previewText, /attachments [1-9]/)
    assert.ok(previewText.includes('folder/真实导入.md') && previewText.includes('assets/data.txt') && previewText.includes('create'))
    await page.locator('[data-obsidian-apply]').click(); await page.locator('[data-obsidian-result]').waitFor()
    assert.match(await page.locator('[data-obsidian-result]').innerText(), /已导入/)
    const [obsDl] = await Promise.all([page.waitForEvent('download'), page.locator('[data-obsidian-export]').click()])
    assert.equal(obsDl.suggestedFilename(), 'attention-obsidian.zip'); const obsDownloaded = readFileSync(await obsDl.path())
    const obsUiSha = (await page.locator('[data-obsidian-sha]').innerText()).match(/[0-9a-f]{64}/)?.[0]
    const obsExport = await fetch(base + '/v3/notes/obsidian/export-zip', { headers: { Authorization: 'Bearer ' + token } })
    assert.equal(obsExport.status, 200); const obsSha = obsExport.headers.get('x-archive-sha256') ?? '', obsZip = Buffer.from(await obsExport.arrayBuffer())
    assert.match(obsSha, /^[0-9a-f]{64}$/); assert.match(obsUiSha ?? '', /^[0-9a-f]{64}$/)
    for (const bytes of [obsZip, obsDownloaded]) assert.ok(bytes.includes(Buffer.from('folder/真实导入.md')) && bytes.includes(Buffer.from('assets/data.txt')), 'exported ZIP keeps folder and attachment paths')
    await page.locator('[data-obsidian-file]').setInputFiles({ name: 'roundtrip.zip', mimeType: 'application/zip', buffer: obsZip })
    await page.locator('[data-obsidian-preview]').click()
    await page.waitForFunction(() => { const text = document.querySelector('[data-obsidian-counts]')?.textContent ?? ''; return text.includes('create 0') && text.includes('conflict 0') })
    const reText = await page.locator('[data-obsidian-preview-result]').innerText()
    assert.match(reText, /skip [1-9]/); assert.ok(reText.includes('identical'))
    assert.equal(await page.locator('[data-obsidian-entries] li[data-entry-action="conflict"]').count(), 0)
    assert.ok(await page.locator('[data-obsidian-entries] li[data-entry-action="skip"]').count() >= 1)
    console.log('PASS real obsidian: preview/apply, single ZIP export with folder+attachment, re-import all identical/skip')
    // 4. Real windowed reader: ink undo/clear, anchor around jump, quote, resume, 409, PDF box crop.
    const articleText = Array.from({ length: 260 }, (_, i) => `真实长文第 ${i} 段：窗口化读取与锚点跳转在真实 SQLite 后端上保持一致。`).join('\n\n')
    const created = await apiCall(base, token, '/v3/sources', { method: 'POST', body: { kind: 'article', title: '真实长文 ' + Date.now(), text: articleText } })
    assert.equal(created.status, 201, JSON.stringify(created.data)); const sid = created.data.source_id
    const units = await allUnits(base, token, sid), target = units[240]
    assert.equal(target.ordinal, 240); const targetSel = `[data-block="${target.locator.block_id}"]`
    await page.goto(base + '/#/learn?source=' + sid, { waitUntil: 'networkidle' }); await page.reload({ waitUntil: 'networkidle' }); await page.locator('.reader-article [data-block]').first().waitFor()
    reqs.length = 0; assert.ok(await page.locator('.article-page').count() <= 5)
    await page.getByRole('button', { name: '画笔标注', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.article-page[data-page="1"] .ink-canvas')?.getAttribute('data-ink-loaded') === 'true')
    const inkWait = () => page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname.endsWith('/ink/1'))
    let put = inkWait(); await inkStroke(page, '.article-page[data-page="1"] .ink-canvas'); let saved = await (await put).json(); assert.equal(saved.strokes.length, 1)
    put = inkWait(); await page.getByRole('button', { name: '撤销', exact: true }).click(); saved = await (await put).json(); assert.equal(saved.strokes.length, 0)
    put = inkWait(); await inkStroke(page, '.article-page[data-page="1"] .ink-canvas'); await put
    put = inkWait(); await page.getByRole('button', { name: '清空本页', exact: true }).click(); saved = await (await put).json(); assert.equal(saved.strokes.length, 0)
    put = inkWait(); await inkStroke(page, '.article-page[data-page="1"] .ink-canvas'); saved = await (await put).json(); assert.equal(saved.strokes.length, 1)
    assert.equal((await apiCall(base, token, `/v3/sources/${sid}/ink/1`)).data.strokes.length, 1)
    await page.getByRole('button', { name: '退出画笔', exact: true }).click()
    reqs.length = 0
    await page.goto(base + '/#/learn?source=' + sid + '&node=' + target.node_id, { waitUntil: 'networkidle' }); await page.reload({ waitUntil: 'networkidle' })
    await page.locator(targetSel).waitFor()
    await page.waitForFunction((sel) => { const el = document.querySelector(sel); if (!el) return false; const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight }, targetSel)
    assert.ok(reqs.some((url) => url.includes('/units') && url.includes('around=' + target.node_id)), 'real anchor jump requests around')
    await selInBlock(page, target.locator.block_id, 0, 4); await page.locator('.reader-selection').waitFor()
    const annWait = page.waitForResponse((res) => res.url().endsWith('/v3/annotations') && res.request().method() === 'POST')
    await page.locator('.reader-selection').getByRole('button', { name: '存摘录', exact: true }).click()
    assert.equal((await annWait).status(), 201)
    const anns = (await apiCall(base, token, `/v3/annotations?source_id=${sid}`)).data.items
    const ann = anns.find((item) => item.node_id === target.node_id); assert.ok(ann && ann.quote === '真实长文' && ann.anchor.block_id === target.locator.block_id, JSON.stringify(ann))
    const detail = (await apiCall(base, token, `/v3/sources/${sid}`)).data
    const resumed = await apiCall(base, token, `/v3/sources/${sid}/resume`, { method: 'PATCH', body: { base_rev: detail.reader_rev, node_id: target.node_id, locator: target.locator } })
    assert.equal(resumed.status, 200)
    reqs.length = 0
    await page.goto(base + '/#/learn?source=' + sid, { waitUntil: 'networkidle' }); await page.reload({ waitUntil: 'networkidle' })
    await page.locator(targetSel).waitFor()
    await page.waitForFunction((sel) => { const el = document.querySelector(sel); if (!el) return false; const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight }, targetSel)
    assert.ok(reqs.some((url) => url.includes('around=' + target.node_id)), 'real resume jumps to deep un-mounted node')
    const beforeConflict = (await apiCall(base, token, `/v3/sources/${sid}`)).data.reader_rev
    const bump = await apiCall(base, token, `/v3/sources/${sid}/resume`, { method: 'PATCH', body: { base_rev: beforeConflict, node_id: units[0].node_id, locator: units[0].locator } })
    assert.equal(bump.status, 200)
    await page.evaluate(() => { const root = document.querySelector('.pane-scroll'); root.scrollTop += 420 })
    await page.locator('.toast').filter({ hasText: '其他设备更新了阅读位置' }).waitFor()
    const pdfJson = spawnSync(real.python, ['-c', "import base64,json; from scripts.verify_v3_w2 import pdf_fixture; data,pages=pdf_fixture(2); print(json.dumps({'pdf':base64.b64encode(data).decode(),'pages':pages}))"], { cwd: rootDir, encoding: 'utf8' })
    assert.equal(pdfJson.status, 0, pdfJson.stderr); const pdfData = JSON.parse(pdfJson.stdout)
    const pdfForm = new FormData(); pdfForm.append('kind', 'pdf'); pdfForm.append('title', '真实框选 PDF'); pdfForm.append('pages', JSON.stringify(pdfData.pages))
    pdfForm.append('file', new Blob([Buffer.from(pdfData.pdf, 'base64')], { type: 'application/pdf' }), 'real-box.pdf')
    const pdfUp = await fetch(base + '/v3/sources', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: pdfForm }); assert.equal(pdfUp.status, 201)
    const pdfSid = (await pdfUp.json()).source_id
    await page.goto(base + '/#/learn?source=' + pdfSid, { waitUntil: 'networkidle' }); await page.reload({ waitUntil: 'networkidle' }); await page.locator('.pdf-page[data-page="1"][aria-busy="false"]').waitFor()
    await page.getByRole('button', { name: '框选公式/图表', exact: true }).click(); const pdfBox = page.locator('.pdf-box').first(); await pdfBox.waitFor()
    const pdfRect = await pdfBox.boundingBox(); await page.mouse.move(pdfRect.x + pdfRect.width * 0.3, pdfRect.y + pdfRect.height * 0.3); await page.mouse.down()
    await page.mouse.move(pdfRect.x + pdfRect.width * 0.7, pdfRect.y + pdfRect.height * 0.6, { steps: 5 }); await page.mouse.up()
    await page.locator('.reader-selection').filter({ hasText: '本地预览 · 确认后才上传裁图' }).waitFor()
    await page.locator('.reader-selection').getByRole('button', { name: '取消摘录', exact: true }).click()
    assert.deepEqual(app.pageErrors, [], 'real pageerror: ' + app.pageErrors.join(' | '))
    assert.ok(app.consoleErrors.every((text) => /409/.test(text)), 'unexpected real console errors: ' + app.consoleErrors.join(' | '))
    assert.ok(reqs.filter((url) => url.includes(`/v3/sources/${sid}/units`)).length <= 6, 'real windowed unit requests stay bounded')
    assert.doesNotMatch(real.log(), /Traceback/)
    await mainCtx.close()
    console.log('PASS real reader: window, ink undo/clear, around anchor, quote annotation, resume, 409 conflict, PDF box crop')
  } finally { await browser.close(); await real.close() }
}
const argv = process.argv.slice(2)
if (argv.includes('--real-server')) await runReal()
else {
  const stub = await startStub(), browser = await launchChrome()
  try {
    await verifyOffline(browser, stub)
    await verifyDataManagement(browser, stub)
    await verifyReader(browser, stub)
  } finally { await browser.close(); await stub.close() }
}
