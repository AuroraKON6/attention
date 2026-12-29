// v1.3.0 Wave 2 R1 Chrome regression: invalid restore reject, offline AI guards, virtual-page ink, paged copy-to-note.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { launchChrome, watch, webDir } from './e2e_v12_cold.mjs'

const distDir = join(webDir, 'dist')
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.mp4': 'video/mp4', '.wasm': 'application/wasm', '.woff2': 'font/woff2' }
const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
const user = { user_id: 'r1_user', email: 'r1@example.com', display_name: 'R1', plan: 'pro', plan_until: null, role: 'user' }
const OFFLINE = 'AI 需要联网，当前仅可使用本机学习功能'

function send(res, status, body, headers = {}) {
  if (body === undefined || body === null || Buffer.isBuffer(body) || typeof body === 'string') { res.writeHead(status, headers); res.end(body ?? undefined); return }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(body))
}
const rawBody = async (req) => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks) }
const jsonBody = async (req) => JSON.parse((await rawBody(req)).toString() || '{}')
const now = () => new Date().toISOString()

function units() {
  return Array.from({ length: 260 }, (_, i) => ({
    node_id: 'rn' + i, ordinal: i, kind: i % 10 === 0 ? 'heading' : 'paragraph', level: i % 10 === 0 ? 2 : undefined,
    body: i % 10 === 0 ? `第 ${i} 节 标题` : `第 ${i} 段正文：虚拟页笔迹切片与分页复制回归。`,
    locator: { type: 'article', block_id: `rblk_${i}` },
  }))
}
function pageUnits(all, query) {
  let rows = [...all].sort((a, b) => a.ordinal - b.ordinal)
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50))
  if (query.cursor) { const after = JSON.parse(Buffer.from(query.cursor, 'base64url').toString()); rows = rows.filter((u) => u.ordinal > after) }
  const items = rows.slice(0, limit), last = items[items.length - 1]
  return { items, next_cursor: rows.length > limit && last ? Buffer.from(JSON.stringify(last.ordinal)).toString('base64url') : null }
}

