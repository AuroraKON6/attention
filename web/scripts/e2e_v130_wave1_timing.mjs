// v1.3.0 Wave 1 timing regressions: Studio 409 close-guard and delayed DELETE account-switch cache isolation.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { launchChrome, watch, webDir } from './e2e_v12_cold.mjs'

const distDir = join(webDir, 'dist')
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff' }
const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
function send(res, status, body) {
  if (body === undefined || body === null) { res.writeHead(status); res.end(); return }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}
async function readBody(req) { let raw = ''; for await (const chunk of req) raw += chunk; if (!raw) return {}; try { return JSON.parse(raw) } catch { return {} } }
function quizContent() {
  return { questions: [
    { id: 'q1', type: 'single', question: 'softmax 的作用是什么？', options: ['把分数变成概率', '按大小排序', '只保留正数'], answer_index: 0, explanation: '归一化。' },
    { id: 'q2', type: 'single', question: '温度升高时分布？', options: ['更尖', '更平', '归零'], answer_index: 1, explanation: '高温更平。' },
  ] }
}
async function startStub() {
  const now = () => new Date().toISOString()
  const tokens = { 'timing-a': 'user_a', 'timing-b': 'user_b' }
  const works = new Map()
  const baseWork = (id, title) => ({
    id, studio_kind: 'quiz', title, mode: 'local', source_count: 1, source_refs: ['doc:doc_db'], created_at: now(), updated_at: now(),
    summary: '已完成', schema_version: 2, status: 'ready', rev: 1, content_rev: 5, estimated_calls: 1, actual_calls: 1, error: null,
    content: quizContent(), config_json: null, outline_json: null, progress_json: { quiz: null, report: null }, enrollments: [], note_save: null,
  })
  works.set('stu_conflict', baseWork('stu_conflict', '冲突测验'))
  works.set('stu_discard', baseWork('stu_discard', '放弃测验'))
  const state = {
    sources: [{ source_id: 'src_shared', kind: 'video', title: '公开公开课', url: null, origin: 'provided', compiled: true, unit_count: 6, ownership: 'shared' }],
    works, conflictNext: false, failWorkGet: false, progressCalls: [], deletes: [], holdDelete: null, holdProgress: null,
  }
  const meOf = (uid) => ({
    user_id: uid, email: uid + '@example.com', display_name: uid, plan: 'pro_month', plan_until: null, quota_month: '2026-12',
    voice_limit_sec: 3600, voice_used_sec: 0, ai_unlimited: false, ai_used: 0, ai_limit: 100, ai_day: '2026-12-25',
    storage_bytes: 50000, storage_limit_bytes: 1073741824, avatar: { vrm_url: '', voice_id: '', persona: { name: '小禾', style: '温暖清晰' } },
  })
  function uidOf(req) {
    const auth = String(req.headers.authorization || '')
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    return tokens[token] || 'user_a'
  }
  async function api(req, res, url, body) {
    const path = url.pathname, method = req.method, uid = uidOf(req)
    if (method === 'GET' && path === '/me') return send(res, 200, meOf(uid))
    if (method === 'GET' && path === '/v3/entitlements') return send(res, 200, { plan: 'pro_month', plan_until: null, storage_bytes: 50000, storage_limit_bytes: 1073741824, ai_used: 0, ai_limit: 100, ai_day: '2026-12-25', ai_unlimited: false, features: { multiple_sources: true, deep_model: true } })
    if (method === 'GET' && (path === '/v3/ai/capabilities' || path === '/v3/studio/capabilities')) return send(res, 200, { configured: true, provider: 'bailian', chat_model: 'qwen-plus', chat_models: [{ id: 'qwen-plus', tag: '推荐' }], vision_enabled: true, tts_enabled: true, embedding_enabled: false, image_enabled: true, image_model: 'qwen-image', asr_enabled: false, note_context_limit: 60000, studio_context_limit: 100000, ai_mode: 'custom', agent_available: false, agent_route: 'none', text_configured: true, image_configured: false, tts_configured: false })
    if (method === 'GET' && path === '/v3/sources') return send(res, 200, { items: state.sources, next_cursor: null })
    const srcDelete = path.match(/^\/v3\/sources\/([^/]+)$/)
    if (method === 'DELETE' && srcDelete) {
      const id = decodeURIComponent(srcDelete[1]); state.deletes.push({ id, uid })
      if (state.holdDelete) await state.holdDelete
      const hit = state.sources.find((s) => s.source_id === id)
      if (!hit) return send(res, 404, { detail: 'source_not_found' })
      state.sources = state.sources.filter((s) => s.source_id !== id)
      return send(res, 200, { source_id: id, action: 'removed', freed_bytes: 2048, deleted_nodes: 2, deleted_annotations: 1, deleted_review_logs: 3 })
    }
    if (method === 'GET' && path === '/v3/tags') return send(res, 200, { items: [], next_cursor: null })
    if (method === 'GET' && path === '/v3/documents/suggest') return send(res, 200, { items: [], next_cursor: null })
    if (method === 'GET' && path === '/v3/documents') return send(res, 200, { items: [], next_cursor: null })
    if (method === 'GET' && path === '/v3/graph') return send(res, 200, { nodes: [], edges: [], tags: [], stats: { documents: 0, sources: state.sources.length, concepts: 0, tags: 0, links: 0 }, folders: [] })
    if (method === 'GET' && path === '/v3/studio/sources') return send(res, 200, { sources: [] })
    if (method === 'GET' && path === '/v3/studio/artifacts') return send(res, 200, { items: [...works.values()].map((work) => ({ id: work.id, studio_kind: work.studio_kind, title: work.title, mode: work.mode, source_count: 1, created_at: work.created_at, summary: work.summary, schema_version: 2, status: work.status, rev: work.rev, updated_at: work.updated_at, estimated_calls: 1, actual_calls: 1, error: null })) })
    if (method === 'GET' && path === '/reviews/due') return send(res, 200, { items: [], total: 0 })
    const workMatch = path.match(/^\/v3\/studio\/works\/([^/]+)(?:\/(progress))?$/)
    if (workMatch) {
      const id = decodeURIComponent(workMatch[1]), work = works.get(id)
      if (!work) return send(res, 404, { detail: 'artifact_not_found' })
      if (method === 'GET' && !workMatch[2]) {
        if (state.failWorkGet && id === 'stu_conflict') { state.failWorkGet = false; return send(res, 500, { detail: 'refresh_failed' }) }
        return send(res, 200, work)
      }
      if (method === 'PATCH' && workMatch[2] === 'progress') {
        const entry = { id, base_rev: body.base_rev, progress: body.progress, status: 0 }
        state.progressCalls.push(entry)
        if (state.holdProgress) await state.holdProgress
        if (state.conflictNext) {
          state.conflictNext = false
          work.rev = 2
          work.progress_json = { quiz: { cursor: 0, answers: {} }, report: null }
          entry.status = 409
          return send(res, 409, { detail: 'revision_conflict', current_rev: work.rev })
        }
        if (body.base_rev !== work.rev) { entry.status = 409; return send(res, 409, { detail: 'revision_conflict', current_rev: work.rev }) }
        work.progress_json = body.progress; work.rev += 1; work.updated_at = now(); entry.status = 200
        return send(res, 200, work)
      }
    }
    if (method === 'GET' && path.startsWith('/v3/studio/artifacts/')) return send(res, 404, { detail: 'artifact_not_found' })
    return send(res, 404, { detail: 'not_found' })
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const path = decodeURIComponent(url.pathname)
      if (path === '/me' || path.startsWith('/v3/') || path.startsWith('/reviews/')) {
        const body = req.method === 'GET' || req.method === 'DELETE' ? undefined : await readBody(req)
        return await api(req, res, url, body)
      }
      const rel = path === '/' || path === '/index.html' ? 'index.html' : path.replace(/^\/+/, '')
      if (rel.includes('..')) return send(res, 403, 'forbidden')
      const file = join(distDir, rel)
      if (!existsSync(file)) return extname(rel) ? send(res, 404, 'not_found') : send(res, 200, readFileSync(join(distDir, 'index.html')))
      res.writeHead(200, { 'Content-Type': MIME[extname(rel).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' })
      res.end(readFileSync(file))
    } catch (err) { send(res, 500, { detail: String(err?.message || err) }) }
  })
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen) })
  return { base: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise((resolveClose) => server.close(resolveClose)) }
}
async function openJwt(browser, token) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
  await context.addInitScript((t) => { localStorage.setItem('lumina_bearer_token', t); localStorage.setItem('lumina.theme', 'light') }, token)
  const page = await context.newPage(); page.setDefaultTimeout(15000)
  return { context, page, app: watch(page) }
}
async function openDesktop(browser, user) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
  await context.addInitScript((account) => {
    localStorage.setItem('lumina.theme', 'light')
    localStorage.setItem('lumina.identity', 'jwt.' + account.user_id)
    window.__authUser = account
    window.attentionDesktop = {
      authState: async () => ({ loggedIn: true, user: window.__authUser }),
      onAuthState: (fn) => { window.__authFn = fn; return () => { window.__authFn = null } },
      getSettings: async () => ({ relayUrl: '', relayToken: '', hasRelayToken: false, updateUrl: '', autoCheckUpdates: false, aiMode: 'relay', customProvider: '', customBaseUrl: '', customModel: '', hasCustomApiKey: false, dataDir: '', appVersion: '1.3.0', platform: 'darwin', arch: 'arm64', packaged: false }),
      saveSettings: async (patch) => ({ ok: true, restarted: false, settings: patch }),
      getUpdateState: async () => ({ currentVersion: '1.3.0', phase: 'idle' }),
      checkForUpdates: async () => ({ currentVersion: '1.3.0', phase: 'idle' }),
      onUpdateState: () => () => {},
    }
  }, user)
  const page = await context.newPage(); page.setDefaultTimeout(15000)
  return { context, page, app: watch(page) }
}
async function answerOne(page) {
  await page.locator('.studio-quiz').waitFor()
  await page.getByRole('button', { name: '把分数变成概率', exact: true }).click()
  await page.getByText(/已答 1/).waitFor()
}
async function caches(page) {
  return page.evaluate(() => ['jwt.user_a', 'jwt.user_b'].map((scope) => JSON.parse(localStorage.getItem('lumina.sources.' + scope) || '[]').length))
}

