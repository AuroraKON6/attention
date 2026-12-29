// Wave 1A real-backend + real-Chrome integration: V14-09 index preview/copy/replace,
// V14-10 three-column recall card-back confirmation, V14-11 backend preview_days + attempt_id
// idempotency, V14-14 insufficient_material failure panel and mixed-mode reconciliation.
// Only the external model/TTS peers are controlled; the app, JWT, SQLite and Chrome are real.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v140-w1a/screenshots')
await mkdir(shots, { recursive: true })
const python = join(root, '.venv/bin/python')
const paragraph = '边际成本指再多生产一件产品所增加的总成本。决定是否接下一笔订单时，要看额外收入能否覆盖新增成本。'
const note = ['## 多做一件，要花多少钱？', '', paragraph, '', '已经付过的租金不会因为多做一件而改变。'].join('\n')

function track(page, errors) {
  page.setDefaultTimeout(9000)
  page.on('pageerror', e => errors.push('pageerror: ' + e.message))
  page.on('console', m => { if (m.type() === 'error' && !/409 \(Conflict\)/.test(m.text())) errors.push('console: ' + m.text()) })
  page.on('response', r => { if (r.status() >= 400 && r.status() !== 409) errors.push([new URL(r.url()).pathname, r.status()]) })
  page.on('websocket', () => errors.push('WS'))
}
const btn = (name, parent) => parent.getByRole('button', { name, exact: true })