async function startStub() {
  const allUnits = units(), docs = new Map([['doc_ai', { id: 'doc_ai', parent_id: null, kind: 'note', title: 'AI 基础', tags: ['AI'], rev: 1, updated_at: now(),
    markdown: '# AI 基础\n\n这是人工智能基础笔记。\n\n请选择这段文字进行原位解释测试。', breadcrumbs: [{ id: 'doc_ai', title: 'AI 基础' }] }]])
  const state = { glossRequests: 0, aiRequests: 0, restoreCalls: 0, restoreMode: 'rejected', unitCalls: [], ink: new Map(), created: [] }
  const meta = (doc) => ({ id: doc.id, parent_id: doc.parent_id ?? null, kind: doc.kind, title: doc.title, tags: doc.tags ?? [], rev: doc.rev ?? 1, updated_at: doc.updated_at ?? now() })
  const source = () => ({ source_id: 'src_r1_long', kind: 'article', title: '长文虚拟页笔迹讲义', url: null, origin: 'imported', ownership: 'private', compiled: true, unit_count: allUnits.length, snapshot_hash: 'snap_r1', reader_rev: 1, resume: null, capabilities: { text_layer: true, timeline: false, seek: false, attach_image: true } })
  async function api(req, res, url, method) {
    const path = decodeURIComponent(url.pathname), query = Object.fromEntries(url.searchParams.entries())
    if (path.includes('/gloss')) { state.glossRequests++ }
    if (/^\/v3\/(ai|studio|vibe|agent)(\/|$)|^\/v3\/search\/ask|^\/v3\/graph\/insight/.test(path)) { state.aiRequests++; return send(res, 503, { detail: 'ai_unavailable' }) }
    if (method === 'GET' && path === '/me') return send(res, 200, { ...user, quota_month: '2026-12', voice_limit_sec: 3600, voice_used_sec: 0, ai_unlimited: false, ai_used: 0, ai_limit: 100, ai_day: '2026-12-25', storage_bytes: 5000, storage_limit_bytes: 1073741824, avatar: { vrm_url: '', voice_id: '', persona: { name: '小禾', style: '温暖清晰' } } })
    if (method === 'GET' && path === '/v3/entitlements') return send(res, 200, { plan: 'pro_month', plan_until: null, storage_bytes: 5000, storage_limit_bytes: 1073741824, ai_used: 0, ai_limit: 100, ai_day: '2026-12-25', ai_unlimited: false, features: { multiple_sources: true, deep_model: true } })
    if (method === 'GET' && path === '/auth/config') return send(res, 200, { auth_required: true, channels: ['email'], dev_otp: false, smtp_configured: false, sms_configured: false, password_login_enabled: true, otp_login_enabled: true, allow_self_register: true, test_accounts: [] })
    if (method === 'GET' && path === '/v3/sources') return send(res, 200, { items: [{ source_id: source().source_id, kind: 'article', title: source().title, origin: 'imported', compiled: true, unit_count: allUnits.length, ownership: 'private' }], next_cursor: null })
    if (method === 'GET' && path === '/v3/sources/src_r1_long') return send(res, 200, source())
    if (method === 'GET' && path === '/v3/sources/src_r1_long/units') { state.unitCalls.push(query); return send(res, 200, pageUnits(allUnits, query)) }
    if (path === '/v3/sources/src_r1_long/ink/1') {
      if (method === 'GET') return send(res, 200, { reader_rev: 1, page: 1, client_id: null, strokes: state.ink.get('1') ?? [] })
      const body = await jsonBody(req); state.ink.set('1', body.strokes ?? []); return send(res, 200, { reader_rev: 2, page: 1, client_id: body.client_id, strokes: body.strokes ?? [] })
    }
    if (method === 'GET' && (path === '/v3/tags' || path === '/v3/documents/suggest')) return send(res, 200, { items: [], next_cursor: null })
    if (method === 'GET' && path === '/v3/graph') return send(res, 200, { nodes: [], edges: [], tags: [], stats: { documents: docs.size, sources: 1, concepts: 0, tags: 0, links: 0 }, folders: [] })
    if (method === 'GET' && path === '/v3/documents') { const parent = query.parent_id ?? null; return send(res, 200, { items: [...docs.values()].filter((d) => (d.parent_id ?? null) === parent).map(meta), next_cursor: null }) }
    if (method === 'POST' && path === '/v3/documents') {
      const body = await jsonBody(req), id = 'doc_copied_' + (state.created.length + 1)
      const doc = { id, parent_id: body.parent_id ?? null, kind: body.kind ?? 'note', title: body.title ?? '未命名', tags: body.tags ?? [], rev: 1, updated_at: now(), markdown: body.markdown ?? '', breadcrumbs: [{ id, title: body.title ?? '未命名' }] }
      state.created.push({ body, id }); docs.set(id, doc); return send(res, 201, doc)
    }
    const docMatch = path.match(/^\/v3\/documents\/([^/]+)(?:\/(links|backlinks))?$/)
    if (docMatch) {
      if (docMatch[2]) return send(res, 200, { items: [], next_cursor: null })
      const doc = docs.get(docMatch[1]); return doc ? send(res, 200, doc) : send(res, 404, { detail: 'document_not_found' })
    }
    if (method === 'GET' && path === '/v3/backup/capabilities') return send(res, 200, { available: true, reason: 'ok', apply: 'desktop_ipc' })
    if (method === 'GET' && path === '/v3/backup/export') return send(res, 200, Buffer.from('PK\x05\x06' + '\x00'.repeat(18), 'binary'), { 'Content-Type': 'application/zip', 'X-Manifest-SHA256': 'a'.repeat(64) })
    if (method === 'POST' && path === '/v3/backup/restore') {
      state.restoreCalls++; await rawBody(req)
      if (state.restoreMode === 'rejected') return send(res, 200, { ok: false, status: 'rejected' })
      return send(res, 422, { detail: 'unexpected' })
    }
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
    } catch (error) { send(res, 500, { detail: String(error?.message || error) }) }
  })() })
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen) })
  return { base: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise((resolveClose) => server.close(resolveClose)) }
}

