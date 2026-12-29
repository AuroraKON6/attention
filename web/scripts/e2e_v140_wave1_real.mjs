// Wave 1B real-backend + real-Chrome E2E (`--real-server`): real Uvicorn auth relay and
// learning app on isolated SQLite, real JWT/PDF.js/WS/Chrome; only the external model peer
// is a controlled local HTTP server. Covers V14-18..29 wire alignment in the frozen contract.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { guestTest } from './e2e_v140_wave1_stubrun.mjs'
import { issueAuthToken, startRealStack } from './e2e_v140_wave1_realhost.mjs'
import { runLateReal } from './e2e_v140_wave1_real_flows.mjs'

const LONG_FRONT = '导数刻画瞬时变化率。'.repeat(60)

export async function runReal() {
  const stack = await startRealStack()
  const { base, authBase, secret, calls, dir } = stack
  const token = issueAuthToken(secret, 'test_learner_1')
  const authHeaders = { Authorization: 'Bearer ' + token }
  async function request(path, method = 'GET', body, form) {
    const headers = { ...authHeaders }
    const init = { method, headers }
    if (form) init.body = form
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    return fetch(base + path, init)
  }
  async function api(path, method = 'GET', body, form) {
    const res = await request(path, method, body, form)
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text().catch(() => '')}`)
    return res.status === 204 ? null : res.json()
  }
  const authMe = await fetch(authBase + '/auth/me', { headers: authHeaders })
  assert.equal(authMe.status, 200)
  const marker = { user: (await authMe.json()).user, server: authBase }
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-swiftshader'] })
  try {
    await guestTest(browser, base, { authBase })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    await context.addInitScript(({ token, marker, authBase }) => {
      localStorage.setItem('lumina.theme', 'light')
      localStorage.setItem('lumina.auth.baseUrl', authBase)
      localStorage.setItem('lumina_bearer_token', token)
      localStorage.setItem('lumina.auth.token', token)
      localStorage.setItem('lumina.auth.session', JSON.stringify(marker))
    }, { token, marker, authBase })
    const page = await context.newPage()
    const btn = (name, parent) => (parent ?? page).getByRole('button', { name, exact: true })
    const errors = []
    const pageRequests = []
    const previewBodies = []
    const wsSent = []
    page.setDefaultTimeout(15000)
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/409 \(Conflict\)/.test(m.text())) errors.push('console: ' + m.text())
    })
    page.on('response', (r) => {
      if (r.status() >= 400 && r.status() !== 409) errors.push('response: ' + new URL(r.url()).pathname + ' ' + r.status())
    })
    page.on('request', (r) => {
      let body = null
      try { body = r.postDataJSON() } catch { body = null }
      pageRequests.push({ method: r.method(), pathname: new URL(r.url()).pathname, body, url: r.url() })
    })
    page.on('websocket', (ws) => {
      ws.on('framesent', (e) => {
        try {
          const raw = e && typeof e === 'object' && 'payload' in e ? e.payload : e
          wsSent.push(JSON.parse(String(raw)))
        } catch { /* ignore non-JSON frames */ }
      })
    })
    const loc = (s) => page.locator(s)
    const lastRequest = (method, pathname, predicate = () => true) =>
      pageRequests.filter((r) => r.method === method && r.pathname === pathname && predicate(r)).at(-1)
    const waitResponse = (method, pathname) => page.waitForResponse((r) =>
      r.request().method() === method && new URL(r.url()).pathname === pathname)
    const streamCount = () => calls.filter((c) => c.stream === true).length
    const waitReply = async (markerText) => {
      await page.waitForFunction((text) =>
        Array.from(document.querySelectorAll('.ask-reply')).some((el) => el.textContent?.includes(text)), markerText)
      await page.waitForFunction(() => {
        const t = Array.from(document.querySelectorAll('.ask-panel textarea')).at(-1)
        return t && !t.disabled && !t.readOnly
      })
    }
    const waitToast = (pattern) => page.waitForFunction((source) =>
      Array.from(document.querySelectorAll('.toast, [role="status"]')).some((el) =>
        new RegExp(source).test(el.textContent || '')), pattern.source)
    // Hash-only navigations do not refire React's route cache after settings; force a real load.
    const go = async (hash) => {
      const res = await page.goto(base + '/#/' + hash)
      if (!res) await page.reload()
    }

    // ---------- seed via real API ----------
    const docOrigin = await api('/v3/documents', 'POST', {
      kind: 'note', title: '导数笔记', markdown: '## 导数笔记\n\n导数刻画函数在某一点的瞬时变化率。可导一定连续。',
    })
    const art = await api('/v3/studio/artifacts', 'POST', {
      studio_kind: 'flashcards', source_refs: ['doc:' + docOrigin.id], title: '导数闪卡',
    })
    assert.ok(art.content?.cards?.length >= 2, 'studio artifact generated cards')
    const artEnroll = await api(`/v3/studio/artifacts/${art.id}/enroll-fsrs`, 'POST', { indices: [0] })
    assert.equal(artEnroll.enrolled, 1)
    const patchedOrigin = await api('/v3/documents/' + docOrigin.id, 'PATCH', {
      base_rev: 1, markdown: '## 导数笔记（修订）\n\n导数刻画函数在某一点的瞬时变化率（修订）。可导一定连续。',
    })
    assert.equal(patchedOrigin.rev, 2)
    const source = await api('/v3/sources', 'POST', {
      kind: 'article', title: '导数原文', text: '导数刻画瞬时变化率。切线斜率等于导数。',
    })
    const sourceUnits = await api(`/v3/sources/${source.source_id}/units`)
    const sourceUnit = sourceUnits.items[0]
    const sourceDetail = await api(`/v3/sources/${source.source_id}`)
    assert.ok(sourceDetail.snapshot_hash)
    const legacyEnroll = await api('/v3/reviews/enroll', 'POST', { node_id: sourceUnit.node_id })
    assert.equal(legacyEnroll.review_enabled, true)
    const docTutor = await api('/v3/documents', 'POST', {
      kind: 'note', title: '理解练习',
      markdown: '## 边际成本\n\n边际成本指再多生产一件产品所增加的总成本。短期平均成本由固定成本与可变成本决定。',
    })
    const docLock = await api('/v3/documents', 'POST', {
      kind: 'note', title: '私密笔记', markdown: '## 私密笔记\n\n量子隧穿效应描述粒子穿越势垒的概率。',
    })
    const folder = await api('/v3/documents', 'POST', { kind: 'folder', title: '私密文件夹' })
    const child = await api('/v3/documents', 'POST', {
      kind: 'note', title: '子笔记', parent_id: folder.id, markdown: '## 子笔记\n\n衍射极限描述光学分辨率边界。',
    })
    const badDraft = await api('/v3/studio/card-drafts', 'POST', {
      title: '缺出处草稿',
      cards: [
        { front: LONG_FRONT, back: '导数刻画瞬时变化率。', tag: '' },
        { front: LONG_FRONT, back: '导数刻画瞬时变化率。', tag: '' },
      ],
    })
    assert.equal(badDraft.confirmable, false)
    const coveragePdfPath = stack.makePdf('coverage.pdf', { count: 2, blank: false })
    const coverageForm = new FormData()
    coverageForm.append('kind', 'pdf')
    coverageForm.append('pages', JSON.stringify([
      { page: 1, text: '导数刻画瞬时变化率。' },
      { page: 2, text: '折射定律描述入射角与折射角的关系。' },
    ]))
    coverageForm.append('title', '导数PDF讲义')
    coverageForm.append('file', new Blob([readFileSync(coveragePdfPath)], { type: 'application/pdf' }), 'coverage.pdf')
    const coverageSource = await api('/v3/sources', 'POST', undefined, coverageForm)
    assert.equal(coverageSource.kind, 'pdf')

    await go('learn')
    await loc('.tree-main').filter({ hasText: '导数笔记' }).waitFor()

    // ---------- V14-27/28: 10-class catalog, BYOK boundary, 90-day season, activation, cancel, reporting ----------
    await go('settings?section=usage-account')
    await loc('[data-settings-card="membership-manage"]').waitFor()
    await loc('[data-activation-status]').waitFor()
    assert.match(await loc('[data-activation-status]').innerText(), /unknown/)
    await loc('[data-settings-card="plan-compare"]').getByRole('button', { name: /升级会员/ }).click()
    const modal = loc('[data-testid="membership-modal"]')
    await modal.waitFor()
    await loc('[data-studio-tools]').filter({ hasText: 'Studio 10 类作品生成' }).waitFor()
    const toolLine = await loc('[data-studio-tools]').innerText()
    for (const label of ['音频概览', '演示文稿', '视频概览', '思维导图', '报告', '闪卡', '测验', '信息图', '网站', '漫画']) {
      assert.ok(toolLine.includes(label), '10-class catalog missing ' + label)
    }
    assert.ok(!toolLine.includes('Studio 9 类作品'))
    assert.match(await modal.innerText(), /BYOK/)
    await loc('[data-redeem-tab="byok"]').click()
    await loc('[data-byok-code]').fill('BYOK-CODE')
    await loc('[data-byok-submit]').click()
    await loc('[data-byok-success]').waitFor()
    assert.match(await loc('[data-byok-success]').innerText(), /不含 Pro 会员、云额度与中转权限/)
    assert.deepEqual(lastRequest('POST', '/auth/byok/redeem').body, { code: 'BYOK-CODE' })
    const afterByok = await (await fetch(authBase + '/auth/me', { headers: authHeaders })).json()
    assert.equal(afterByok.user.plan, 'free', 'BYOK never grants Pro')
    const freeBenefits = await api('/v3/entitlements')
    assert.equal(freeBenefits.plan, 'free')
    assert.equal(freeBenefits.ai_limit, 10, 'BYOK grants no cloud quota')
    await loc('[data-redeem-tab="season"]').click()
    await loc('[data-season-code]').fill('SEASON-CODE')
    await loc('[data-season-id]').fill('2026-exam')
    await loc('[data-season-submit]').click()
    await loc('[data-season-success]').waitFor()
    assert.match(await loc('[data-season-success]').innerText(), /截止/)
    assert.deepEqual(lastRequest('POST', '/auth/season/redeem').body, { code: 'SEASON-CODE', season_id: '2026-exam' })
    const seasonMe = await (await fetch(authBase + '/auth/me', { headers: authHeaders })).json()
    assert.equal(seasonMe.user.plan, 'pro')
    const days = (Date.parse(seasonMe.user.plan_until) - Date.now()) / 86400000
    assert.ok(days > 89.9 && days <= 90.1, 'season is a 90-day absolute deadline: ' + days)
    const repeat = await fetch(authBase + '/auth/season/redeem', {
      method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'SEASON-CODE', season_id: '2026-exam' }),
    })
    assert.equal(repeat.status, 200)
    const repeated = await repeat.json()
    assert.equal(repeated.repeated, true)
    assert.equal(repeated.plan_until, seasonMe.user.plan_until, 'same season never stacks')
    await btn('关闭会员弹窗').click()
    await modal.waitFor({ state: 'hidden' })
    await go('learn')
    await loc('.tree-main').first().waitFor()
    await go('settings?section=usage-account')
    await loc('[data-settings-card="membership-manage"]').waitFor()
    await loc('[data-activation-status]').waitFor()
    assert.match(await loc('[data-activation-status]').innerText(), /168 小时窗口进行中/)
    assert.match(await loc('[data-plan-manage]').innerText(), /赛季绝对截止/)
    assert.equal(await loc('[data-plan-manage]').getAttribute('data-plan-until'), seasonMe.user.plan_until)
    assert.match(await loc('[data-own-material-answer-count]').innerText(), /0 次/)
    assert.equal(await loc('[data-activation-reporting]').getAttribute('data-activation-reporting'), 'false')
    assert.match(await loc('[data-free-export-path]').innerText(), /Anki TSV/)
    const activation = await api('/v3/activation')
    assert.equal(activation.unknown, false)
    assert.equal(activation.eligible, false)
    assert.equal(activation.reporting_enabled, false)
    assert.ok(activation.first_paid_at && activation.window_end)
    const studySettings = await api('/v3/study/settings')
    assert.equal(studySettings.settings.first_paid_at, activation.first_paid_at, 'server-written read-only mirror')
    const reportP = waitResponse('POST', '/v3/activation/reporting')
    await loc('[data-setting-switch="activation-reporting"]').click()
    assert.equal((await reportP).status(), 200)
    assert.deepEqual(lastRequest('POST', '/v3/activation/reporting').body, { enabled: true })
    await page.waitForFunction(() =>
      document.querySelector('[data-activation-reporting]')?.getAttribute('data-activation-reporting') === 'true')
    assert.equal((await api('/v3/activation')).reporting_enabled, true)
    await page.evaluate(() => localStorage.setItem('lumina.byok', 'secret'))
    await loc('[data-delete-local-key]').click()
    await loc('[data-local-key-cleared]').waitFor()
    assert.equal(await page.evaluate(() => localStorage.getItem('lumina.byok')), null)
    console.log('PASS V14-27/28 real 10-class catalog, BYOK boundary, 90-day season no-stack, 168h activation, reporting toggle')
    // ---------- V14-18 / V14-23: load governance, stale origin, extra practice, legacy no-origin ----------
    await go('settings?section=general')
    await loc('[data-settings-card="review-load-settings"]').waitFor()
    await loc('[data-daily-new-limit]').fill('0')
    await loc('[data-review-seconds]').fill('60')
    const saveLoad1 = waitResponse('PATCH', '/v3/study/settings')
    await loc('[data-save-review-load]').click()
    assert.equal((await saveLoad1).status(), 200)
    const load1 = lastRequest('PATCH', '/v3/study/settings').body
    assert.equal(load1.daily_new_limit, 0)
    assert.equal(load1.review_seconds_estimate, 60)
    await loc('[data-save-review-load]').waitFor({ state: 'visible' })
    await go('review')
    await loc('[data-review-load]').waitFor()
    assert.match(await loc('[data-overdue-total]').innerText(), /0/)
    assert.match(await loc('[data-daily-new-remaining]').innerText(), /0/)
    assert.equal(await loc('.rv-card').count(), 0, 'daily_new_limit=0 suppresses new cards')
    await go('settings?section=general')
    await loc('[data-settings-card="review-load-settings"]').waitFor()
    await loc('[data-daily-new-limit]').fill('2')
    const saveLoad2 = waitResponse('PATCH', '/v3/study/settings')
    await loc('[data-save-review-load]').click()
    assert.equal((await saveLoad2).status(), 200)
    await go('review')
    await loc('.rv-card').waitFor()
    await loc('[data-return-origin]').waitFor()
    assert.match(await loc('[data-estimated-minutes]').innerText(), /2/)
    assert.match(await loc('[data-daily-new-remaining]').innerText(), /2/)
    await loc('[data-return-origin]').click()
    await loc('[data-origin-stale]').waitFor()
    assert.match(await loc('[data-origin-stale]').innerText(), /stale_origin/)
    assert.match(page.url(), /#\/review$/, 'stale origin must not navigate')
    await loc('.rv-reveal').click()
    const dueBefore = (await api('/reviews/due')).items
    assert.equal(dueBefore.length, 2)
    assert.ok(dueBefore[0].origin?.doc_id === docOrigin.id, 'origin card first')
    assert.ok(dueBefore[1].node_id === sourceUnit.node_id, 'legacy card second')
    const firstNodeId = dueBefore[0].node_id
    const rateResP = page.waitForResponse((r) =>
      r.request().method() === 'POST' && new URL(r.url()).pathname === `/reviews/${firstNodeId}/rate`)
    await loc('button.rate-3').click()
    const rateRes = await rateResP
    assert.equal(rateRes.status(), 200)
    const rateReq = rateRes.request().postDataJSON()
    const rateBody = await rateRes.json()
    assert.match(rateReq.attempt_id, /^[A-Za-z0-9_-]{8,64}$/)
    assert.equal(rateReq.expected_rev, 0)
    assert.equal(rateReq.rating, 3)
    await loc('[data-extra-practice]').waitFor()
    await loc('[data-no-origin]').waitFor()
    assert.match(await loc('[data-no-origin]').innerText(), /原出处不可用/)
    const nodeAfterRate = await api('/nodes/' + firstNodeId)
    assert.deepEqual(nodeAfterRate, rateBody.node)
    const extraP = page.waitForResponse((r) =>
      r.request().method() === 'POST' && new URL(r.url()).pathname === `/reviews/${firstNodeId}/rate`)
    await loc('[data-extra-practice]').click()
    const extraRes = await extraP
    assert.equal(extraRes.status(), 200)
    const extraReq = extraRes.request().postDataJSON()
    const extraBody = await extraRes.json()
    assert.equal(extraReq.intent, 'extra_practice')
    assert.equal(extraReq.practice_kind, 'confusion')
    assert.notEqual(extraReq.attempt_id, rateReq.attempt_id)
    assert.equal(extraReq.expected_rev, rateBody.schedule_rev)
    assert.equal(extraBody.sched_rating, null)
    assert.deepEqual(await api('/nodes/' + firstNodeId), nodeAfterRate, 'extra practice never reschedules')
    await waitToast(/加练/)
    console.log('PASS V14-18/V14-23 real stale_origin no-jump, 0/2 new limit, load bar, extra practice, legacy no-origin')

    // ---------- V14-22: AI-invisible lock, inheritance, zero PIN, reading/editing/export open ----------
    const lockedFolder = await api('/v3/documents/' + folder.id, 'PATCH', { base_rev: 1, ai_excluded: 1 })
    assert.equal(lockedFolder.effective_ai_excluded, 1)
    const childLocked = await api('/v3/documents/' + child.id)
    assert.equal(childLocked.ai_excluded, 0)
    assert.equal(childLocked.effective_ai_excluded, 1)
    await go('learn')
    await loc('.tree-main').filter({ hasText: '私密文件夹' }).click()
    const childRow = loc('.tree-row').filter({ hasText: '子笔记' })
    await childRow.locator('[data-ai-lock="inherited"]').waitFor()
    await childRow.locator('.tree-main').click()
    await loc('[data-note-ai-lock]').waitFor()
    assert.equal(await loc('[data-note-ai-lock]').isDisabled(), true)
    assert.match(await loc('[data-note-ai-lock]').innerText(), /继承锁/)
    assert.equal(await loc('.cm-content').getAttribute('contenteditable'), 'true')
    await api('/v3/documents/' + folder.id, 'PATCH', { base_rev: lockedFolder.rev, ai_excluded: 0 })
    assert.equal((await api('/v3/documents/' + child.id)).effective_ai_excluded, 0)
    await go('learn')
    await loc('.tree-main').filter({ hasText: '私密笔记' }).click()
    await loc('[data-note-ai-lock]').waitFor()
    assert.match(await loc('[data-note-ai-lock]').innerText(), /AI 可见/)
    const lockP = waitResponse('PATCH', `/v3/documents/${docLock.id}`)
    await loc('[data-note-ai-lock]').click()
    assert.equal((await lockP).status(), 200)
    assert.deepEqual(lastRequest('PATCH', `/v3/documents/${docLock.id}`).body, { base_rev: 1, ai_excluded: 1 })
    await page.waitForFunction(() => document.querySelector('[data-note-ai-lock]')?.textContent?.includes('AI 不可见'))
    assert.equal(await loc('[data-pin]').count(), 0, 'lock uses zero PIN')
    const lockedRead = await api('/v3/documents/' + docLock.id)
    assert.equal(lockedRead.ai_excluded, 1)
    assert.match(lockedRead.markdown, /量子隧穿/)
    const localHits = await api('/v3/search?q=' + encodeURIComponent('量子隧穿'))
    assert.ok(localHits.hits.some((h) => h.target?.doc_id === docLock.id), 'local search still shows locked note')
    const callsBeforeLock = calls.length
    const lockedConcepts = await request('/v3/ai/outbound-preview', 'POST', {
      purpose: 'concepts', source_refs: ['doc:' + docLock.id],
    })
    assert.equal(lockedConcepts.status, 404)
    assert.equal((await lockedConcepts.json()).detail, 'source_not_found')
    const lockedPreview = await api('/v3/ai/outbound-preview', 'POST', {
      purpose: 'search_answer', query: '量子隧穿',
    })
    assert.equal(lockedPreview.chars, 0)
    const lockedAsk = await api('/v3/search/ask', 'POST', { query: '量子隧穿', context_hash: lockedPreview.context_hash })
    assert.equal(lockedAsk.mode, 'local')
    assert.deepEqual(lockedAsk.citations, [])
    assert.equal(calls.length, callsBeforeLock, 'locked material never reaches a model')
    const unlockP = waitResponse('PATCH', `/v3/documents/${docLock.id}`)
    await loc('[data-note-ai-lock]').click()
    assert.equal((await unlockP).status(), 200)
    assert.deepEqual(lastRequest('PATCH', `/v3/documents/${docLock.id}`).body, { base_rev: 2, ai_excluded: 0 })
    await page.waitForFunction(() => document.querySelector('[data-note-ai-lock]')?.textContent?.includes('AI 可见'))
    const unlockedPreview = await api('/v3/ai/outbound-preview', 'POST', { purpose: 'search_answer', query: '量子隧穿' })
    assert.ok(unlockedPreview.chars > 0)
    console.log('PASS V14-22 real lock toggle, inherited lock, zero PIN, local read/search, AI paths blocked/restored')

    // ---------- V14-20/21: outbound preview, real 409 re-confirm, support/coverage, audit ----------
    await go('index?q=' + encodeURIComponent('瞬时变化率'))
    await loc('.hit-main').first().waitFor()
    await page.waitForFunction(() => document.querySelector('.prompt-bar')?.textContent?.includes('test-chat'))
    const preview1P = waitResponse('POST', '/v3/ai/outbound-preview')
    await btn('让 AI 综合回答').click()
    const preview1 = await (await preview1P).json()
    previewBodies.push(preview1)
    await loc('[data-outbound-summary]').waitFor()
    assert.match(await loc('[data-outbound-service]').innerText(), /openai\/test-chat/)
    assert.ok((await loc('[data-outbound-chars]').innerText()).trim().length > 0)
    const curOrigin = await api('/v3/documents/' + docOrigin.id)
    await api('/v3/documents/' + docOrigin.id, 'PATCH', {
      base_rev: curOrigin.rev,
      markdown: '## 导数笔记（修订）\n\n导数刻画函数在某一点的瞬时变化率，搜索版本。可导一定连续。',
    })
    const preview2P = waitResponse('POST', '/v3/ai/outbound-preview')
    await loc('[data-outbound-confirm]').click()
    const preview2Res = await preview2P
    assert.ok(preview2Res.status() === 200)
    const preview2 = await preview2Res.json()
    previewBodies.push(preview2)
    assert.notEqual(preview1.context_hash, preview2.context_hash)
    await loc('[data-outbound-preview]').filter({ hasText: '重新确认' }).waitFor()
    await loc('[data-outbound-summary]').waitFor()
    const askP = page.waitForResponse((r) =>
      r.request().method() === 'POST' && new URL(r.url()).pathname === '/v3/search/ask')
    await loc('[data-outbound-confirm]').click()
    const askRes = await askP
    assert.equal(askRes.status(), 200)
    const answerBody = await askRes.json()
    assert.equal(answerBody.mode, 'model')
    const asks = pageRequests.filter((r) => r.method === 'POST' && r.pathname === '/v3/search/ask')
    assert.equal(asks.length, 2)
    assert.equal(asks[0].body.context_hash, preview1.context_hash)
    assert.equal(asks[1].body.context_hash, preview2.context_hash)
    await loc('.index-ai-text').filter({ hasText: '导数刻画瞬时变化率' }).waitFor()
    await loc('[data-coverage]').waitFor()
    assert.match(await loc('[data-coverage]').innerText(), /未覆盖 2 页/)
    await loc('[data-sentence-support]').waitFor()
    assert.ok(await loc('[data-sentence-support] [data-supported="true"]').count() >= 1)
    assert.ok(await loc('[data-sentence-support] [data-supported="false"]').count() >= 1)
    assert.match(await loc('[data-sentence-support]').innerText(), /待核对/)
    await loc('.index-ai-text .index-ai-ref').first().click()
    await page.waitForFunction(() => location.hash.startsWith('#/learn'))
    await page.evaluate(() => { window.location.hash = '#/settings?section=privacy' })
    await loc('[data-settings-section="privacy"]').waitFor()
    await loc('[data-outbound-list]').waitFor()
    const auditText = await loc('[data-outbound-list]').innerText()
    assert.match(auditText, /search_answer/)
    assert.match(auditText, /openai\/test-chat/)
    assert.match(auditText, /已失效重确认/)
    assert.match(auditText, /已发送/)
    assert.ok(!auditText.includes('瞬时变化率') && !auditText.includes('推测'), 'audit keeps no prompt or body')
    assert.ok(await loc('[data-audit-hash]').first().innerText().then((t) => /^[0-9a-f]{8}…$/.test(t.trim())))
    await loc('[data-clear-outbound-audit]').click()
    await loc('[data-outbound-empty]').waitFor()
    console.log('PASS V14-20/21 real preview hash echo, 409 stale re-confirm, coverage/support, redacted audit + clear')

    // ---------- V14-25: 3-sentence attempt, direct explain, explicit follow-ups and step-down ----------
    await go('learn?doc=' + docTutor.id)
    await loc('.note-title-input').waitFor()
    await loc('.note-ai-trigger').click()
    await loc('.ask-panel').waitFor()
    await loc('[data-ask-attempt]').waitFor()
    await page.waitForFunction(() => {
      const b = document.querySelector('[data-ask-explain]')
      return b && !b.disabled
    })
    let expected = streamCount() + 1
    await loc('[data-ask-explain]').click()
    await waitReply(`模型回复#${expected}`)
    const explainCall = calls.at(-1)
    assert.ok(explainCall.messages.some((m) => typeof m.content === 'string' && m.content.includes('请直接讲解这段笔记的核心内容。')))
    assert.ok(!explainCall.messages.some((m) => typeof m.content === 'string' && m.content.includes('只检查其中遗漏的条件')))
    const explainAsk = wsSent.filter((e) => e.type === 'study_ask').at(-1)
    assert.equal(explainAsk.payload.attempt, undefined)
    assert.equal(explainAsk.payload.follow_ups, 0)
    assert.equal(explainAsk.payload.next_step_only, false)
    await btn('收起导师').click()
    await loc('.ask-panel').waitFor({ state: 'hidden' })
    await loc('.note-ai-trigger').click()
    await loc('[data-ask-attempt]').waitFor()
    await loc('[data-ask-attempt]').fill('只有一句')
    assert.match(await loc('[data-ask-attempt-count]').innerText(), /1 \/ 3 句/)
    assert.equal(await loc('[data-ask-attempt-submit]').isDisabled(), true)
    const attemptText = '第一句理解。第二句理解。第三句理解。'
    await loc('[data-ask-attempt]').fill(attemptText)
    await page.waitForFunction(() => !document.querySelector('[data-ask-attempt-submit]')?.disabled)
    expected = streamCount() + 1
    await loc('[data-ask-attempt-submit]').click()
    await waitReply(`模型回复#${expected}`)
    const attemptCall = calls.at(-1)
    assert.equal(attemptCall.messages.length, 3, 'original and attempt are separate messages')
    assert.ok(attemptCall.messages[0].content.includes('只检查其中遗漏的条件'))
    assert.ok(attemptCall.messages[1].content.includes('original') && attemptCall.messages[1].content.includes('边际成本'))
    assert.ok(attemptCall.messages[2].content.includes('attempt') && attemptCall.messages[2].content.includes(attemptText))
    assert.ok(!attemptCall.messages[1].content.includes(attemptText))
    const attemptAsk = wsSent.filter((e) => e.type === 'study_ask').at(-1)
    assert.equal(attemptAsk.payload.attempt, attemptText)
    assert.equal(attemptAsk.payload.follow_ups, 0)
    assert.equal(attemptAsk.payload.understanding, undefined)
    await loc('.ask-panel textarea').last().fill('追问一')
    expected = streamCount() + 1
    await btn('发送提问', loc('.ask-panel')).click()
    await waitReply(`模型回复#${expected}`)
    assert.ok(!calls.at(-1).messages[0].content.includes('只输出当前最小的一步'))
    const follow1 = wsSent.filter((e) => e.type === 'study_ask').at(-1)
    assert.equal(follow1.payload.follow_ups, 1)
    assert.equal(follow1.payload.next_step_only, false)
    await loc('.ask-panel textarea').last().fill('追问二')
    expected = streamCount() + 1
    await btn('发送提问', loc('.ask-panel')).click()
    await waitReply(`模型回复#${expected}`)
    assert.ok(calls.at(-1).messages[0].content.includes('只输出当前最小的一步'), 'two consecutive follow-ups step down')
    const follow2 = wsSent.filter((e) => e.type === 'study_ask').at(-1)
    assert.equal(follow2.payload.follow_ups, 2)
    expected = streamCount() + 1
    await loc('[data-ask-next-step]').click()
    await waitReply(`模型回复#${expected}`)
    assert.ok(calls.at(-1).messages[0].content.includes('只输出当前最小的一步'), 'explicit next-step lowers the tutor')
    const nextAsk = wsSent.filter((e) => e.type === 'study_ask').at(-1)
    assert.equal(nextAsk.payload.text, '只讲下一步')
    assert.equal(nextAsk.payload.next_step_only, true)
    assert.equal(nextAsk.payload.follow_ups, 3)
    await btn('收起导师').click()
    console.log('PASS V14-25 real attempt segmentation, direct explain, follow-up count and shared step-down prompts')

    // ---------- V14-19: selection intents, draft lifecycle, zero-model CardLint ----------
    await go('learn?source=' + source.source_id)
    await loc('.reader-article [data-block]').first().waitFor()
    const selectBlock = async () => {
      await page.evaluate(() => {
        const el = document.querySelector('.reader-article [data-block]')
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
    const hlP = waitResponse('POST', '/v3/annotations')
    await loc('[data-selection-highlight]').click()
    assert.equal((await hlP).status(), 201)
    assert.equal(lastRequest('POST', '/v3/annotations').body.intent, 'highlight')
    await page.waitForFunction(() => !document.querySelector('.reader-selection'))
    await selectBlock()
    const cardAnnotP = waitResponse('POST', '/v3/annotations')
    const draftP = waitResponse('POST', '/v3/studio/card-drafts')
    await loc('[data-selection-card]').click()
    assert.equal((await (await cardAnnotP).json()).intent, 'card')
    const draftRes = await draftP
    assert.equal(draftRes.status(), 201)
    const goodDraft = await draftRes.json()
    assert.equal(lastRequest('POST', '/v3/studio/card-drafts').body.origin.source_id, source.source_id)
    assert.ok(lastRequest('POST', '/v3/studio/card-drafts').body.origin.excerpt.includes('导数'))
    await loc('[data-card-draft-box]').waitFor()
    const bad = loc(`[data-draft="${badDraft.id}"]`)
    await bad.waitFor()
    for (const code of ['answer_leak', 'too_long', 'multiple_blanks', 'duplicate', 'missing_origin']) {
      assert.ok(await bad.locator(`[data-lint="${code}"]`).count() > 0, 'CardLint shows ' + code)
    }
    assert.equal(await bad.locator('[data-draft-confirm]').isDisabled(), true)
    const good = loc(`[data-draft="${goodDraft.id}"]`)
    await good.waitFor()
    assert.equal(await good.locator('[data-draft-confirm]').isEnabled(), true)
    const delP = waitResponse('DELETE', `/v3/studio/artifacts/${badDraft.id}`)
    await bad.locator('[data-draft-delete]').click()
    assert.equal((await delP).status(), 204)
    await bad.waitFor({ state: 'detached' })
    await good.locator('[data-draft-front="0"]').fill('导数刻画____变化率。')
    await good.locator('[data-draft-back="0"]').fill('瞬时')
    const patchP = waitResponse('PATCH', `/v3/studio/card-drafts/${goodDraft.id}`)
    await good.locator('[data-draft-save]').click()
    assert.equal((await patchP).status(), 200)
    const enrollP = waitResponse('POST', `/v3/studio/artifacts/${goodDraft.id}/enroll-fsrs`)
    await good.locator('[data-draft-confirm]').click()
    const enrollRes = await enrollP
    assert.equal(enrollRes.status(), 201)
    assert.deepEqual(lastRequest('POST', `/v3/studio/artifacts/${goodDraft.id}/enroll-fsrs`).body, { indices: [0] })
    assert.equal((await enrollRes.json()).enrolled, 1)
    await good.waitFor({ state: 'detached' })
    const confirmedDraft = await api(`/v3/studio/artifacts/${goodDraft.id}`)
    assert.equal(confirmedDraft.status, 'ready')
    assert.equal(confirmedDraft.card_draft, undefined)
    await btn('关闭草稿箱').click()
    await loc('[data-card-draft-box]').waitFor({ state: 'hidden' })
    console.log('PASS V14-19 real four selection keys, intents, draft edit/save/delete/confirm, all 5 CardLint checks')

    await runLateReal({
      page, browser, loc, btn, api, request, waitResponse, lastRequest, go, stack, art, base, authBase, authHeaders,
    })
    assert.deepEqual(errors, [], 'real-server page errors: ' + errors.join(' | '))
    await context.close()
  } finally {
    await browser.close()
    await stack.close()
  }
  console.log('V140_WAVE1B_REAL_E2E_OK')
}