const stub = await startStub(), browser = await launchChrome()
try {
  const conflict = await openJwt(browser, 'timing-a'), p = conflict.page
  await p.goto(stub.base + '/#/studio?artifact=stu_conflict', { waitUntil: 'networkidle' })
  let releaseProgress
  stub.state.holdProgress = new Promise((resolveHold) => { releaseProgress = resolveHold })
  stub.state.conflictNext = true
  await answerOne(p)
  for (let i = 0; i < 30 && stub.state.progressCalls.length < 1; i++) await wait(100)
  assert.equal(stub.state.progressCalls[0].status, 0)
  await p.getByRole('button', { name: '下一题', exact: true }).click()
  await p.getByRole('button', { name: '更平', exact: true }).click()
  await p.getByText(/已答 2/).waitFor()
  stub.state.failWorkGet = true; stub.state.holdProgress = null; releaseProgress()
  await p.locator('.studio-conflict').waitFor()
  await p.locator('.toast').filter({ hasText: '本地修改已保留' }).waitFor()
  await wait(900)
  assert.equal(stub.state.progressCalls.length, 1, '409 must cancel the queued autosave while answering continues')
  assert.equal(stub.state.progressCalls[0].status, 409)
  assert.equal(await p.locator('.studio-conflict').count(), 1)
  assert.equal(stub.state.works.get('stu_conflict').progress_json.quiz.answers.q2, undefined, 'remote draft must remain untouched')
  await wait(3200)
  assert.equal(await p.locator('.toast').filter({ hasText: '本地修改已保留' }).count(), 0)
  await p.keyboard.press('Escape')
  await p.locator('.studio-overlay').click({ position: { x: 4, y: 4 } })
  await p.locator('.studio-sheet').getByRole('button', { name: '关闭', exact: true }).click()
  await p.locator('.studio-sheet').waitFor()
  await p.getByRole('button', { name: /重试保存/ }).waitFor()
  await p.getByRole('button', { name: /放弃.*关闭/ }).waitFor()
  const retryWait = p.waitForResponse((res) => res.url().includes('/stu_conflict/progress') && res.request().method() === 'PATCH')
  await p.getByRole('button', { name: '保留我的进度并重试保存', exact: true }).click()
  const retryRes = await retryWait
  assert.equal(retryRes.status(), 200)
  assert.equal(retryRes.request().postDataJSON().base_rev, 2, 'retry must use current_rev despite failed refresh')
  assert.equal(stub.state.works.get('stu_conflict').progress_json.quiz.answers.q2.picked[0], 1)
  await p.locator('.studio-conflict').waitFor({ state: 'hidden' })
  await p.locator('.studio-sheet').getByRole('button', { name: '关闭', exact: true }).click()
  await p.locator('.studio-sheet').waitFor({ state: 'detached' })
  await p.goto(stub.base + '/#/studio?artifact=stu_conflict', { waitUntil: 'networkidle' })
  await p.reload({ waitUntil: 'networkidle' })
  await p.locator('.studio-quiz').waitFor()
  await p.getByText(/已答 2/).waitFor()
  assert.equal(stub.state.works.get('stu_conflict').progress_json.quiz.answers.q1.picked[0], 0)
  assert.deepEqual(conflict.app.pageErrors, [])
  assert.deepEqual(conflict.app.consoleErrors.filter((text) => !/status of (?:409|500)/.test(text)), [], 'only intentional 409/500 are allowed')
  await conflict.context.close()

  const discard = await openJwt(browser, 'timing-a'), d = discard.page
  stub.state.progressCalls = []; stub.state.conflictNext = true
  await d.goto(stub.base + '/#/studio?artifact=stu_discard', { waitUntil: 'networkidle' })
  await answerOne(d)
  for (let i = 0; i < 30 && stub.state.progressCalls.length < 1; i++) await wait(100)
  await d.locator('.toast').filter({ hasText: '本地修改已保留' }).waitFor()
  await wait(3200)
  await d.locator('.studio-sheet').getByRole('button', { name: '关闭', exact: true }).click()
  await d.locator('.studio-sheet').waitFor()
  await d.getByRole('button', { name: /放弃.*关闭/ }).click()
  await d.locator('.studio-sheet').waitFor({ state: 'detached' })
  assert.deepEqual(discard.app.pageErrors, [])
  assert.deepEqual(discard.app.consoleErrors.filter((text) => !/status of 409/.test(text)), [], 'only intentional 409 is allowed')
  await discard.context.close()
  console.log('PASS timing studio: in-flight 409 cancels autosave, failed refresh retries current_rev=2, close guard and discard')

  const lib = await openDesktop(browser, { user_id: 'user_a', display_name: 'User A', plan: 'pro' })
  const lp = lib.page
  await lp.goto(stub.base + '/#/learn', { waitUntil: 'networkidle' })
  await lp.locator('.library-v8').waitFor()
  await lp.evaluate(() => {
    const meta = JSON.stringify([{ id: 'src_shared', title: '公开公开课', kind: 'video', url: null }])
    localStorage.setItem('lumina.sources.jwt.user_a', meta)
    localStorage.setItem('lumina.sources.jwt.user_b', meta)
  })
  assert.deepEqual(await caches(lp), [1, 1])
  let releaseDelete
  stub.state.holdDelete = new Promise((resolveHold) => { releaseDelete = resolveHold })
  await lp.getByRole('button', { name: '从我的库移除 公开公开课', exact: true }).click()
  await lp.getByRole('dialog').getByRole('button', { name: '确认移除', exact: true }).click()
  for (let i = 0; i < 30 && stub.state.deletes.length < 1; i++) await wait(50)
  assert.equal(stub.state.deletes.length, 1)
  await lp.evaluate(() => {
    window.__authUser = { user_id: 'user_b', display_name: 'User B', plan: 'pro' }
    localStorage.setItem('lumina.identity', 'jwt.user_b')
    window.__authFn?.({ loggedIn: true, user: window.__authUser })
  })
  await lp.getByRole('dialog').waitFor({ state: 'detached' })
  assert.equal(await lp.getByRole('dialog').count(), 0, 'account B must not inherit account A delete modal')
  assert.equal(await lp.getByRole('button', { name: '确认移除', exact: true }).count(), 0)
  const sourceSection = lp.locator('.library-sources .v8-section-toggle')
  await sourceSection.click(); assert.equal(await sourceSection.getAttribute('aria-expanded'), 'false')
  await sourceSection.click(); assert.equal(await sourceSection.getAttribute('aria-expanded'), 'true')
  stub.state.holdDelete = null
  releaseDelete()
  for (let i = 0; i < 40 && (await caches(lp))[0] === 1 && (await caches(lp))[1] === 1; i++) await wait(50)
  assert.deepEqual(await caches(lp), [0, 1], 'delayed DELETE must clear only the originating account cache')
  assert.deepEqual(lib.app.pageErrors, [], 'delete pageerror: ' + lib.app.pageErrors.join(' | '))
  assert.deepEqual(lib.app.consoleErrors, [], 'delete console error: ' + lib.app.consoleErrors.join(' | '))
  await lib.context.close()
  console.log('PASS timing delete: delayed DELETE after switch clears [0, 1] and keeps peer cache')

  stub.state.sources = [{ source_id: 'src_shared', kind: 'video', title: '公开公开课', url: null, origin: 'provided', compiled: true, unit_count: 6, ownership: 'shared' }]
  stub.state.deletes = []
  const unmount = await openDesktop(browser, { user_id: 'user_a', display_name: 'User A', plan: 'pro' }), up = unmount.page
  await up.goto(stub.base + '/#/learn', { waitUntil: 'networkidle' })
  await up.locator('.library-v8').waitFor()
  await up.evaluate(() => {
    const meta = JSON.stringify([{ id: 'src_shared', title: '公开公开课', kind: 'video', url: null }])
    localStorage.setItem('lumina.sources.jwt.user_a', meta)
    localStorage.setItem('lumina.sources.jwt.user_b', meta)
    window.__restartCount = 0
    window.addEventListener('attention:desktop-restarted', () => { window.__restartCount += 1 })
  })
  let releaseUnmountedDelete
  stub.state.holdDelete = new Promise((resolveHold) => { releaseUnmountedDelete = resolveHold })
  await up.getByRole('button', { name: '从我的库移除 公开公开课', exact: true }).click()
  await up.getByRole('dialog').getByRole('button', { name: '确认移除', exact: true }).click()
  for (let i = 0; i < 30 && stub.state.deletes.length < 1; i++) await wait(50)
  assert.equal(stub.state.deletes.length, 1)
  await up.setViewportSize({ width: 1024, height: 900 })
  await up.locator('.library-v8').waitFor({ state: 'detached' })
  await up.evaluate(() => {
    window.__authUser = { user_id: 'user_b', display_name: 'User B', plan: 'pro' }
    localStorage.setItem('lumina.identity', 'jwt.user_b')
    window.__authFn?.({ loggedIn: true, user: window.__authUser })
  })
  await up.setViewportSize({ width: 1440, height: 900 })
  await up.locator('.library-v8').waitFor()
  stub.state.holdDelete = null; releaseUnmountedDelete()
  for (let i = 0; i < 40 && (await caches(up))[0] === 1; i++) await wait(50)
  await wait(250)
  assert.deepEqual(await caches(up), [0, 1])
  assert.equal(await up.locator('.toast').filter({ hasText: '释放 2048 字节' }).count(), 0, 'unmounted delete must not toast in account B')
  assert.equal(await up.evaluate(() => window.__restartCount), 0, 'unmounted delete must not dispatch desktop-restarted')
  assert.deepEqual(unmount.app.pageErrors, [])
  assert.deepEqual(unmount.app.consoleErrors, [])
  await unmount.context.close()
  console.log('PASS timing unmount: 1440→1024 unmount, switch, restore, delayed DELETE has zero toast/restart and [0, 1]')
} finally {
  await browser.close()
  await stub.close()
}