// ---------- V14-09 / V14-10 / V14-11 / V14-14 insufficient_material (local backend) ----------
await withServer(async ({ browser, base, api, token, read }) => {
  const post = (p, d) => api(p, d, 'POST', 'unified')
  const doc = await post('/v3/documents', { kind: 'note', title: '成本决策', markdown: note, tags: ['经济学'] })
  await post('/v3/documents', { kind: 'note', title: '课后练习', markdown: '核对成本变化。' })
  await post('/v3/sources', { kind: 'article', title: '生产成本', text: '# 成本\n\n' + paragraph })
  const path = '/v3/documents/' + doc.id
  const errors = []
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  track(page, errors)
  const rateCalls = []
  page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/rate')) rateCalls.push(r.postDataJSON()) })
  await page.addInitScript(t => localStorage.setItem('lumina_bearer_token', t), token)
  const loc = s => page.locator(s)
  const click = (n, p = page) => btn(n, p).click()
  const dialog = () => loc('.dialog').filter({ hasText: '预览知识库索引' })

  // V14-09: preview is zero-write; copy creates; explicit replace keeps the same doc; stale base_rev 409s.
  await page.goto(base + '/#/graph')
  await loc('.kg-map').waitFor()
  const graphBefore = await read('/v3/graph')
  await click('生成索引笔记')
  await dialog().waitFor()
  await dialog().getByText('篇笔记').waitFor()
  assert.match(await dialog().innerText(), /核心概念|笔记/)
  assert.deepEqual((await read('/v3/graph')).nodes.length, graphBefore.nodes.length, 'preview must not write')
  const copyRes = page.waitForResponse(r => r.url().endsWith('/v3/graph/index-note') && r.request().postDataJSON()?.mode === 'copy')
  await click('另存为新索引', dialog())
  const copied = await copyRes
  assert.equal(copied.status(), 201)
  const indexId = (await copied.json()).doc_id
  await loc('.toast').getByText('打开全文').waitFor()
  await loc('.toast').first().waitFor({ state: 'hidden' })
  // replace with the previewed base_rev keeps the same document
  await click('生成索引笔记')
  await dialog().waitFor()
  const replaceRes = page.waitForResponse(r => r.url().endsWith('/v3/graph/index-note') && r.request().postDataJSON()?.mode === 'replace')
  await click('替换当前索引', dialog())
  const replaced = await replaceRes
  assert.equal(replaced.status(), 200)
  assert.equal((await replaced.json()).doc_id, indexId)
  await loc('.toast').first().waitFor({ state: 'hidden' })
  // open the preview, then bump the index rev elsewhere so the previewed base_rev is stale -> 409 + refresh prompt
  await click('生成索引笔记')
  await dialog().waitFor()
  const idx = await read('/v3/documents/' + indexId)
  await api('/v3/documents/' + indexId, { base_rev: idx.rev, markdown: idx.markdown + '\n\n外部改动。' }, 'PATCH', 'unified')
  const staleRes = page.waitForResponse(r => r.url().endsWith('/v3/graph/index-note') && r.request().postDataJSON()?.mode === 'replace')
  await click('替换当前索引', dialog())
  assert.equal((await staleRes).status(), 409)
  await loc('.toast').getByText(/索引已在别处更新/).waitFor()
  await page.keyboard.press('Escape')
  await loc('.toast').first().waitFor({ state: 'hidden' })
  console.log('PASS V14-09 preview zero-write, copy 201, replace same doc, stale base_rev 409 refresh prompt')

  // V14-10: three columns; card back defaults to section_text (never the wrong draft); enroll uses confirmed text.
  await page.goto(base + '/#/learn?doc=' + doc.id)
  await loc('.cm-content').waitFor()
  await loc('.cm-line').filter({ hasText: '边际成本指' }).first().click()
  await page.keyboard.press('End')
  await click('遮罩复述', loc('.pane-actions'))
  const veil = loc('.icap-recall')
  const draft = veil.locator('textarea')
  await draft.fill('错误草稿：边际成本就是平均成本。')
  await click('提交点评', veil)
  await loc('.icap-verdict').waitFor()
  await loc('.icap-recall-columns').waitFor()
  assert.equal(await loc('.icap-recall-columns .icap-col').count(), 3)
  const original = await loc('.icap-recall-original').innerText()
  const attempt = await loc('.icap-recall-attempt').innerText()
  const cardBack = loc('.icap-recall-cardback')
  assert.ok(original.includes('边际成本指'), 'original column shows section_text')
  assert.equal(attempt, '错误草稿：边际成本就是平均成本。')
  assert.ok((await cardBack.innerText()).includes('边际成本指'), 'card back defaults to section_text')
  assert.doesNotMatch(await cardBack.innerText(), /错误草稿/, 'wrong draft must not auto-fill the card back')
  await cardBack.fill('确认卡背：边际成本只看产量变化带来的支出变化。')
  const enrollReq = page.waitForRequest(r => r.url().endsWith('/recall-enroll') && r.method() === 'POST')
  await click('加入复习', veil)
  const enrollPayload = (await enrollReq).postDataJSON()
  assert.equal(enrollPayload.summary, '确认卡背：边际成本只看产量变化带来的支出变化。')
  await btn('已加入复习', veil).waitFor()
  assert.equal((await read('/reviews/due')).items.length, 1)
  assert.equal((await read(path)).markdown, note, 'recall must not pollute the editor')
  await click('退出', veil)
  assert.equal((await read(path)).markdown, note)
  // undo stack intact: a real edit still undoes in one step after the recall session
  await loc('.cm-line').filter({ hasText: '已经付过的租金' }).first().click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('（短期）')
  await page.waitForFunction(() => document.querySelector('.save-state')?.textContent === '已保存')
  await loc('.cm-content').focus()
  await page.keyboard.press('ControlOrMeta+z')
  await page.waitForFunction(() => document.querySelector('.save-state')?.textContent === '已保存')
  assert.equal((await read(path)).markdown, note, 'single undo restores the pre-recall edit')
  console.log('PASS V14-10 three columns, card back defaults to section_text, confirmed enroll, no editor/undo pollution')

  // V14-11: backend preview_days drive the buttons; same attempt_id replays idempotently; stale expected_rev 409s.
  const due = (await read('/reviews/due')).items
  assert.equal(due.length, 1)
  const card = due[0]
  assert.ok(card.preview_days && typeof card.schedule_rev === 'number', 'due carries backend preview_days + schedule_rev')
  await page.goto(base + '/#/review')
  await loc('.rate-next').first().waitFor()
  const shown = await loc('.rate-next').allInnerTexts()
  for (const g of [1, 2, 3, 4]) assert.equal(shown[g - 1].trim(), card.preview_days[String(g)] + ' 天', 'grade ' + g + ' preview from backend')
  if (await loc('.rv-reveal').count()) await loc('.rv-reveal').click()
  const rateRes = page.waitForResponse(r => r.url().endsWith('/rate') && r.request().method() === 'POST')
  await page.locator('button').filter({ hasText: '记牢' }).first().click()
  const rated = await rateRes
  assert.equal(rated.status(), 200)
  const body = await rated.json()
  assert.equal(rateCalls.length, 1)
  const rateAttempt = rateCalls[0]
  assert.match(rateAttempt.attempt_id, /^[A-Za-z0-9_-]{8,64}$/)
  assert.equal(rateAttempt.expected_rev, card.schedule_rev)
  assert.equal(body.schedule_rev, card.schedule_rev + 1)
  assert.ok(body.preview_days, 'rate response carries preview_days')
  // replay the identical attempt -> idempotent, no second scheduled log
  const replay = await api('/reviews/' + card.node_id + '/rate', rateAttempt, 'POST', 'unified')
  assert.equal(replay.idempotent_replay, true)
  assert.equal(replay.schedule_rev, body.schedule_rev)
  // a fresh attempt with a stale expected_rev must conflict
  const stale = await fetch(base + '/reviews/' + card.node_id + '/rate', { method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ rating: 3, attempt_id: 'att_stale_0001', expected_rev: card.schedule_rev }) })
  assert.equal(stale.status, 409)
  assert.equal((await stale.json()).detail, 'revision_conflict')
  assert.deepEqual(errors, [])
  console.log('PASS V14-11 backend preview_days shown, attempt_id idempotent replay, stale expected_rev 409')
  await page.close()
}, undefined, { localOnly: true })

