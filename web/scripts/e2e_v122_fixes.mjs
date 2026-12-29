import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { launchChrome, startMockServer, watch } from './e2e_v12_cold.mjs'
import { withServer } from './unified_host.mjs'

const click = (page, name) => page.getByRole('button', { name, exact: true }).click()
async function draw(page, selector, points) {
  const box = await page.locator(selector).boundingBox()
  assert.ok(box, 'canvas bounds')
  await page.mouse.move(box.x + box.width * points[0], box.y + box.height * points[1])
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * points[2], box.y + box.height * points[3], { steps: 8 })
  await page.mouse.up()
}
async function openStudio(page) {
  const toggle = page.getByRole('button', { name: 'Studio 创作台', exact: true })
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
  await page.locator('.studio-dock').waitFor()
}
async function closeSheet(page) {
  if (await page.locator('.studio-sheet').count()) await page.keyboard.press('Escape')
  await page.locator('.studio-sheet').waitFor({ state: 'hidden' })
}
function work(id, kind, extra = {}) {
  const now = new Date().toISOString()
  return { id, studio_kind: kind, title: id, mode: 'local', source_count: 1, source_refs: ['doc:doc_db'],
    created_at: now, updated_at: now, summary: '', schema_version: 2, status: 'ready', rev: 1,
    content: null, config_json: {}, outline_json: null, estimated_calls: 0, actual_calls: 0, error: null, ...extra }
}
function wav() {
  const samples = 22050 * 30, data = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin(i / 20) * 5000), i * 2)
  const out = Buffer.alloc(44 + data.length)
  out.write('RIFF', 0); out.writeUInt32LE(36 + data.length, 4); out.write('WAVEfmt ', 8)
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22)
  out.writeUInt32LE(22050, 24); out.writeUInt32LE(44100, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34)
  out.write('data', 36); out.writeUInt32LE(data.length, 40); data.copy(out, 44)
  return out
}

function byokReceiver(url, data, res, calls) {
  calls.push({ url, model: data?.model, text: data?.messages?.at(-1)?.content ?? '' })
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ model: data?.model, choices: [{ message: { content: '直连回答 [1]' } }] }))
}