function desktopInit() {
  const opts = window.__deskOpts || {}, desk = window.__desk = { applied: [], tests: 0, retries: 0 }
  let state = opts.initialState
  const settings = { relayUrl: '', relayToken: '', hasRelayToken: false, relayTokenPreview: '', updateUrl: '', autoCheckUpdates: true, aiMode: 'relay', customProvider: 'bailian', customBaseUrl: '', customModel: '', hasCustomApiKey: false, customApiKeyPreview: '', dataDir: '~/data', appVersion: '1.3.0', platform: 'darwin', arch: 'arm64', packaged: true }
  window.attentionDesktop = {
    platform: 'darwin', setTitleBarTheme: async () => 'light', getSettings: async () => settings, saveSettings: async () => ({ ok: true, restarted: false, settings }),
    testRelay: async () => { desk.tests++; return { ok: true, latencyMs: 1, configured: true, models: [] } }, testAi: async () => { desk.tests++; return { ok: true, latencyMs: 1, configured: true, models: [] } },
    revealSecret: async () => '', openDataDir: async () => {}, getUpdateState: async () => ({ phase: 'idle', currentVersion: '1.3.0' }), checkForUpdates: async () => ({ phase: 'idle', currentVersion: '1.3.0' }), downloadUpdate: async () => ({ phase: 'idle', currentVersion: '1.3.0' }), installAndRestart: async () => ({ ok: true }), onUpdateState: () => () => {}, onAuthState: () => () => {},
    uiPrefsLoad: async () => null, uiPrefsSave: async () => true, authState: async () => state, authConfig: async () => ({ ok: true, status: 200, data: { auth_required: true, channels: ['email'], dev_otp: false, smtp_configured: false, sms_configured: false, password_login_enabled: true, otp_login_enabled: true, allow_self_register: true, test_accounts: [] } }),
    authSendCode: async () => ({ ok: false, status: 503, detail: 'offline' }), authVerify: async () => ({ loggedIn: false, error: 'offline', errorStatus: 503 }), authPasswordLogin: async () => ({ loggedIn: false, error: 'offline', errorStatus: 503 }), authLogout: async () => state,
    authEnterOffline: async () => { state = opts.offlineState; return state }, authRetryOnline: async () => { desk.retries++; return state },
    applyStagedBackup: async (candidateId) => { desk.applied.push(candidateId); return { ok: true, manifest_sha256: 'a'.repeat(64), restarted: true } },
  }
}

async function openDesk(browser, base, opts) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN', acceptDownloads: true })
  await context.addInitScript((value) => { window.__deskOpts = value; localStorage.setItem('lumina.theme', 'light'); localStorage.setItem('lumina_bearer_token', 'r1-token') }, opts)
  await context.addInitScript(desktopInit)
  const page = await context.newPage(); page.setDefaultTimeout(20000); return { context, page, app: watch(page) }
}

async function verifyInvalidRestore(browser, stub) {
  const run = await openDesk(browser, stub.base, { initialState: { loggedIn: true, mode: 'online', user, canEnterOffline: false, offlineReason: null, offlineSince: null, authServerUrl: 'https://auth.example.org' } })
  await run.page.goto(stub.base + '/#/settings?section=library-settings', { waitUntil: 'networkidle' }); await run.page.locator('[data-backup-group]').waitFor()
  await run.page.locator('[data-backup-file]').setInputFiles({ name: 'backup.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\x05\x06' + '\x00'.repeat(18), 'binary') })
  await run.page.locator('[data-backup-validate]').click()
  await run.page.locator('[data-backup-error]').filter({ hasText: '备份验真响应无效' }).waitFor()
  assert.equal(stub.state.restoreCalls, 1)
  assert.equal(await run.page.locator('[data-backup-staged]').count(), 0)
  assert.equal(await run.page.locator('[data-backup-apply]').count(), 0)
  assert.deepEqual(await run.page.evaluate(() => window.__desk.applied), [])
  assert.deepEqual(run.app.pageErrors, [], 'invalid restore pageerror: ' + run.app.pageErrors.join(' | '))
  await run.context.close()
  console.log('PASS r1 invalid restore: HTTP 200 ok:false rejected, no candidate/confirm/IPC')
}