// ---------- V14-14 insufficient_material: cloud text + a single fact (<2) fails closed ----------
await withServer(async ({ browser, base, api, token, read }) => {
  const post = (p, d) => api(p, d, 'POST', 'unified')
  const src = await post('/sources', { kind: 'text', title: '单事实', text: '边际成本是新增一件产品所增加的成本。' })
  const job = await post('/v3/studio/jobs', { studio_kind: 'flashcards', mode: 'generate', source_refs: ['src:' + src.source_id], title: '空料闪卡' })
  let work = job
  for (let i = 0; i < 80 && work.status === 'running'; i++) { await new Promise(r => setTimeout(r, 120)); work = await read('/v3/studio/works/' + job.id) }
  assert.equal(work.status, 'failed')
  assert.equal(work.error, 'insufficient_material')
  const errors = []
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  track(page, errors)
  await page.addInitScript(t => localStorage.setItem('lumina_bearer_token', t), token)
  await page.goto(base + '/#/studio')
  await page.locator('.studio-dock').waitFor()
  await page.locator('.studio-grid, .studio-dock-body').getByText('空料闪卡', { exact: false }).first().click()
  await page.locator('.studio-failed').waitFor()
  assert.match(await page.locator('.studio-failed').innerText(), /可用材料不足|两个独立事实/)
  await btn('保留配置重试', page.locator('.studio-failed')).waitFor()
  await btn('改用本地摘录重试', page.locator('.studio-failed')).waitFor()
  await page.screenshot({ path: join(shots, 'v140-insufficient.jpg'), quality: 92 })
  assert.deepEqual(errors, [])
  console.log('PASS V14-14 insufficient_material failed panel, friendly copy, config-preserving retry buttons')
  await page.close()
})