await withServer(async ({ browser, base, token, pdfFile, read, calls, relayCalls }) => {
  const form = new FormData()
  form.append('kind', 'pdf')
  form.append('file', new Blob([await readFile(pdfFile)], { type: 'application/pdf' }), '延迟笔迹.pdf')
  form.append('pages', JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ page: i + 1, text: `HTTP 往返 第 ${i + 1} 页` }))))
  const uploaded = await fetch(base + '/v3/sources', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form })
  if (uploaded.status !== 201) throw Error('PDF upload: ' + uploaded.status + ' ' + await uploaded.text())
  const source = await uploaded.json()
  const strokeA = { id: 'stroke-a', tool: 'pen', color: '#C96442', width: 0.004, points: [0.1, 0.1, 0.3, 0.3] }
  const savedA = await fetch(`${base}/v3/sources/${source.source_id}/ink/1`, {
    method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ base_rev: 0, client_id: 'seed-a', strokes: [strokeA] }),
  })
  if (savedA.status !== 200) throw Error('seed ink: ' + savedA.status + ' ' + await savedA.text() + ' source=' + JSON.stringify(source))

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  await context.addInitScript(value => {
    localStorage.setItem('lumina_bearer_token', value)
    localStorage.setItem('attention.settings.v1:unified', JSON.stringify({ plugins: { vibe: false } }))
  }, token)
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  const app = watch(page)
  const agentCalls = []
  const agentAllCalls = []
  const vibeCalls = []
  const error503 = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path === '/v3/agent/ask/stream') agentCalls.push(request.postData())
    if (path.startsWith('/v3/agent/')) agentAllCalls.push(path)
    if (path.startsWith('/v3/vibe/')) vibeCalls.push(request.url())
  })
  page.on('response', response => {
    const path = new URL(response.url()).pathname
    if (response.status() === 503 && (path.startsWith('/v3/vibe/') || path.startsWith('/v3/agent/'))) {
      error503.push(path)
    }
  })
  try {
    await page.goto(base + '/#/index', { waitUntil: 'networkidle' })
    await page.locator('.search-input').fill('HTTP 往返')
    await page.locator('.search-input').press('Enter')
    await page.locator('.index-ai').getByText('直连回答 [1]', { exact: false }).waitFor()
    assert.equal(await page.locator('.index-ai-model').innerText(), 'byok-actual-model')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, '/v1/chat/completions')
    assert.equal(calls[0].model, 'byok-actual-model')
    assert.match(calls[0].text, /HTTP 往返/)
    assert.equal(agentCalls.length, 0)
    assert.equal(relayCalls.length, 0)

    await page.locator('.search-input').fill('需要联网的问题')
    await page.getByTestId('agent-web-search').click()
    await page.locator('.search-input').press('Enter')
    await page.locator('.toast').getByText(/自带密钥直连模式.*联网分析需切换至云端中转/).waitFor()
    assert.equal(calls.length, 1)
    assert.equal(agentCalls.length, 0, 'BYOK must never call agent stream')
    assert.equal(relayCalls.length, 0, 'BYOK content must never reach the independent relay')
    await page.locator('.toast').waitFor({ state: 'detached' }).catch(() => {})

    // Enable the Vibe plugin live without reloading (reload would run the init script and close state).
    await page.evaluate(() => {
      localStorage.setItem('attention.settings.v1:unified', JSON.stringify({ plugins: { vibe: true } }))
      window.dispatchEvent(new Event('attention:settings-changed'))
    })
    await page.locator('.index-vibe-banner').waitFor()
    const indexWeb = page.getByTestId('agent-web-search')
    if (await indexWeb.getAttribute('aria-pressed') !== 'true') await indexWeb.click()
    await page.locator('.search-input').fill('Vibe 联网问题')
    vibeCalls.length = 0
    await page.locator('.search-input').press('Enter')
    await page.locator('.toast').getByText(/自带密钥直连模式.*联网分析需切换至云端中转/).waitFor()
    assert.equal(vibeCalls.length, 0, 'BYOK Vibe web search must be blocked before create/stream')
    assert.equal(agentCalls.length, 0)
    assert.equal(relayCalls.length, 0)
    if (await indexWeb.getAttribute('aria-pressed') === 'true') await indexWeb.click()

    // Enter an existing Vibe topic (never reload it away) and verify in-topic follow-up
    // is blocked locally before startVibeAsk in BYOK mode.
    await page.locator('.toast').waitFor({ state: 'detached' }).catch(() => {})
    const createdTopic = await fetch(base + '/v3/vibe/topics', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Vibe 主题内追问' }),
    })
    assert.equal(createdTopic.status, 201)
    const topic = (await createdTopic.json()).topic
    await page.evaluate(id => { window.location.hash = '#/index?topic=' + encodeURIComponent(id) }, topic.id)
    await page.locator('.vibe-prompt').waitFor()
    await page.locator('.vibe-prompt .prompt-bar__pick[aria-label="选择模型"]')
      .filter({ hasText: 'byok-actual-model' }).waitFor()
    await page.locator('.vibe-prompt .prompt-bar__pick[aria-label="选择模型"]').click()
    await page.getByRole('option', { name: /本地提炼/ }).click()
    await page.locator('.vibe-prompt .prompt-bar__pick[aria-label="选择模型"]')
      .filter({ hasText: '本地提炼' }).waitFor()
    vibeCalls.length = 0; agentCalls.length = 0; agentAllCalls.length = 0; error503.length = 0
    const byokQaCount = await page.locator('.vibe-qa').count()
    await page.locator('.vibe-prompt [data-testid="agent-web-search"]').click()
    assert.equal(await page.locator('.vibe-prompt [data-testid="agent-web-search"]').getAttribute('aria-pressed'), 'true')
    await page.locator('.vibe-prompt textarea').fill('BYOK 本地提炼主题内联网追问')
    await page.locator('.vibe-prompt .prompt-bar__send').click()
    await page.locator('.toast').getByText(/自带密钥直连模式.*联网分析需切换至云端中转/).waitFor()
    assert.equal(vibeCalls.filter(url => url.includes('/ask') || url.includes('/stream')).length, 0,
      'BYOK local Vibe in-topic ask must be blocked before stream: ' + vibeCalls.join(' | '))
    assert.equal(await page.locator('.vibe-qa').count(), byokQaCount, 'BYOK local block must not append a QA')
    assert.equal(agentCalls.length, 0)
    assert.equal(agentAllCalls.length, 0)
    assert.equal(error503.length, 0)
    assert.equal(relayCalls.length, 0)
    assert.match(page.url(), /\?topic=/)
    assert.equal(await page.locator('.vibe-prompt').count(), 1, 'Vibe workspace must stay open')

    const noEngine = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    await noEngine.addInitScript(value => {
      localStorage.setItem('lumina_bearer_token', value)
      localStorage.setItem('attention.settings.v1:unified', JSON.stringify({ plugins: { vibe: true } }))
    }, token)
    const noEnginePage = await noEngine.newPage()
    noEnginePage.setDefaultTimeout(20000)
    const noEngineVibe = []
    const noEngineAgent = []
    const noEngine503 = []
    noEnginePage.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/v3/vibe/')) noEngineVibe.push(request.url())
      if (path.startsWith('/v3/agent/')) noEngineAgent.push(path)
    })
    noEnginePage.on('response', response => {
      const path = new URL(response.url()).pathname
      if (response.status() === 503 && (path.startsWith('/v3/vibe/') || path.startsWith('/v3/agent/'))) {
        noEngine503.push(path)
      }
    })
    await noEnginePage.route('**/v3/ai/capabilities', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({
        configured: false, provider: 'local', chat_model: null,
        chat_models: [], vision_enabled: false, tts_enabled: false,
        embedding_enabled: false, image_enabled: false, text_configured: false, image_configured: false,
        tts_configured: false, ai_mode: 'local', agent_available: false, agent_route: 'none',
      }),
    }))
    try {
      await noEnginePage.goto(`${base}/#/index?topic=${topic.id}`, { waitUntil: 'networkidle' })
      await noEnginePage.locator('.vibe-prompt').waitFor()
      await noEnginePage.locator('.vibe-prompt .prompt-bar__pick[aria-label="选择模型"]')
        .filter({ hasText: '本地提炼' }).waitFor()
      noEngineVibe.length = 0; noEngineAgent.length = 0; noEngine503.length = 0
      const noEngineQaCount = await noEnginePage.locator('.vibe-qa').count()
      await noEnginePage.locator('.vibe-prompt [data-testid="agent-web-search"]').click()
      await noEnginePage.locator('.vibe-prompt textarea').fill('无引擎本地提炼主题内联网追问')
      await noEnginePage.locator('.vibe-prompt .prompt-bar__send').click()
      await noEnginePage.locator('.toast').getByText(/未启用云端中转引擎.*联网分析暂不可用/).waitFor()
      assert.equal(noEngineVibe.filter(url => url.includes('/ask') || url.includes('/stream')).length, 0,
        'no-engine local Vibe in-topic ask must be blocked before stream: ' + noEngineVibe.join(' | '))
      assert.equal(await noEnginePage.locator('.vibe-qa').count(), noEngineQaCount,
        'no-engine local block must not append a QA')
      assert.equal(noEngineAgent.length, 0)
      assert.equal(noEngine503.length, 0)
      assert.equal(relayCalls.length, 0)
      assert.equal(await noEnginePage.locator('.vibe-prompt').count(), 1)
    } finally { await noEngine.close() }

    let release
    const gate = new Promise(resolve => { release = resolve })
    let firstSeen
    const seen = new Promise(resolve => { firstSeen = resolve })
    let delayed = false
    const puts = []
    await page.route(`**/v3/sources/${source.source_id}/ink/1`, async route => {
      if (route.request().method() === 'PUT') { puts.push(route.request().postDataJSON()); return route.continue() }
      if (!delayed) { delayed = true; firstSeen(); await gate }
      return route.continue()
    })
    await page.goto(`${base}/#/learn?source=${source.source_id}`)
    await page.locator('[data-page="1"][aria-busy="false"]').waitFor()
    await click(page, '画笔标注')
    const canvas = page.locator('.ink-canvas[data-ink-page="1"]')
    await seen
    assert.equal(await canvas.getAttribute('data-ink-loaded'), 'false')
    assert.equal(await canvas.getAttribute('aria-disabled'), 'true')
    await draw(page, '.ink-canvas[data-ink-page="1"]', [0.5, 0.5, 0.7, 0.7])
    await page.waitForTimeout(750)
    assert.equal(puts.length, 0, 'locked first read must not submit an empty snapshot')
    release()
    await page.waitForFunction(() => document.querySelector('.ink-canvas[data-ink-page="1"]')?.getAttribute('data-ink-loaded') === 'true')
    const putResponse = page.waitForResponse(res => res.request().method() === 'PUT' && res.url().endsWith(`/v3/sources/${source.source_id}/ink/1`))
    await draw(page, '.ink-canvas[data-ink-page="1"]', [0.2, 0.6, 0.65, 0.55])
    assert.equal((await putResponse).status(), 200)
    const finalInk = await read(`/v3/sources/${source.source_id}/ink/1`)
    assert.equal(finalInk.strokes.length, 2)
    assert.deepEqual(finalInk.strokes[0], strokeA)
    assert.notEqual(finalInk.strokes[1].id, 'stroke-a')
    assert.deepEqual(app.pageErrors, [])
    assert.deepEqual(app.consoleErrors, [])
    assert.equal(relayCalls.length, 0)
    console.log('PASS P0-1 real Uvicorn + BYOK receiver + independent relay 0 calls + actual model + blocked web/Vibe web + in-topic ask BYOK/no-engine 0 stream/0 503; P0-2 delayed first read A+B')
  } finally { await context.close() }
}, byokReceiver, { byokBoundary: true, chatModel: 'byok-actual-model' })