async function verifyOfflineAi(browser, stub) {
  const offlineState = { loggedIn: true, mode: 'offline', user, canEnterOffline: true, offlineReason: 'network', offlineSince: null, authServerUrl: 'https://auth.example.org' }
  const run = await openDesk(browser, stub.base, { initialState: { loggedIn: false, mode: 'online', user: null, canEnterOffline: true, offlineReason: 'network', offlineSince: null, authServerUrl: 'https://auth.example.org' }, offlineState })
  const p = run.page
  stub.state.aiRequests = 0; stub.state.aiPaths = []; stub.state.glossRequests = 0
  await p.goto(stub.base + '/#/learn', { waitUntil: 'networkidle' }); await p.locator('[data-offline-enter]').waitFor()
  await p.locator('[data-offline-enter]').click(); await p.locator('.rail').waitFor()
  await p.locator('[data-offline-banner]').waitFor(); await p.locator('.tree-main[title="AI 基础"]').click()
  await p.locator('.cm-content').filter({ hasText: '人工智能基础笔记' }).waitFor()
  assert.equal(await p.locator('.toast').filter({ hasText: OFFLINE }).count(), 0, 'opening AI titled note must not be blocked')
  const line = p.locator('.cm-line').filter({ hasText: '请选择这段文字' }).first()
  await line.click({ position: { x: 2, y: 10 } }); await p.keyboard.press('Home')
  for (let i = 0; i < 4; i++) await p.keyboard.press('Shift+ArrowRight')
  await p.locator('.selection-ai').waitFor(); await p.locator('.selection-ai').getByRole('button', { name: '原位解释', exact: true }).click()
  await p.locator('.toast').filter({ hasText: OFFLINE }).waitFor()
  assert.equal(stub.state.glossRequests, 0, 'offline gloss click must send zero /gloss requests')
  const blocked = await p.evaluate(async () => { const res = await fetch('/v3/documents/doc_ai/gloss', { method: 'POST', body: '{}' }); return { status: res.status, body: await res.json() } })
  assert.equal(blocked.status, 503); assert.equal(blocked.body.detail, OFFLINE); assert.equal(stub.state.glossRequests, 0)
  await p.goto(stub.base + '/#/settings?section=ai-accounts', { waitUntil: 'networkidle' })
  await p.locator('[data-settings-section="ai-accounts"]').waitFor(); await p.locator('[data-ai-save]').waitFor()
  await p.locator('[data-settings-section="ai-accounts"]').getByRole('button', { name: '测试连接', exact: true }).click()
  await p.locator('.sc-alert.is-error').filter({ hasText: OFFLINE }).waitFor()
  assert.equal(await p.evaluate(() => window.__desk.tests), 0, 'offline AI connection test must send zero IPC')
  assert.equal(stub.state.aiRequests, 0, 'offline AI must not reach server AI routes: ' + stub.state.aiPaths.join(','))
  assert.deepEqual(run.app.pageErrors, [], 'offline pageerror: ' + run.app.pageErrors.join(' | '))
  await run.context.close()
  console.log('PASS r1 offline AI: AI-titled note opens, gloss blocked with 0 /gloss, AI test blocked with 0 IPC')
}

const visibleInkBox = (page) => page.evaluate(() => {
  const pane = document.querySelector('.pane-scroll').getBoundingClientRect(), canvas = document.querySelector('.article-page[data-page="3"] .ink-canvas')
  if (!canvas) return null
  const rect = canvas.getBoundingClientRect(), top = Math.max(rect.top, pane.top + 24, 80), bottom = Math.min(rect.bottom, pane.bottom - 24, innerHeight - 80)
  return bottom > top + 40 && rect.width > 40 ? { x: rect.left, y: top, width: rect.width, height: bottom - top } : null
})

