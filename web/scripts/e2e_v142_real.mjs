import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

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

export async function runRealServer() {
  const { withServer } = await import('./unified_host.mjs')
  const shots = await shotDir()
  try {
    await withServer(async ({ browser, base, token, api, dir, issue }) => {
      const auth = { Authorization: 'Bearer ' + token }
      const req = (path, method = 'GET', body, headers = auth) => fetch(base + path, { method, headers: { ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
      const json = async (path, tokenValue) => { const res = await fetch(base + path, { headers: { Authorization: 'Bearer ' + (tokenValue || token) } }); return { status: res.status, body: await res.json().catch(() => null) } }
      const py = (script, ...args) => execFileSync(join(rootDir, '.venv/bin/python'), ['-c', script, join(dir, 'empty.sqlite'), ...args], { cwd: rootDir, encoding: 'utf8' })
      const dbRows = (ids) => py("import json,sqlite3,sys\nc=sqlite3.connect(sys.argv[1],timeout=15)\nc.row_factory=sqlite3.Row\nids=json.loads(sys.argv[2])\nprint(json.dumps({i:[dict(r) for r in c.execute('SELECT id,markdown,rev,tags_json,links_json,updated_at FROM documents WHERE id=?',(i,))] for i in ids},ensure_ascii=False,sort_keys=True))", JSON.stringify(ids))
      const dbUser = () => py("import json,sqlite3,sys\nc=sqlite3.connect(sys.argv[1],timeout=15)\nprint(json.dumps(list(c.execute(\"SELECT settings_json,settings_rev FROM users WHERE id='unified'\").fetchone()),ensure_ascii=False))")
      const create = async (body) => { const res = await req('/v3/documents', 'POST', body); assert.ok(res.ok, 'create doc ' + res.status); return res.json() }
      const profile = async () => (await json('/v3/settings/learning-profile')).body
      const docOf = async (id) => (await json('/v3/documents/' + id)).body
      const DEFAULT = { learning_stage: 'general', paper_suite_enabled: false }
      assert.deepEqual(await profile(), DEFAULT); assert.deepEqual((await json('/me')).body.learning_profile, DEFAULT)
      const closed = await json('/v3/documents/paper-matrix'); assert.equal(closed.status, 403); assert.deepEqual(closed.body, { detail: 'paper_suite_disabled' })
      const form = new FormData()
      form.append('kind', 'pdf'); form.append('title', '论文A [预印本].pdf')
      form.append('pages', JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ page: i + 1, text: i === 0 ? '' : `Page ${i + 1} 论文 PDF 正文` }))))
      form.append('file', new Blob([readFileSync(join(dir, 'HTTP 网络讲义.pdf'))], { type: 'application/pdf' }), 'paper.pdf')
      const upRes = await fetch(base + '/v3/sources', { method: 'POST', headers: auth, body: form }); assert.ok(upRes.ok, 'upload pdf ' + upRes.status)
      const src = await upRes.json(), units = (await json(`/v3/sources/${src.source_id}/units?limit=100`)).body.items, detail = (await json(`/v3/sources/${src.source_id}`)).body
      const unit = units.find((item) => item.locator?.page === 4 && item.body)
      const annRes = await req('/v3/annotations', 'POST', { source_id: src.source_id, node_id: unit.node_id, quote: unit.body, comment: '第 4 页证据', intent: 'highlight', client_id: 'v142-real-ann-1', anchor: { type: 'pdf', page: 4, from: 0, to: unit.body.length, rects: [[0.1, 0.1, 0.2, 0.05]], v: 1, snapshot_hash: detail.snapshot_hash } })
      assert.ok(annRes.ok, 'annotation ' + annRes.status)
      const ann = await annRes.json()
      await json('/me', issue('v142_other'))
      py(`import sqlite3,sys\nc=sqlite3.connect(sys.argv[1],timeout=15)\nc.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES (?,?,?,'provided',?,?)",('s_v142_other','pdf','B绝密标题','[]','v142_other'))\nc.execute("INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at) VALUES (?,?,?,?,?,?,?)",('n_v142_other','v142_other','s_v142_other',0,'k','body','2026-01-01T00:00:00.000000Z'))\nc.execute("INSERT INTO annotations(id,user_id,node_id,anchor_json,quote,comment_text,client_id,created_at) VALUES (?,?,?,?,?,?,?,?)",('ann_other_secret','v142_other','n_v142_other','{"type":"pdf","page":1}','q','c','client-other','2026-01-01T00:00:00.000000Z'))\nc.commit()`)
      const fmMd = ['---', 'read_pass: 2', `question: 注意力机制能否替代循环结构 lumina://annotation/${ann.id} lumina://annotation/ann_other_secret lumina://annotation/ann_missing_v142`, 'method: A&B <tag> | `code` \\ path', 'finding: 关键结论没有可核验出处', 'limitation: 缺少低资源语言实验', 'source: 来源单元格不应导出', '---', '', '# 论文精读正文', ''].join('\n')
      const docFm = await create({ kind: 'note', title: '论文 A&B 精读笔记', markdown: fmMd })
      const docBracket = await create({ kind: 'note', title: '方括号转义笔记', markdown: ['---', 'read_pass: 1', 'question: 纯文本 [x](lumina://annotation/missing)', '---', '', '# 带方括号'].join('\n') })
      const docPlain = await create({ kind: 'note', title: '普通笔记', markdown: '# 普通笔记\n\n第一段正文。' })
      const docEmpty = await create({ kind: 'note', title: '空笔记', markdown: '' })
      const docBad = await create({ kind: 'note', title: '坏 YAML 笔记', markdown: '---\nquestion: first\nquestion: second\n---\nbody' })
      const folder = await create({ kind: 'folder', title: '超限目录' })
      for (let i = 1; i <= 31; i++) await create({ kind: 'note', title: `超限笔记 ${String(i).padStart(2, '0')}`, parent_id: folder.id, markdown: `# 超限笔记 ${i}` })
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', acceptDownloads: true })
      await context.addInitScript((value) => { localStorage.setItem('lumina_bearer_token', value); localStorage.setItem('lumina.theme', 'light') }, token)
      const page = await context.newPage(); page.setDefaultTimeout(20000)
      const pageErrors = [], consoleErrors = [], requests = [], meResponses = []
      page.on('pageerror', (error) => pageErrors.push(error.message))
      page.on('response', (res) => { if (res.request().method() === 'GET' && new URL(res.url()).pathname === '/me') res.json().then((body) => meResponses.push(body), () => {}) })
      page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
      page.on('request', (request) => requests.push({ method: request.method(), path: new URL(request.url()).pathname, url: request.url() }))
      const goHash = async (hash, ready) => { await page.evaluate((value) => { location.hash = value }, hash); if (ready) await page.locator(ready).first().waitFor({ timeout: 15000 }); await page.waitForTimeout(180) }
      const openDoc = async (id) => {
        const loaded = page.waitForResponse((res) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/v3/documents/' + id, { timeout: 15000 })
        await page.evaluate((docId) => { location.hash = '/learn?doc=' + docId }, id); await loaded
        await page.locator('.cm-content').waitFor(); await page.locator('[data-paper-template-insert]').waitFor({ timeout: 15000 }); await page.waitForTimeout(350)
      }
      const waitSave = (id, check, label) => waitFor(async () => check((await docOf(id)).markdown), label, 10000)
      await page.goto(base + '/#/learn?doc=' + docPlain.id, { waitUntil: 'networkidle' })
      await page.locator('.cm-content').waitFor({ timeout: 20000 }); await page.waitForTimeout(250)
      assert.equal(await page.locator('[data-paper-template-insert]').count(), 0, 'closed toolbar entry absent')
      assert.equal(await page.locator('[data-paper-matrix-open]').count(), 0, 'closed library entry absent')
      assert.ok(!requests.some((r) => r.path.includes('paper-matrix') || r.path.includes('learning-profile')), 'closed cold #/learn must not call paper APIs')
      const resources = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname).filter((p) => /\.(js|css)$/.test(p)))
      assert.ok(!resources.some((p) => /PaperMatrixModal|paper-matrix|paperMatrix|paper-export|paper-template|template-/.test(p)), 'closed cold must fetch 0 paper chunks')
      console.log('PASS real closed default: 0 paper DOM / 0 paper request / 0 paper chunk; API 403 paper_suite_disabled')
      const studyBefore = (await json('/v3/study/settings')).body
      assert.deepEqual(Object.keys(studyBefore.settings).sort(), ['daily_new_limit', 'minutes', 'mode', 'recall', 'reminder', 'review_seconds_estimate', 'source_ids', 'tz'])
      await goHash('/settings?section=general', '[data-learning-stage-card]')
      const sel = page.locator('[data-learning-stage-select]'), tog = page.locator('[data-paper-suite-toggle]'), saveBtn = page.locator('[data-learning-stage-save]')
      const saveProfile = async (expected) => { await saveBtn.click(); await waitFor(async () => JSON.stringify(await profile()) === JSON.stringify(expected), 'profile save'); await waitFor(() => meResponses.some((r) => JSON.stringify(r?.learning_profile) === JSON.stringify(expected)), 'me refresh') }
      assert.equal(await sel.inputValue(), 'general')
      await sel.selectOption('middle_high'); assert.equal(await tog.isDisabled(), true); assert.equal(await tog.getAttribute('aria-checked'), 'false')
      await sel.selectOption('undergrad'); assert.equal(await tog.isDisabled(), false); await tog.click()
      await saveProfile({ learning_stage: 'undergrad', paper_suite_enabled: true })
      assert.deepEqual((await json('/me')).body.learning_profile, { learning_stage: 'undergrad', paper_suite_enabled: true })
      await sel.selectOption('middle_high'); assert.equal(await tog.isDisabled(), true); assert.equal(await tog.getAttribute('aria-checked'), 'false')
      await saveProfile({ learning_stage: 'middle_high', paper_suite_enabled: false })
      const badCombo = await req('/v3/settings/learning-profile', 'PATCH', { learning_stage: 'middle_high', paper_suite_enabled: true })
      assert.equal(badCombo.status, 422); assert.deepEqual(await badCombo.json(), { detail: 'invalid_learning_profile' })
      assert.equal((await req('/v3/settings/learning-profile', 'PATCH', { learning_stage: 'undergrad', paper_suite_enabled: true, extra: 1 })).status, 422)
      assert.equal((await req('/v3/settings/learning-profile', 'PATCH', { learning_stage: 'undergrad' })).status, 422)
      await sel.selectOption('grad_research'); await tog.click()
      await saveProfile({ learning_stage: 'grad_research', paper_suite_enabled: true })
      assert.deepEqual((await json('/v3/study/settings')).body, studyBefore, 'study settings 8 keys/rev untouched')
      await page.locator('[data-learning-stage-card]').scrollIntoViewIfNeeded(); await captureShot(page, shots.dir, 'settings-learning-stage-1440.png')
      console.log('PASS real settings gate: undergrad/grad_research save + /me refresh + middle_high auto off + 8-key study settings intact')
      await openDoc(docEmpty.id); await page.locator('.cm-content').click(); await page.locator('[data-paper-template-insert]').click()
      await waitSave(docEmpty.id, (m) => m.startsWith('---\nread_pass: 1\n') && m.includes('# 论文三遍研读模板'), 'empty template save')
      const emptySaved = (await docOf(docEmpty.id)).markdown; assert.ok(!emptySaved.includes('[[') && emptySaved.endsWith('待读参考文献。'))
      await page.keyboard.press('Meta+z'); await waitSave(docEmpty.id, (m) => m === '', 'empty undo')
      await openDoc(docPlain.id); await page.locator('.cm-content').click(); await page.locator('[data-paper-template-insert]').click()
      await waitSave(docPlain.id, (m) => m.startsWith('---\nread_pass: 1\n') && m.includes('# 普通笔记'), 'plain template save')
      const plainSaved = (await docOf(docPlain.id)).markdown; assert.ok(plainSaved.includes('待读参考文献。\n\n# 普通笔记\n\n第一段正文。') && !plainSaved.includes('[['))
      await page.keyboard.press('Meta+z'); await waitSave(docPlain.id, (m) => m === '# 普通笔记\n\n第一段正文。', 'plain undo')
      const fmBefore = await docOf(docFm.id)
      await openDoc(docFm.id); await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent?.includes('论文精读正文'))
      await page.locator('[data-paper-template-insert]').click(); await page.locator('.toast').filter({ hasText: '已有 frontmatter，未覆盖；请手动合并论文三遍模板' }).waitFor()
      await page.waitForTimeout(900); assert.equal((await docOf(docFm.id)).markdown, fmBefore.markdown, 'existing frontmatter note must stay byte-identical')
      console.log('PASS real template: empty/non-empty top insert, autosave, one-step undo, frontmatter untouched')
      const snap = await json('/v3/documents/paper-matrix'); assert.equal(snap.status, 200)
      assert.equal(snap.body.parent_id, null); assert.equal(snap.body.limit, 30); assert.equal(snap.body.over_limit, false)
      assert.ok(!JSON.stringify(snap.body).includes('B绝密标题'), 'foreign source title must not leak')
      const rowFm = snap.body.docs.find((d) => d.id === docFm.id), cellQ = rowFm.cells.question
      assert.equal(rowFm.parse_status, 'ok'); assert.equal(rowFm.read_pass, '2'); assert.equal(cellQ.has_verified_evidence, true)
      assert.deepEqual(cellQ.citations.find((c) => c.id === ann.id), { id: ann.id, verified: true, source_id: src.source_id, source_title: '论文A [预印本].pdf', source_kind: 'pdf', page: 4, label: '第 4 页' })
      assert.deepEqual(cellQ.citations.find((c) => c.id === 'ann_other_secret'), { id: 'ann_other_secret', verified: false })
      assert.deepEqual(cellQ.citations.find((c) => c.id === 'ann_missing_v142'), { id: 'ann_missing_v142', verified: false })
      const rowBad = snap.body.docs.find((d) => d.id === docBad.id)
      assert.equal(rowBad.parse_status, 'invalid_frontmatter'); assert.equal(rowBad.parse_reason, 'duplicate_key'); assert.equal(rowBad.cells.question.text, null)
      const folderSnap = (await json('/v3/documents/paper-matrix?parent_id=' + folder.id)).body
      assert.equal(folderSnap.over_limit, true); assert.equal(folderSnap.limit, 30); assert.equal(folderSnap.scanned_count, 30); assert.equal(folderSnap.docs.length, 30)
      assert.equal((await json('/v3/documents/paper-matrix?parent_id=missing_v142')).status, 404)
      assert.deepEqual((await json('/v3/documents/paper-matrix?bogus=1')).body, { detail: 'unknown_field' })
      const watched = [docFm.id, docBad.id, docPlain.id, docBracket.id], dbBefore = dbRows(watched), userBefore = dbUser()
      py(`import sqlite3,sys\nc=sqlite3.connect(sys.argv[1],timeout=15)\nc.execute("UPDATE users SET quota_month='2019-12',voice_used_sec=777 WHERE id='unified'")\nc.commit()`)
      assert.equal(requests.filter((r) => r.path === '/v3/documents/paper-matrix').length, 0, 'matrix API waits for click')
      const meBeforeMatrix = requests.filter((r) => r.path === '/me').length
      await page.locator('[data-paper-matrix-open][data-paper-parent=""]').click()
      const modal = page.getByTestId('paper-matrix-modal'); await modal.waitFor({ timeout: 15000 }); await page.locator('[data-paper-matrix-table]').waitFor()
      assert.equal(requests.filter((r) => r.path === '/me').length, meBeforeMatrix, 'first matrix open must send 0 extra /me')
      const voiceNow = py(`import sqlite3,sys\nc=sqlite3.connect(sys.argv[1],timeout=15)\nprint(':'.join(map(str,c.execute("SELECT voice_used_sec,quota_month FROM users WHERE id='unified'").fetchone())))`).trim()
      assert.equal(voiceNow, '777:2019-12', 'cross-month voice usage must not be reset by matrix open')
      const row = page.locator(`[data-paper-doc-id="${docFm.id}"]`)
      assert.equal(await row.locator('[data-paper-pass-badge]').innerText(), '2（自记）')
      assert.equal(await row.locator('[data-paper-citation-jump]').count(), 1)
      assert.match(await row.locator('[data-paper-citation-jump]').innerText(), /论文A \[预印本\]\.pdf · 第 4 页/)
      assert.ok((await row.locator('[data-paper-no-evidence]').count()) >= 3)
      assert.match(await page.locator(`[data-paper-doc-id="${docBad.id}"] [data-paper-parse-diagnostic]`).innerText(), /非法 frontmatter：duplicate_key/)
      assert.ok(!(await modal.innerText()).includes('B绝密标题'), 'modal never renders foreign title')
      await captureShot(page, shots.dir, 'paper-matrix-modal-1440.png')
      const downloadMd = async () => { const [download] = await Promise.all([page.waitForEvent('download'), page.locator('[data-paper-matrix-export]').click()]); return readFileSync(await download.path()) }
      const buf1 = await downloadMd(), buf2 = await downloadMd()
      assert.ok(buf1.equals(buf2), 'two real exports must be byte-identical'); assert.notDeepEqual([...buf1.subarray(0, 3)], [0xEF, 0xBB, 0xBF])
      const md = buf1.toString('utf8'); assert.ok(!md.includes('\r') && md.endsWith('\n'))
      const lines = md.replace(/\n$/, '').split('\n')
      assert.equal(lines[0], '| 笔记 | 自记轮次 | 研究问题 | 核心方法 | 关键结论 | 局限与反例 |')
      lines.slice(2).map(splitRow).forEach((cells) => assert.equal(cells.length, 6))
      const good = lines.slice(2).map(splitRow).find((cells) => cells[0] === '论文 A&amp;B 精读笔记')
      assert.equal(good[1], '2（自记）'); assert.ok(good[2].includes(`[论文A \\[预印本\\].pdf p.4](lumina://annotation/${ann.id})`))
      assert.equal(good[3], 'A&amp;B &lt;tag&gt; \\| \\`code\\` \\\\ path（无出处）'); assert.equal(good[4], '关键结论没有可核验出处（无出处）'); assert.equal(good[5], '缺少低资源语言实验（无出处）')
      const bracketRow = lines.slice(2).map(splitRow).find((cells) => cells[0] === '方括号转义笔记')
      assert.ok(bracketRow && bracketRow[2] === '纯文本 \\[x\\](lumina://annotation/missing)（无出处）', 'raw cell brackets must be escaped')
      assert.ok(good[2].includes(`[论文A \\[预印本\\].pdf p.4](lumina://annotation/${ann.id})`), 'verified citation keeps standard link')
      assert.ok(!md.includes('来源单元格不应导出') && !md.includes('B绝密标题')); assert.ok(!md.includes('](lumina://annotation/ann_other_secret)'))
      assert.equal(requests.filter((r) => r.path === '/v3/documents/paper-matrix').length, 1, 'export reuses frozen snapshot')
      const refreshed = page.waitForResponse((res) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/v3/documents/paper-matrix')
      await page.locator('[data-paper-matrix-refresh]').click(); await refreshed; await page.locator('[data-paper-matrix-table]').waitFor()
      assert.equal(dbRows(watched), dbBefore, 'matrix view/export/refresh never mutates note markdown/rev/tags_json/links_json')
      assert.equal(dbUser(), userBefore, 'matrix view/export/refresh never mutates user settings')
      await page.locator(`[data-paper-doc-id="${docFm.id}"] [data-paper-citation-jump]`).first().click(); await modal.waitFor({ state: 'detached' })
      await page.waitForFunction(({ source, annotation }) => { const params = new URLSearchParams(location.hash.split('?')[1] || ''); return params.get('source') === source && params.get('annotation') === annotation }, { source: src.source_id, annotation: ann.id })
      await page.locator('.source-pane').waitFor({ timeout: 15000 })
      console.log('PASS real matrix: protocol, verified/foreign/missing citations, bad YAML, no-evidence, 6-col export, refresh, read-only, jump')
      await page.locator(`[data-paper-matrix-open][data-paper-parent="${folder.id}"]`).click(); await modal.waitFor({ timeout: 15000 })
      const over = page.locator('[data-paper-matrix-over-limit]'); await over.waitFor()
      assert.equal(await over.innerText(), '超过 30 篇，仅显示前 30 篇，请缩小目录'); assert.equal(await page.locator('[data-paper-doc-id]').count(), 30)
      assert.equal(new URL(requests.filter((r) => r.path === '/v3/documents/paper-matrix').at(-1).url).searchParams.get('parent_id'), folder.id)
      await page.locator('[aria-label="关闭矩阵"]').click(); await modal.waitFor({ state: 'detached' })
      assert.deepEqual(pageErrors, [], 'pageerror: ' + pageErrors.join(' | '))
      const unexpected = consoleErrors.filter((line) => !/422|400/.test(line)); assert.deepEqual(unexpected, [], 'console error: ' + unexpected.join(' | '))
      await context.close()
      console.log('PASS e2e_v142_paper_matrix --real-server: full real Uvicorn/SQLite integration green')
    }, undefined, { localOnly: true })
  } finally { await shots.cleanup() }
}