const fixture = await startMockServer()
const browser = await launchChrome()
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
await context.addInitScript(token => {
  localStorage.setItem('lumina_bearer_token', token)
  localStorage.setItem('lumina.theme', 'dark')
  window.__revoked = []
  const revoke = URL.revokeObjectURL.bind(URL)
  URL.revokeObjectURL = url => { window.__revoked.push(String(url)); return revoke(url) }
}, fixture.state.token)
const page = await context.newPage()
page.setDefaultTimeout(20000)
const app = watch(page)
const state = fixture.state
try {
  const draft = work('retry-draft', 'report', { title: '重试草稿', status: 'draft', rev: 2,
    config_json: { format: 'interactive', template: 'learning_overview', language: 'zh-CN' }, estimated_calls: 1 })
  state.works.set(draft.id, draft)
  const entitlementDraft = work('entitlement-draft', 'report', { title: '权益草稿', status: 'draft', rev: 1,
    config_json: { format: 'interactive', template: 'learning_overview', language: 'zh-CN' }, estimated_calls: 1 })
  state.works.set(entitlementDraft.id, entitlementDraft)
  const submitDraft = work('submit-draft', 'report', { title: '提交禁用草稿', status: 'draft', rev: 1,
    config_json: { format: 'interactive', template: 'learning_overview', language: 'zh-CN' }, estimated_calls: 1 })
  state.works.set(submitDraft.id, submitDraft)
  const patches = [], renders = []
  let failRender = true
  await page.route(`**/v3/studio/works/${draft.id}/config`, route => { patches.push(route.request().postDataJSON()); return route.continue() })
  await page.route(`**/v3/studio/works/${draft.id}/render`, route => {
    renders.push(route.request().postDataJSON())
    if (failRender) { failRender = false; return route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ detail: 'ai_quota' }) }) }
    return route.continue()
  })
  await page.goto(fixture.base + '/#/learn?doc=doc_db', { waitUntil: 'networkidle' })
  await openStudio(page)
  await page.getByRole('button', { name: '继续配置草稿 重试草稿', exact: true }).click()
  const modal = page.locator('.sc-dialog[data-draft="true"]')
  await modal.waitFor()
  await modal.getByRole('button', { name: '立即生成', exact: true }).click()
  await modal.getByRole('alert').filter({ hasText: /额度|次数/ }).waitFor()
  assert.equal(await modal.getAttribute('data-rev'), '3')
  await modal.getByRole('button', { name: '立即生成', exact: true }).click()
  await modal.waitFor({ state: 'hidden' })
  assert.deepEqual(patches.map(body => body.base_rev), [2])
  assert.deepEqual(renders.map(body => body.base_rev), [3, 3])
  await page.locator('.studio-sheet').waitFor()
  await closeSheet(page)
  console.log('PASS P1-7 PATCH rev 2→3, render 429, same-window retry renders rev 3 without PATCH')

  state.account.ai_used = 10; state.account.ai_limit = 10
  const openCreate = () => page.locator('.studio-grid').getByRole('button', { name: '报告', exact: true }).click()
  const openDraft = () => page.getByRole('button', { name: '继续配置草稿 权益草稿', exact: true }).click()
  for (const unlimited of [false, true, false]) {
    state.account.ai_unlimited = unlimited
    for (const open of [openCreate, openDraft]) {
      await closeSheet(page)
      await page.locator('.studio-overlay').waitFor({ state: 'hidden' })
      await open()
      const current = page.locator('.sc-dialog:visible')
      if (unlimited) await current.locator('.sc-usage[data-unlimited="true"]').waitFor()
      else await current.getByText('已用 10 · 估算 1 · 剩余 0', { exact: true }).waitFor()
      const generate = current.getByRole('button', { name: '立即生成', exact: true })
      assert.equal(await generate.isEnabled(), unlimited,
        `Studio generate enabled=${unlimited} after centre entitlement refresh`)
      await page.keyboard.press('Escape')
      await current.waitFor({ state: 'hidden' })
    }
  }
  console.log('PASS Studio create/draft generate follows centre 10/10 → unlimited → revoked on every open')

  const failClosed = {
    user_id: 'lane-b-user', plan: 'free', plan_until: null, ai_unlimited: false, ai_unavailable: true,
    ai_used: 10, ai_limit: 0, ai_day: '2026-12-19', storage_bytes: 1480000, storage_limit_bytes: 1073741824,
  }
  let centreDenied = false
  await page.route('**/me', route => centreDenied
    ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(failClosed) })
    : route.continue())
  state.account.plan = 'pro'; state.account.ai_used = 10; state.account.ai_limit = 200; state.account.ai_unlimited = false
  for (const phase of ['401', '503']) {
    centreDenied = phase
    for (const open of [openCreate, openDraft]) {
      await closeSheet(page)
      await page.locator('.studio-overlay').waitFor({ state: 'hidden' })
      await open()
      const current = page.locator('.sc-dialog:visible')
      await current.getByText('AI 权益校验暂不可用', { exact: false }).waitFor()
      const generate = current.getByRole('button', { name: '立即生成', exact: true })
      assert.equal(await generate.isDisabled(), true,
        `Pro 10/200 centre ${phase} fail-closed must disable Studio generate`)
      await page.keyboard.press('Escape')
      await current.waitFor({ state: 'hidden' })
    }
  }
  centreDenied = false
  await page.unroute('**/me')
  console.log('PASS old DB Pro centre 401 then 503 fail-closed keeps Studio create/draft generate disabled')

  let meAfterSubmit = null
  let failJob = null
  let failSubmitRender = null
  const meRoute = route => meAfterSubmit === 'failclosed'
    ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(failClosed) })
    : route.continue()
  await page.route('**/me', meRoute)
  await page.route('**/v3/studio/jobs', route => {
    if (route.request().method() !== 'POST' || !failJob) return route.continue()
    meAfterSubmit = 'failclosed'
    return route.fulfill({ status: failJob, contentType: 'application/json', body: JSON.stringify({ detail: failJob === 429 ? 'ai_quota' : 'unauthorized' }) })
  })
  await page.route(`**/v3/studio/works/${submitDraft.id}/config`, route => {
    meAfterSubmit = 'failclosed'
    return route.continue()
  })
  await page.route(`**/v3/studio/works/${submitDraft.id}/render`, route => {
    if (!failSubmitRender) return route.continue()
    return route.fulfill({ status: failSubmitRender, contentType: 'application/json', body: JSON.stringify({ detail: failSubmitRender === 429 ? 'ai_quota' : 'unauthorized' }) })
  })
  const openSubmitDraft = () => page.getByRole('button', { name: '继续配置草稿 提交禁用草稿', exact: true }).click()
  state.account.plan = 'pro'; state.account.ai_used = 10; state.account.ai_limit = 200; state.account.ai_unlimited = false
  await closeSheet(page)
  await page.locator('.studio-overlay').waitFor({ state: 'hidden' })
  await openCreate()
  let current = page.locator('.sc-dialog:visible')
  await current.getByText('已用 10 · 估算 1 · 剩余 189', { exact: true }).waitFor()
  failJob = 429
  let refreshed = page.waitForResponse(res => new URL(res.url()).pathname === '/me')
  await current.getByRole('button', { name: '立即生成', exact: true }).click()
  await refreshed
  await current.getByText('AI 权益校验暂不可用', { exact: false }).waitFor()
  assert.equal(await current.getByRole('button', { name: '立即生成', exact: true }).isDisabled(), true,
    'new-job submit 429 must refresh and disable immediately')
  assert.equal(await current.getByText(/剩余 189/).count(), 0)
  await page.keyboard.press('Escape')
  await current.waitFor({ state: 'hidden' })

  meAfterSubmit = null; failJob = null; failSubmitRender = 401
  await closeSheet(page)
  await page.locator('.studio-overlay').waitFor({ state: 'hidden' })
  await openSubmitDraft()
  current = page.locator('.sc-dialog:visible')
  await current.getByText('已用 10 · 估算 1 · 剩余 189', { exact: true }).waitFor()
  refreshed = page.waitForResponse(res => new URL(res.url()).pathname === '/me')
  await current.getByRole('button', { name: '立即生成', exact: true }).click()
  await refreshed
  await current.getByText('AI 权益校验暂不可用', { exact: false }).waitFor()
  assert.equal(await current.getByRole('button', { name: '立即生成', exact: true }).isDisabled(), true,
    'draft render 401 after config refresh must disable immediately')
  assert.equal(await current.getByText(/剩余 189/).count(), 0)
  await page.keyboard.press('Escape')
  await current.waitFor({ state: 'hidden' })
  meAfterSubmit = null; failSubmitRender = null
  await page.unroute('**/me', meRoute)
  await page.unroute('**/v3/studio/jobs')
  await page.unroute(`**/v3/studio/works/${submitDraft.id}/config`)
  await page.unroute(`**/v3/studio/works/${submitDraft.id}/render`)
  console.log('PASS Studio create/draft submit 401/429 refreshes /me and disables generate immediately')

  let meDelay = 0
  let meFail = false
  const delayedMe = async route => {
    if (meFail) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(failClosed) })
    if (meDelay) await new Promise(resolve => setTimeout(resolve, meDelay))
    return route.continue()
  }
  let submitRequests = 0
  const countSubmit = route => { submitRequests += 1; return route.continue() }
  await page.route('**/me', delayedMe)
  await page.route('**/v3/studio/jobs', countSubmit)
  await page.route('**/v3/studio/works/*/render', countSubmit)
  await page.route('**/v3/studio/works/*/config', route => route.request().method() === 'PATCH' ? countSubmit(route) : route.continue())
  state.account.plan = 'pro'; state.account.ai_used = 10; state.account.ai_limit = 200; state.account.ai_unlimited = false
  for (const denied of [false, true]) {
    meDelay = 600; meFail = denied; submitRequests = 0
    for (const open of [openCreate, openDraft]) {
      await closeSheet(page)
      await page.locator('.studio-overlay').waitFor({ state: 'hidden' })
      await open()
      const current = page.locator('.sc-dialog:visible')
      await current.waitFor()
      const generate = current.getByRole('button', { name: '立即生成', exact: true })
      assert.equal(await generate.isDisabled(), true, 'generate disabled while delayed /me loads')
      await generate.evaluate(el => { el.disabled = false; el.click(); el.disabled = true })
      assert.equal(submitRequests, 0, 'loading guard must emit no jobs/PATCH/render request')
      if (denied) {
        await current.getByText('AI 权益校验暂不可用', { exact: false }).waitFor()
        assert.equal(await generate.isDisabled(), true)
      } else {
        await current.getByText('已用 10 · 估算 1 · 剩余 189', { exact: true }).waitFor()
        assert.equal(await generate.isEnabled(), true)
      }
      await page.keyboard.press('Escape')
      await current.waitFor({ state: 'hidden' })
    }
  }
  meDelay = 0; meFail = false
  await page.unroute('**/me', delayedMe)
  await page.unroute('**/v3/studio/jobs')
  await page.unroute('**/v3/studio/works/*/render')
  await page.unroute('**/v3/studio/works/*/config')
  console.log('PASS delayed /me keeps new/draft Studio generate disabled with zero submit requests until loaded')

  const quotaDraft = work('quota-live-draft', 'slides', { title: '额度联动草稿', status: 'draft', rev: 1,
    config_json: { visual_mode: 'editorial', use_image_model: true, page_count: 8, review_outline: false }, estimated_calls: 5 })
  state.works.set(quotaDraft.id, quotaDraft)
  const quotaPatches = [], quotaRenders = []
  await page.route(`**/v3/studio/works/${quotaDraft.id}/config`, route => {
    quotaPatches.push(route.request().postDataJSON()); return route.continue()
  })
  await page.route(`**/v3/studio/works/${quotaDraft.id}/render`, route => {
    quotaRenders.push(route.request().postDataJSON()); return route.continue()
  })
  const openQuotaCreate = () => page.locator('.studio-grid').getByRole('button', { name: '演示文稿', exact: true }).click()
  const openQuotaDraft = () => page.getByRole('button', { name: '继续配置草稿 额度联动草稿', exact: true }).click()
  for (const [path, open] of [['create', openQuotaCreate], ['draft', openQuotaDraft]]) {
    await closeSheet(page)
    await page.locator('.studio-overlay').waitFor({ state: 'hidden' })
    state.account.plan = 'free'; state.account.ai_used = 8; state.account.ai_limit = 10; state.account.ai_unlimited = false
    const jobsBefore = state.jobRequests.length, patchesBefore = quotaPatches.length, rendersBefore = quotaRenders.length
    await open()
    const quotaModal = page.locator('.sc-dialog[data-kind="slides"]:visible')
    await quotaModal.getByText('已用 8 · 估算 5 · 剩余 0', { exact: true }).waitFor()
    const generate = quotaModal.getByRole('button', { name: '立即生成', exact: true })
    const images = quotaModal.getByRole('switch', { name: '使用 AI 配图', exact: true })
    assert.equal(await generate.isDisabled(), true, `${path} initial estimate 5 exceeds free 8/10`)
    await images.click()
    await quotaModal.getByText('已用 8 · 估算 1 · 剩余 1', { exact: true }).waitFor()
    assert.equal(await generate.isEnabled(), true, `${path} estimate 1 must enable generate`)
    await images.click()
    await quotaModal.getByText('已用 8 · 估算 5 · 剩余 0', { exact: true }).waitFor()
    assert.equal(await generate.isDisabled(), true, `${path} re-enabled images must disable generate`)
    await generate.evaluate(el => { el.disabled = false; el.click(); el.disabled = true })
    assert.equal(state.jobRequests.length, jobsBefore, `${path} over-quota guard emits no job`)
    assert.equal(quotaPatches.length, patchesBefore, `${path} over-quota guard emits no PATCH`)
    assert.equal(quotaRenders.length, rendersBefore, `${path} over-quota guard emits no render`)
    await images.click()
    await quotaModal.getByText('已用 8 · 估算 1 · 剩余 1', { exact: true }).waitFor()
    await generate.click()
    await quotaModal.waitFor({ state: 'hidden' })
    if (path === 'create') {
      assert.equal(state.jobRequests.length, jobsBefore + 1, 'create must emit POST /v3/studio/jobs')
      assert.equal(state.jobRequests.at(-1).options.use_image_model, false)
    } else {
      assert.equal(quotaPatches.length, patchesBefore + 1, 'draft must emit PATCH /config')
      assert.equal(quotaRenders.length, rendersBefore + 1, 'draft must emit POST /render')
      assert.equal(quotaPatches.at(-1).options.use_image_model, false)
      assert.equal(quotaRenders.at(-1).base_rev, 2)
    }
  }
  await closeSheet(page)
  await page.locator('.studio-overlay').waitFor({ state: 'hidden' })
  await page.unroute(`**/v3/studio/works/${quotaDraft.id}/config`)
  await page.unroute(`**/v3/studio/works/${quotaDraft.id}/render`)
  console.log('PASS Studio free 8/10 live estimate 5→1 submits create/draft; 1→5 blocks jobs/PATCH/render')

  await page.route('**/v3/ai/capabilities', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    configured: false, provider: 'local', chat_model: null, chat_models: [], vision_enabled: false, tts_enabled: false,
    embedding_enabled: false, image_enabled: false, text_configured: false, image_configured: false, tts_configured: false,
    ai_mode: 'local', agent_available: false, agent_route: 'none',
  }) }))
  state.account.ai_used = 10; state.account.ai_limit = 10; state.account.ai_unlimited = false
  await page.locator('.studio-grid').getByRole('button', { name: '报告', exact: true }).click()
  const localModal = page.locator('.sc-dialog[data-kind="report"]')
  await localModal.getByText('已用 10 · 估算 0 · 剩余 0', { exact: true }).waitFor()
  assert.equal(await localModal.getByRole('button', { name: '立即生成', exact: true }).isEnabled(), true)
  await localModal.getByRole('button', { name: '立即生成', exact: true }).click()
  await localModal.waitFor({ state: 'hidden' })
  await closeSheet(page)
  await page.locator('.studio-grid').getByRole('button', { name: '演示文稿', exact: true }).click()
  const slidesModal = page.locator('.sc-dialog[data-kind="slides"]')
  await slidesModal.getByRole('button', { name: '整页 AI 视觉绘本', exact: true }).click()
  await slidesModal.getByText(/整页 AI 视觉绘本需要图像模型/).waitFor()
  assert.equal(await slidesModal.getByRole('button', { name: '立即生成', exact: true }).isDisabled(), true)
  await page.keyboard.press('Escape')
  console.log('PASS P1-11 exhausted quota allows local zero-call work; illustrated slides retain image guard')

  const layouts = ['cover', 'agenda', 'comparison', 'metrics', 'process', 'text_image', 'summary']
  const slides = layouts.map((layout, i) => ({ id: 'slide-' + layout, title: '版式 ' + layout, layout,
    bullets: Array.from({ length: 8 }, (_, j) => `${layout}-审核要点-${j + 1}`), speaker_note: '备注' }))
  state.works.set('all-layouts', work('all-layouts', 'slides', { title: '七类完整要点', content: { subtitle: '审核', slides } }))
  await page.reload({ waitUntil: 'networkidle' })
  await openStudio(page)
  await page.getByRole('button', { name: '打开七类完整要点', exact: true }).click()
  await page.locator('.studio-sheet .slide-stage').waitFor()
  for (let i = 0; i < layouts.length; i++) {
    await page.locator('.slide-thumbs').getByRole('button', { name: `第 ${i + 1} 页`, exact: true }).click()
    const text = await page.locator('.slide-canvas').innerText()
    for (let j = 1; j <= 8; j++) assert.ok(text.includes(`${layouts[i]}-审核要点-${j}`), `${layouts[i]} missing bullet ${j}`)
  }
  await closeSheet(page)
  console.log('PASS P1-8 all seven layouts retain all eight reviewed bullets')

  const audio = work('audio-life', 'audio', { title: '生命周期音频', content: { has_audio: true, duration_est_sec: 1, dialogue: [] } })
  state.works.set(audio.id, audio)
  await page.route(`**/v3/studio/artifacts/${audio.id}/media`, route => route.fulfill({ status: 200, contentType: 'audio/wav', body: wav() }))
  await page.reload({ waitUntil: 'networkidle' })
  await openStudio(page)
  await page.getByRole('button', { name: '播放 生命周期音频', exact: true }).click()
  await page.locator('.mini-audio').waitFor().catch(async error => {
    console.log('AUDIO_DEBUG', JSON.stringify({ app, audio: await page.locator('audio').evaluateAll(nodes => nodes.map(el => ({ src: el.src, paused: el.paused, error: el.error?.code }))),
      toasts: await page.locator('.toast').allTextContents(), hist: await page.locator('.studio-hist-list').innerText() }))
    throw error
  })
  await page.waitForFunction(() => [...document.querySelectorAll('audio')].some(el => !el.paused))
  assert.equal(await page.evaluate(() => navigator.mediaSession.metadata?.title), '生命周期音频')
  await page.getByRole('button', { name: '打开生命周期音频', exact: true }).click()
  await page.locator('.studio-sheet[data-kind="audio"]').waitFor()
  await closeSheet(page)
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('audio')].some(el => !el.paused)), true)
  await page.route('**/auth/logout', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  await page.route('**/auth/config', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    auth_required: true, channels: ['email'], dev_otp: false, smtp_configured: false, sms_configured: false,
    password_login_enabled: true, otp_login_enabled: true, allow_self_register: false, test_accounts: [],
  }) }))
  await page.getByRole('button', { name: '账号菜单', exact: true }).click()
  await page.getByRole('menuitem', { name: '退出登录', exact: true }).click()
  await page.locator('.auth-gate').waitFor()
  await page.locator('.mini-audio').waitFor({ state: 'hidden' })
  const cleaned = await page.evaluate(() => ({ metadata: navigator.mediaSession.metadata,
    playing: [...document.querySelectorAll('audio')].some(el => !el.paused), revoked: window.__revoked }))
  assert.equal(cleaned.metadata, null)
  assert.equal(cleaned.playing, false)
  assert.ok(cleaned.revoked.some(url => url.startsWith('blob:')))
  assert.deepEqual(app.pageErrors, [])
  assert.ok(app.consoleErrors.every(text => /401|429/.test(text)), 'only injected 401/429 may log: ' + app.consoleErrors.join(' | '))
  console.log('PASS P1-10 close viewer keeps audio; logout stops audio, revokes blob and clears MediaSession')
  console.log('V122_FIXES_E2E_OK')
} finally {
  await context.close(); await browser.close(); await fixture.close()
}