async function verifyVirtualInkAndCopy(browser, stub) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
  await context.addInitScript(() => { localStorage.setItem('lumina_bearer_token', 'r1-token'); localStorage.setItem('lumina.theme', 'light') })
  const page = await context.newPage(); page.setDefaultTimeout(20000); const app = watch(page)
  await page.goto(stub.base + '/#/learn?source=src_r1_long', { waitUntil: 'networkidle' }); await page.locator('.reader-article [data-block]').first().waitFor()
  assert.ok(stub.state.unitCalls.length <= 2, 'first screen must stay paged: ' + stub.state.unitCalls.length)
  await page.evaluate(() => { const root = document.querySelector('.pane-scroll'); root.scrollTop = root.scrollHeight })
  await page.waitForFunction(() => document.querySelector('.article-page[data-page="3"]')?.getAttribute('data-loaded') === 'true')
  await wait(350)
  assert.ok(await page.locator('.article-page').count() <= 5, 'mounted pages <=5')
  assert.ok(await page.locator('.ink-canvas').count() <= 5, 'InkCanvas <=5')
  assert.equal(await page.locator('.article-page[data-page="3"] .ink-canvas').count(), 1, 'virtual page 3 must mount logical page-1 InkCanvas')
  await page.getByRole('button', { name: '画笔标注', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.article-page[data-page="3"] .ink-canvas')?.getAttribute('data-ink-loaded') === 'true')
  const draw = async () => {
    const box = await visibleInkBox(page); assert.ok(box, 'visible page-3 ink canvas')
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.3); await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.55, { steps: 5 }); await page.mouse.up()
  }
  const inkPut = () => page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname.endsWith('/v3/sources/src_r1_long/ink/1'))
  let put = inkPut(); await draw(); let saved = await (await put).json()
  assert.equal(saved.strokes.length, 1)
  const ys = saved.strokes[0].points.filter((_, i) => i % 2 === 1)
  assert.ok(ys.every((y) => y >= 0.66 && y <= 1), 'virtual page 3 ink mapped into logical page-1 third slice: ' + ys.join(','))
  put = inkPut(); await page.getByRole('button', { name: '撤销', exact: true }).click(); assert.equal((await (await put).json()).strokes.length, 0)
  put = inkPut(); await draw(); assert.equal((await (await put).json()).strokes.length, 1)
  const inkGet = page.waitForResponse((res) => res.request().method() === 'GET' && new URL(res.url()).pathname.endsWith('/v3/sources/src_r1_long/ink/1'))
  await page.reload({ waitUntil: 'networkidle' }); await page.locator('.reader-article [data-block]').first().waitFor()
  await page.evaluate(() => { const root = document.querySelector('.pane-scroll'); root.scrollTop = root.scrollHeight })
  await page.waitForFunction(() => document.querySelector('.article-page[data-page="3"] .ink-canvas')?.getAttribute('data-ink-loaded') === 'true')
  assert.equal((await (await inkGet).json()).strokes.length, 1, 'reload restores persisted virtual-page ink from /ink/1')
  await page.getByRole('button', { name: '画笔标注', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.article-page[data-page="3"] .ink-canvas')?.getAttribute('data-ink-loaded') === 'true')
  put = inkPut(); await page.getByRole('button', { name: '清空本页', exact: true }).click(); assert.equal((await (await put).json()).strokes.length, 0)
  const copyWait = page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/v3/documents')
  await page.getByRole('button', { name: '复制为笔记', exact: true }).click()
  const copyRes = await copyWait; assert.equal(copyRes.status(), 201)
  const markdown = stub.state.created.at(-1)?.body?.markdown ?? ''
  assert.ok(markdown.includes('第 0 节 标题') && markdown.includes('第 259 段正文'), 'copy must include the last paged unit')
  assert.ok(stub.state.unitCalls.length > 2, 'copy must page remaining units')
  assert.deepEqual(app.pageErrors, [], 'reader pageerror: ' + app.pageErrors.join(' | '))
  await context.close()
  console.log('PASS r1 reader: virtual page-3 InkCanvas maps to /ink/1 undo/clear/persist; paged copy-to-note includes last unit')
}

const stub = await startStub(), browser = await launchChrome()
try {
  await verifyInvalidRestore(browser, stub)
  await verifyOfflineAi(browser, stub)
  await verifyVirtualInkAndCopy(browser, stub)
} finally { await browser.close(); await stub.close() }
