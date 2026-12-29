// Wave 1B contract-stub real-Chrome scenario (V14-18..29). Real web/dist build and Chrome;
// the backend is the frozen-contract stub (e2e_v140_wave1_stub.mjs), zero external models.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { startStubServer } from './e2e_v140_wave1_stub.mjs'

let fixture
let browser
let activePage
const btn = (name, parent) => (parent ?? activePage).getByRole('button', { name, exact: true })

function track(page, errors) {
  page.setDefaultTimeout(12000)
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error' && !/409 \(Conflict\)/.test(m.text())) errors.push('console: ' + m.text())
  })
  page.on('response', (r) => {
    if (r.status() >= 400 && r.status() !== 409) errors.push('response: ' + new URL(r.url()).pathname + ' ' + r.status())
  })
}

export async function guestTest(browser, base, init) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  if (init) await context.addInitScript((setup) => {
    localStorage.setItem('lumina.theme', 'light')
    if (setup.authBase) localStorage.setItem('lumina.auth.baseUrl', setup.authBase)
  }, init)
  await context.addInitScript(() => {
    window.__writes = []
    window.__idb = 0
    const orig = Storage.prototype.setItem
    Storage.prototype.setItem = function (k, v) { window.__writes.push(String(k)); return orig.call(this, k, v) }
    const open = indexedDB.open.bind(indexedDB)
    indexedDB.open = function (...args) { window.__idb += 1; return open(...args) }
  })
  const page = await context.newPage()
  const errors = []
  const requests = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()) })
  page.on('request', (r) => requests.push(r.url()))
  page.on('websocket', (ws) => requests.push('ws:' + ws.url()))
  const loc = (s) => page.locator(s)
  await page.goto(base + '/', { waitUntil: 'networkidle' })
  await loc('[data-guest-entry]').waitFor()
  await page.waitForTimeout(450)
  await page.evaluate(() => { window.__writes = [] })
  requests.length = 0

  await loc('[data-guest-entry]').click()
  await loc('[data-guest-practice]').waitFor()
  await loc('[data-guest-sample="math"]').click()
  await loc('.guest-blanked').first().waitFor()
  assert.ok((await loc('.guest-blanked').allInnerTexts()).some((t) => t.includes('____')), 'built-in sample blanks deterministically')
  await btn('重新选择', loc('[data-guest-practice]')).click()

  const lecture = '导数刻画瞬时变化率。连续不一定可导。可导一定连续。'
  await loc('[data-guest-text]').fill(lecture)
  assert.match(await loc('[data-guest-count]').innerText(), new RegExp(String(Array.from(lecture).length)))
  await loc('[data-guest-start]').click()
  const cards = loc('[data-guest-card]')
  await cards.first().waitFor()
  assert.equal(await cards.count(), 3)
  const sentences = lecture.split('。').filter(Boolean).map((s) => s + '。')
  let firstAnswer = ''
  for (let i = 0; i < 3; i++) {
    const blanked = (await loc(`[data-guest-card="${i}"] .guest-blanked`).innerText()).trim()
    const cut = blanked.indexOf('____')
    const pre = blanked.slice(0, cut)
    const suf = blanked.slice(cut + 4)
    const sentence = sentences.find((s) => s.startsWith(pre) && s.endsWith(suf))
    assert.ok(sentence, 'blanked sentence matches pasted lecture')
    const answer = sentence.slice(pre.length, sentence.length - suf.length)
    assert.ok(Array.from(answer).length >= 2)
    if (i === 0) firstAnswer = answer
    await loc(`[data-guest-answer="${i}"]`).fill('错')
    await loc(`[data-guest-compare="${i}"]`).click()
    await loc(`[data-guest-result="${i}"][data-ok="false"]`).waitFor()
    await loc(`[data-guest-answer="${i}"]`).fill(answer)
    await loc(`[data-guest-compare="${i}"]`).click()
    await loc(`[data-guest-result="${i}"][data-ok="true"]`).waitFor()
    if (i === 0) {
      await loc(`[data-guest-reveal="${i}"]`).click()
      await loc('[data-guest-original]').waitFor()
      const highlighted = (await loc('[data-guest-highlight]').innerText()).trim()
      assert.ok(highlighted.includes(firstAnswer) && sentences.includes(highlighted), 'reveal highlights the original sentence')
    }
  }
  const [download] = await Promise.all([page.waitForEvent('download'), loc('[data-guest-export]').click()])
  const exported = readFileSync(await download.path(), 'utf8')
  assert.match(exported, /正面：/)
  assert.match(exported, new RegExp(firstAnswer))
  const learning = requests.filter((u) => !u.startsWith('blob:') && !/\/assets\//.test(u))
  assert.deepEqual(learning, [], 'guest actions must not emit learning API/WS requests: ' + JSON.stringify(learning))
  assert.deepEqual(await page.evaluate(() => ({ writes: window.__writes, idb: window.__idb })),
    { writes: [], idb: 0 }, 'guest actions must not write persistent storage')
  await loc('[data-guest-exit]').click()
  await loc('[data-guest-practice]').waitFor({ state: 'hidden' })
  await loc('[data-guest-entry]').click()
  await loc('[data-guest-text]').waitFor()
  assert.equal(await loc('[data-guest-text]').inputValue(), '', 'exit clears in-memory state')
  assert.deepEqual(errors, [], 'guest errors: ' + errors.join(' | '))
  console.log('PASS V14-29 guest sample/paste/cloze/compare/reveal/export/exit; 0 learning API/WS; 0 storage writes')
  await context.close()
}