// ---------- V14-14 mixed mode: text local + speech cloud (real backend, controlled TTS peer) ----------
async function withMixedServer(test) {
  const dir = await mkdtemp(join(tmpdir(), 'lumina-w1a-mixed-'))
  const secret = randomBytes(36).toString('hex')
  const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url')
  const issue = sub => { const s = [encode({ alg: 'HS256', typ: 'JWT' }), encode({ sub, exp: Math.floor(Date.now() / 1000) + 900 })].join('.'); return s + '.' + createHmac('sha256', secret).update(s).digest('base64url') }
  const token = issue('unified')
  const tts = createServer((req, res) => {
    const wav = Buffer.alloc(44 + 8000 * 2)
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
    for (const [at, n] of [[16, 16], [20, 1], [22, 1], [24, 8000], [28, 16000], [32, 2], [34, 16]]) wav.writeUInt16LE(n, at)
    wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ output: { audio: { data: wav.toString('base64') } } }))
  })
  let child, browser, log = ''
  try {
    tts.listen(0, '127.0.0.1'); await once(tts, 'listening')
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LUMINA_|OPENAI_|LIVEKIT_|BAILIAN_|DASHSCOPE_|PG)|proxy/i.test(k)))
    Object.assign(env, { LUMINA_DATABASE_URL: join(dir, 'empty.sqlite'), LUMINA_LIBRARY_DIR: join(dir, 'library'),
      LUMINA_JWT_SECRET: secret, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
      BAILIAN_TTS_API_KEY: 'mixed-test-key', BAILIAN_TTS_MODEL: 'qwen-audio-3.0-tts-plus',
      BAILIAN_TTS_URL: 'http://127.0.0.1:' + tts.address().port + '/services/aigc/multimodal-generation/generation' })
    child = spawn(python, ['-m', 'uvicorn', 'lumina.app:app', '--host', '127.0.0.1', '--port', '0', '--no-use-colors', '--no-access-log'],
      { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] })
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error(log)), 30000)
      child.stderr.on('data', d => { log = (log + d).slice(-6000); const u = log.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]; if (u) { clearTimeout(timer); resolve(u) } })
      child.once('exit', () => { clearTimeout(timer); reject(Error(log)) }); child.once('error', reject)
    })
    const api = async (p, d, m = 'POST') => { const r = await fetch(base + p, { method: m, body: JSON.stringify(d), headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } }); assert.ok(r.ok, p + ' ' + r.status); return r.json() }
    const read = async p => { const r = await fetch(base + p, { headers: { Authorization: 'Bearer ' + token } }); assert.ok(r.ok, p + ' ' + r.status); return r.json() }
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-swiftshader'] })
    console.log('Mixed-server Chrome', browser.version(), base)
    await test({ browser, base, token, api, read })
    assert.doesNotMatch(log, /Traceback/)
  } finally {
    await browser?.close()
    if (child?.pid && child.exitCode == null && !child.signalCode) { const ex = once(child, 'exit'); child.kill(); const t = setTimeout(() => child.kill('SIGKILL'), 5000); try { await ex } finally { clearTimeout(t) } }
    tts.close(); await rm(dir, { recursive: true, force: true })
  }
}

await withMixedServer(async ({ browser, base, token, api, read }) => {
  const src = await api('/v3/sources', { kind: 'article', title: '朗读者', text: '# 朗读\n\n边际成本指再多生产一件产品所增加的总成本。\n\n固定成本在短期内不随产量变化。' })
  const job = await api('/v3/studio/jobs', { studio_kind: 'audio', mode: 'generate', source_refs: ['src:' + src.source_id], title: '混合音频' })
  let work = job
  for (let i = 0; i < 80 && work.status === 'running'; i++) { await new Promise(r => setTimeout(r, 150)); work = await read('/v3/studio/works/' + job.id) }
  assert.equal(work.status, 'ready', work.error)
  assert.equal(work.mode, 'mixed', 'text local + speech cloud must be mixed, never local')
  assert.equal(work.mode_by_channel.text, 'local')
  assert.equal(work.mode_by_channel.speech, 'model')
  assert.equal(work.actual_calls_by_channel.text, 0)
  assert.ok(work.actual_calls_by_channel.speech > 0)
  const errors = []
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  track(page, errors)
  await page.addInitScript(t => localStorage.setItem('lumina_bearer_token', t), token)
  await page.goto(base + '/#/studio')
  await page.locator('.studio-dock').waitFor()
  await page.locator('.studio-grid, .studio-dock-body').getByText('混合音频', { exact: false }).first().click()
  await page.locator('.studio-sheet').waitFor()
  const sheet = page.locator('.studio-sheet')
  await sheet.getByText(/混合（部分上云）/).waitFor()
  assert.match(await sheet.innerText(), /语音（云端 · 实际 \d+ 次）/)
  assert.match(await sheet.innerText(), /文字（本地 · 实际 0 次）/)
  await page.screenshot({ path: join(shots, 'v140-mixed.jpg'), quality: 92 })
  assert.deepEqual(errors, [])
  console.log('PASS V14-14 mixed mode label + per-channel mode/call reconciliation, text local speech cloud')
  await page.close()
})

console.log('V140_WAVE1A_E2E_OK')