async function mainTest() {
  const state = fixture.state
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  await context.addInitScript(({ token, user }) => {
    if (!localStorage.getItem('lumina_bearer_token')) {
      localStorage.setItem('lumina_bearer_token', token)
      localStorage.setItem('lumina.auth.token', token)
      localStorage.setItem('lumina.auth.session', JSON.stringify({ user, server: '', devOtp: false }))
    }
  }, { token: 'wave1b-token', user: state.authUser })
  const page = await context.newPage()
  activePage = page
  const errors = []
  track(page, errors)
  const loc = (s) => page.locator(s)
  const wsSent = []
  let replies = 0
  await page.routeWebSocket(/\/ws\/tutor\//, (ws) => {
    ws.onMessage((raw) => {
      const env = JSON.parse(typeof raw === 'string' ? raw : String(raw))
      wsSent.push(env)
      if (env.type !== 'study_ask') return
      replies += 1
      ws.send(JSON.stringify({
        v: 1, session_id: env.session_id, turn_id: env.turn_id, seq: replies, ts_ms: Date.now(),
        type: 'tutor_reply', payload: { delta: `回复#${replies}：已检查条件、反例与误解。`, final: true },
      }))
    })
  })
  const waitReply = async (n) => {
    await page.waitForFunction((n) => Array.from(document.querySelectorAll('.ask-reply')).some((el) => el.textContent?.includes('回复#' + n)), n)
  }
  const confirmPreview = async () => {
    await loc('[data-outbound-preview]').waitFor()
    await loc('[data-outbound-summary]').waitFor()
    await loc('[data-outbound-confirm]').click()
  }

  // ---------- V14-22 AI lock on tree + note header (no PIN; reading/editing/export stay open) ----------
  await page.goto(fixture.base + '/#/learn')
  await loc('.tree-main').filter({ hasText: '导数笔记' }).waitFor()
  await btn('导数笔记 的更多操作').click()
  await loc('[data-ai-lock-toggle]').waitFor()
  assert.match(await loc('[data-ai-lock-toggle]').innerText(), /设为 AI 不可见/)
  await loc('[data-ai-lock-toggle]').click()
  await loc('[data-ai-lock="own"]').waitFor()
  assert.deepEqual(state.docPatches.at(-1), { id: 'doc_1', body: { base_rev: 1, ai_excluded: 1 } })
  assert.equal(await loc('[data-pin]').count(), 0, 'lock uses zero PIN')
  await loc('.tree-main').filter({ hasText: '导数笔记' }).click()
  await loc('.note-title-input').waitFor()
  await loc('.cm-content').waitFor()
  await loc('[data-note-ai-lock]').filter({ hasText: 'AI 不可见' }).waitFor()
  await loc('[data-note-ai-lock]').click()
  await page.waitForFunction(() => document.querySelector('[data-note-ai-lock]')?.textContent?.includes('AI 可见'))
  assert.deepEqual(state.docPatches.at(-1), { id: 'doc_1', body: { base_rev: 2, ai_excluded: 0 } })
  console.log('PASS V14-22 tree + note AI-invisible lock toggle, inherited state, zero PIN, editor stays usable')

  // ---------- V14-19 four selection keys + card draft box + CardLint ----------
  await page.goto(fixture.base + '/#/learn?source=src_1')
  await loc('.reader-article [data-block="0"]').waitFor()
  const selectBlock = async () => {
    await page.evaluate(() => {
      const el = document.querySelector('.reader-article [data-block="0"]')
      const range = document.createRange()
      range.selectNodeContents(el)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
    })
    await loc('.reader-selection').waitFor()
  }
  await selectBlock()
  for (const text of ['高亮', '做成卡', '问 AI', '插入当前笔记']) {
    assert.ok(await loc('.reader-selection').getByRole('button').filter({ hasText: text }).count() >= 1, 'selection key ' + text)
  }
  await loc('[data-selection-highlight]').click()
  await page.waitForFunction(() => !document.querySelector('.reader-selection'))
  assert.equal(state.annotations.at(-1).intent, 'highlight')
  await selectBlock()
  await loc('[data-selection-card]').click()
  await loc('[data-card-draft-box]').waitFor()
  const draftReq = state.requests.filter((r) => r.method === 'POST' && r.pathname === '/v3/studio/card-drafts').at(-1)
  assert.equal(draftReq.body.origin.source_id, 'src_1')
  assert.ok(draftReq.body.origin.excerpt.includes('导数'))
  assert.ok(draftReq.body.cards[0].front.includes('____'))
  assert.equal(state.annotations.at(-1).intent, 'card')
  const bad = loc('[data-draft="draft_bad"]')
  await bad.waitFor()
  for (const code of ['answer_leak', 'too_long', 'multiple_blanks', 'duplicate', 'missing_origin']) {
    assert.ok(await bad.locator(`[data-lint="${code}"]`).count() > 0, 'CardLint shows ' + code)
  }
  assert.equal(await bad.locator('[data-draft-confirm]').isDisabled(), true, 'missing origin blocks confirmation')
  const good = loc('[data-draft="draft_1"]')
  await good.waitFor()
  assert.equal(await good.locator('[data-draft-confirm]').isEnabled(), true)
  await good.locator('[data-draft-front="0"]').fill('导数刻画____变化率。')
  await good.locator('[data-draft-back="0"]').fill('瞬时')
  const saved = page.waitForResponse((r) => r.url().includes('/v3/studio/card-drafts/draft_1') && r.request().method() === 'PATCH')
  await good.locator('[data-draft-save]').click()
  await saved
  await good.locator('[data-draft-confirm]').click()
  await loc('[data-draft="draft_1"]').waitFor({ state: 'hidden' })
  assert.equal(state.enrollCalls.at(-1).id, 'draft_1')
  assert.deepEqual(state.enrollCalls.at(-1).body, { indices: [0] })
  await btn('关闭草稿箱').click()
  await loc('[data-card-draft-box]').waitFor({ state: 'hidden' })
  console.log('PASS V14-19 four selection keys, intent metadata, draft edit/save/confirm via enroll-fsrs, all 5 CardLint checks')

  // ---------- V14-18 stale origin + V14-23 load bar, extra practice, settings ----------
  await page.goto(fixture.base + '/#/review')
  await loc('[data-review-load]').waitFor()
  assert.match(await loc('[data-overdue-total]').innerText(), /2/)
  assert.match(await loc('[data-daily-new-remaining]').innerText(), /0/)
  assert.match(await loc('[data-estimated-minutes]').innerText(), /3/)
  await loc('[data-return-origin]').click()
  await loc('[data-origin-stale]').waitFor()
  assert.match(await loc('[data-origin-stale]').innerText(), /stale_origin/)
  assert.match(page.url(), /#\/review$/, 'stale origin must not navigate')
  assert.ok(state.requests.some((r) => r.pathname === '/v3/origin/check'))
  if (await loc('.rv-reveal').count()) await loc('.rv-reveal').click()
  await loc('button.rate-3').click()
  await loc('[data-extra-practice]').waitFor()
  const firstRate = state.rateCalls.at(-1)
  assert.equal(firstRate.node_id, 'n1')
  assert.equal(firstRate.body.rating, 3)
  assert.match(firstRate.body.attempt_id, /^[A-Za-z0-9_-]{8,64}$/)
  assert.equal(firstRate.body.expected_rev, 0)
  await loc('[data-no-origin]').waitFor()
  assert.match(await loc('[data-no-origin]').innerText(), /原出处不可用/)
  await loc('[data-extra-practice]').click()
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('加练'))
  const extraRate = state.rateCalls.at(-1)
  assert.equal(extraRate.body.intent, 'extra_practice')
  assert.equal(extraRate.body.practice_kind, 'confusion')
  assert.notEqual(extraRate.body.attempt_id, firstRate.body.attempt_id)
  assert.equal(extraRate.body.expected_rev, 1)
  await page.goto(fixture.base + '/#/settings?section=general')
  await loc('[data-settings-card="review-load-settings"]').waitFor()
  await loc('[data-daily-new-limit]').fill('0')
  await loc('[data-review-seconds]').fill('60')
  await loc('[data-save-review-load]').click()
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('复习负担'))
  const pref = state.requests.filter((r) => r.method === 'PATCH' && r.pathname === '/v3/study/settings').at(-1)
  assert.equal(pref.body.daily_new_limit, 0)
  assert.equal(pref.body.review_seconds_estimate, 60)
  assert.equal(pref.body.base_rev, 3)
  console.log('PASS V14-18 stale_origin no-jump + legacy no-origin label; V14-23 load bar, extra practice, 0 limit settings')

  // ---------- V14-25 AskPanel 3-sentence attempt + direct explain + step-down ----------
  await page.goto(fixture.base + '/#/learn?doc=doc_1')
  await loc('.note-title-input').waitFor()
  await loc('.note-ai-trigger').click()
  await loc('.ask-panel').waitFor()
  await loc('[data-ask-attempt]').waitFor()
  await page.waitForFunction(() => !document.querySelector('[data-ask-explain]')?.disabled)
  await loc('[data-ask-explain]').click()
  await waitReply(1)
  let sent = wsSent.filter((e) => e.type === 'study_ask').at(-1)
  assert.equal(sent.payload.attempt, undefined)
  assert.equal(sent.payload.understanding, undefined)
  assert.equal(sent.payload.follow_ups, 0)
  assert.equal(sent.payload.next_step_only, false)
  await btn('收起导师').click()
  await loc('.ask-panel').waitFor({ state: 'hidden' })
  await loc('.note-ai-trigger').click()
  await loc('[data-ask-attempt]').waitFor()
  await loc('[data-ask-attempt]').fill('只有一句')
  assert.match(await loc('[data-ask-attempt-count]').innerText(), /1 \/ 3 句/)
  assert.equal(await loc('[data-ask-attempt-submit]').isDisabled(), true)
  await loc('[data-ask-attempt]').fill('第一句理解。第二句理解。第三句理解。')
  await page.waitForFunction(() => !document.querySelector('[data-ask-attempt-submit]')?.disabled)
  await loc('[data-ask-attempt-submit]').click()
  await waitReply(2)
  sent = wsSent.filter((e) => e.type === 'study_ask').at(-1)
  assert.equal(sent.payload.attempt, '第一句理解。第二句理解。第三句理解。')
  assert.equal(sent.payload.understanding, undefined)
  assert.equal(sent.payload.follow_ups, 0)
  await loc('.ask-panel textarea').last().fill('追问一')
  await btn('发送提问', loc('.ask-panel')).click()
  await waitReply(3)
  sent = wsSent.filter((e) => e.type === 'study_ask').at(-1)
  assert.equal(sent.payload.follow_ups, 1)
  assert.equal(sent.payload.next_step_only, false)
  await loc('.ask-panel textarea').last().fill('追问二')
  await btn('发送提问', loc('.ask-panel')).click()
  await waitReply(4)
  sent = wsSent.filter((e) => e.type === 'study_ask').at(-1)
  assert.equal(sent.payload.follow_ups, 2)
  assert.equal(sent.payload.next_step_only, false)
  await loc('[data-ask-next-step]').click()
  await waitReply(5)
  sent = wsSent.filter((e) => e.type === 'study_ask').at(-1)
  assert.equal(sent.payload.text, '只讲下一步')
  assert.equal(sent.payload.next_step_only, true)
  assert.equal(sent.payload.follow_ups, 3)
  await btn('收起导师').click()
  console.log('PASS V14-25 default 3-sentence attempt validation, direct explain, explicit follow-up/step-down params')

  // ---------- V14-26 permanently free offline HTML / Anki TSV exports ----------
  await page.goto(fixture.base + '/#/studio?artifact=art_flash')
  await loc('.studio-sheet[data-kind="flashcards"]').waitFor()
  await loc('[data-export-selftest]').waitFor()
  assert.equal(await loc('[data-testid="membership-modal"]').count(), 0, 'free export has no membership gate')
  const [htmlDl] = await Promise.all([page.waitForEvent('download'), loc('[data-export-selftest]').click()])
  assert.match(htmlDl.suggestedFilename(), /selftest\.html$/)
  assert.match(readFileSync(await htmlDl.path(), 'utf8'), /Content-Security-Policy/)
  const [tsvDl] = await Promise.all([page.waitForEvent('download'), loc('[data-export-anki]').click()])
  assert.match(tsvDl.suggestedFilename(), /\.tsv$/)
  assert.match(readFileSync(await tsvDl.path(), 'utf8'), /^#separator:tab\n#html:true/)
  assert.deepEqual(state.exports.map((e) => e.kind), ['selftest.html', 'anki.tsv'])
  console.log('PASS V14-26 free offline self-test HTML + Anki TSV exports, zero membership gate')

  // ---------- V14-21 outbound preview, context_hash, 409 re-confirm, support/coverage, audit ----------
  await page.goto(fixture.base + '/#/index?q=' + encodeURIComponent('导数'))
  await loc('.hit-main').first().waitFor()
  await btn('让 AI 综合回答').click()
  await loc('[data-outbound-preview]').waitFor()
  await loc('[data-outbound-summary]').waitFor()
  assert.match(await loc('[data-outbound-service]').innerText(), /bailian\/qwen4-max/)
  assert.ok((await loc('[data-outbound-chars]').innerText()).trim().length > 0)
  const preview1 = state.previewHashes.at(-1)
  await loc('[data-outbound-confirm]').click()
  await loc('[data-outbound-preview]').filter({ hasText: '重新确认' }).waitFor()
  await loc('[data-outbound-summary]').waitFor()
  const preview2 = state.previewHashes.at(-1)
  assert.notEqual(preview1, preview2)
  await loc('[data-outbound-confirm]').click()
  await loc('.index-ai-text').filter({ hasText: '导数刻画函数在某一点的瞬时变化率' }).waitFor()
  const asks = state.requests.filter((r) => r.method === 'POST' && r.pathname === '/v3/search/ask')
  assert.equal(asks.length, 2)
  assert.match(asks[0].body.context_hash, /^[0-9a-f]{64}$/)
  assert.equal(asks[0].body.context_hash, preview1)
  assert.equal(asks[1].body.context_hash, preview2)
  await loc('[data-coverage]').waitFor()
  assert.match(await loc('[data-coverage]').innerText(), /未覆盖 2 页/)
  assert.match(await loc('[data-coverage]').innerText(), /证据已截断/)
  await loc('[data-sentence-support]').waitFor()
  assert.ok(await loc('[data-sentence-support] [data-supported="true"]').count() >= 1)
  assert.ok(await loc('[data-sentence-support] [data-supported="false"]').count() >= 1)
  assert.match(await loc('[data-sentence-support]').innerText(), /待核对/)
  await page.evaluate(() => { window.location.hash = '#/settings?section=privacy' })
  await loc('[data-settings-section="privacy"]').waitFor()
  await loc('[data-outbound-list]').waitFor()
  const auditText = await loc('[data-outbound-list]').innerText()
  assert.match(auditText, /search_answer/)
  assert.match(auditText, /bailian\/qwen4-max/)
  assert.ok(!auditText.includes('导数'), 'audit must never contain prompt/body text')
  assert.ok(await loc('[data-audit-hash]').first().innerText().then((t) => /^[0-9a-f]{8}…$/.test(t.trim())))
  assert.ok((await loc('[data-audit-status]').evaluateAll((els) => els.map((el) => el.dataset.auditStatus))).includes('stale'))
  await loc('[data-clear-outbound-audit]').click()
  await loc('[data-outbound-empty]').waitFor()
  console.log('PASS V14-21 preview hash echo, 409 stale re-confirm, coverage/sentence support, redacted audit + clear')

  // ---------- V14-20 stream citations [n]: valid jump, out-of-range/unknown/half/cancel inert ----------
  state.agentMode = true
  state.staleOnce = false
  await page.evaluate(() => { window.location.hash = '#/index?q=' + encodeURIComponent('导数') })
  await loc('.hit-main').first().waitFor()
  await page.waitForTimeout(150)
  await btn('让 AI 综合回答').click()
  await confirmPreview()
  await loc('[data-stream-cite="1"]').waitFor()
  assert.equal(await loc('[data-stream-cite]').count(), 1)
  const draft = await loc('.index-ai-text').innerText()
  assert.match(draft, /\[9\]/)
  assert.match(draft, /\[2\]/)
  assert.match(draft, /半截\[3/)
  const indexHash = page.url()
  await loc('.index-ai-text').getByText('[9]', { exact: true }).click()
  await page.waitForTimeout(100)
  assert.equal(page.url(), indexHash, 'out-of-range [9] must not navigate')
  await loc('button[aria-label="停止"]').click()
  await page.waitForFunction(() => document.querySelectorAll('[data-stream-cite]').length === 0)
  assert.equal(page.url(), indexHash, 'cancelled/old run must not navigate')
  await btn('让 AI 综合回答').click()
  await confirmPreview()
  await loc('.index-ai-ref').first().waitFor()
  assert.match(await loc('.index-ai-text').innerText(), /\[9\]/)
  await loc('.index-ai-text').getByText('[9]', { exact: true }).click()
  await page.waitForTimeout(100)
  assert.equal(page.url(), indexHash, 'result out-of-range [9] must not navigate')
  await loc('.index-ai-ref').first().click()
  await page.waitForFunction(() => location.hash.includes('source=src_1') && location.hash.includes('node=n1'))
  console.log('PASS V14-20 in-stream complete [n] jump; out-of-range/unknown/half/cancelled-run inert')

  // ---------- V14-27/28 dynamic 10-class copy, season/BYOK/cancel, activation + reporting ----------
  await page.evaluate(() => { window.location.hash = '#/settings?section=usage-account' })
  await loc('[data-settings-card="membership-manage"]').waitFor()
  await loc('[data-activation-status]').waitFor()
  assert.match(await loc('[data-activation-status]').innerText(), /已激活/)
  assert.match(await loc('[data-own-material-answer-count]').innerText(), /3 次/)
  assert.equal(await loc('[data-activation-reporting]').getAttribute('data-activation-reporting'), 'false')
  await loc('[data-setting-switch="activation-reporting"]').click()
  await page.waitForFunction(() => document.querySelector('[data-activation-reporting]')?.getAttribute('data-activation-reporting') === 'true')
  assert.deepEqual(state.reportingCalls.at(-1), { enabled: true })
  assert.match(await loc('[data-free-export-path]').innerText(), /Anki TSV/)
  await page.evaluate(() => localStorage.setItem('lumina.byok', 'secret'))
  await loc('[data-delete-local-key]').click()
  await loc('[data-local-key-cleared]').waitFor()
  assert.equal(await page.evaluate(() => localStorage.getItem('lumina.byok')), null)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('attention:membership-required', { detail: { feature: 'AI 会员' } })))
  const modal = loc('[data-testid="membership-modal"]')
  await modal.waitFor()
  await loc('[data-studio-tools]').filter({ hasText: 'Studio 10 类作品生成' }).waitFor()
  const toolLine = await loc('[data-studio-tools]').innerText()
  for (const label of ['音频概览', '演示文稿', '视频概览', '思维导图', '报告', '闪卡', '测验', '信息图', '网站', '漫画']) {
    assert.ok(toolLine.includes(label), '10-class catalog missing ' + label)
  }
  assert.ok(!toolLine.includes('9 类作品'))
  assert.match(await modal.innerText(), /BYOK/)
  await loc('[data-redeem-tab="season"]').click()
  await loc('[data-season-code]').fill('SEASON-CODE')
  await loc('[data-season-id]').fill('2026-exam')
  await loc('[data-season-submit]').click()
  await loc('[data-season-success]').waitFor()
  assert.match(await loc('[data-season-success]').innerText(), /2027-03-26/)
  assert.match(await loc('[data-season-success]').innerText(), /不叠加/)
  assert.deepEqual(state.seasonRedeem.at(-1), { code: 'SEASON-CODE', season_id: '2026-exam' })
  await loc('[data-redeem-tab="byok"]').click()
  await loc('[data-byok-code]').fill('BYOK-CODE')
  await loc('[data-byok-submit]').click()
  await loc('[data-byok-success]').waitFor()
  assert.match(await loc('[data-byok-success]').innerText(), /不含 Pro 会员、云额度与中转权限/)
  assert.deepEqual(state.byokRedeem.at(-1), { code: 'BYOK-CODE' })
  await btn('关闭会员弹窗').click()
  await modal.waitFor({ state: 'hidden' })
  await loc('.sc-manage-cancel').getByRole('radio', { name: '没帮到我' }).click()
  await loc('[data-season-cancel]').click()
  await loc('[data-season-cancelled]').waitFor()
  assert.match(await loc('[data-season-cancelled]').innerText(), /已记录退出原因/)
  assert.deepEqual(state.seasonCancel.at(-1), { reason: 'not_useful' })
  console.log('PASS V14-27/28 10-class catalog, 90-day season, BYOK boundary, cancel+reason, activation/168h + reporting toggle')

  assert.deepEqual(errors, [], 'page errors: ' + errors.join(' | '))
  assert.deepEqual(state.bad, [], 'unexpected stub requests: ' + state.bad.join(' | '))
  await context.close()
  console.log('V140_WAVE1B_E2E_OK')
}

export async function runStub() {
  fixture = await startStubServer()
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-swiftshader'] })
  try {
    await guestTest(browser, fixture.base)
    await mainTest()
  } finally {
    await browser.close()
    await fixture.close()
  }
}
