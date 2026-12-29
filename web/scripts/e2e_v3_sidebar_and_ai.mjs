// Production bundle + Chrome + isolated JWT/Uvicorn + loopback model peer.
// Covers the library sidebar pinned items and usage meter, relay setup wake-up, and library-grounded AI suggestions.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v101/screenshots')
await mkdir(shots, { recursive: true })
const suggestionRounds = [
  ['梳理《光的折射》的核心规律', '《光的折射》和《光学讲义》有何联系？', '折射定律如何预测光路变化？'],
  ['《光的折射》中最易混淆的概念是什么？', '《光学讲义》里的透镜知识怎么用？', '怎样用自己的话复述《光的折射》？'],
]
const materialPrompts = []
let suggestionRound = 0

async function peer(path, body, res) {
  const messages = body.messages ?? []
  if (!body.stream) {
    materialPrompts.push(messages.map((m) => m.content).join('\n'))
    const content = JSON.stringify(suggestionRounds[suggestionRound % suggestionRounds.length])
    suggestionRound += 1
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const raw = JSON.stringify({ t: 'text', md: '折射定律说明入射角与折射角的关系，光速在介质中变慢。' }) + '\n' +
    JSON.stringify({ t: 'meta', title: '光的折射', scope: '从折射定律理解光速变化', starters: ['全反射条件是什么？', '棱镜怎样偏折光？', '波长会改变吗？'] })
  res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: raw } }] }) + '\n\n')
  res.end('data: [DONE]\n\n')
}

async function installBridge(page, { url = '', hasToken = false, onSaved } = {}) {
  if (onSaved) await page.exposeFunction('__relaySaved', onSaved)
  await page.addInitScript(({ url, hasToken }) => {
    const config = { relayUrl: url, relayToken: '', hasRelayToken: hasToken, updateUrl: '', autoCheckUpdates: true,
      dataDir: '~/Library/Application Support/Attention/data', appVersion: '1.0.0', platform: 'darwin', arch: 'arm64', packaged: true }
    window.attentionDesktop = {
      getSettings: async () => ({ ...config }),
      saveSettings: async (patch) => {
        Object.assign(config, patch, { hasRelayToken: Boolean(config.hasRelayToken || patch.relayToken), relayToken: '' })
        await window.__relaySaved?.()
        return { ok: true, restarted: true, settings: { ...config } }
      },
      testRelay: async () => ({ ok: true, latencyMs: 18, configured: true, models: ['qwen3.8-flash'] }),
      openDataDir: async () => {},
      getUpdateState: async () => ({ phase: 'idle', currentVersion: '1.0.0' }),
      checkForUpdates: async () => ({ phase: 'idle', currentVersion: '1.0.0' }),
      downloadUpdate: async () => ({ phase: 'idle', currentVersion: '1.0.0' }),
      installAndRestart: async () => ({ ok: true }),
      onUpdateState: () => () => {},
    }
  }, { url, hasToken })
}

async function openPage(browser, base, jwt, { width = 1440, height = 960, theme = 'light' } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, locale: 'zh-CN' })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()) })
  page.on('websocket', (ws) => errors.push('unexpected WS ' + ws.url()))
  await page.addInitScript(({ jwt, theme }) => {
    localStorage.setItem('lumina_bearer_token', jwt)
    localStorage.setItem('lumina.theme', theme)
  }, { jwt, theme })
  return { context, page, errors }
}

async function assertLayout(page, label, selectors) {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(180)
  const issues = await page.evaluate((selectors) => {
    const out = []
    for (const selector of selectors) {
      for (const el of document.querySelectorAll(selector)) {
        if (!el.clientWidth || el.closest('[inert]')) continue
        if (el.scrollWidth > el.clientWidth + 1) out.push([selector, 'scrollWidth', el.scrollWidth, el.clientWidth])
      }
    }
    return out
  }, selectors)
  assert.deepEqual(issues, [], label)
  const bounds = await page.evaluate(() => {
    const meter = document.querySelector('.sidebar-usage')?.getBoundingClientRect()
    const lib = document.querySelector('.library-v8')?.getBoundingClientRect()
    const scroll = document.querySelector('.v8-scroll')?.getBoundingClientRect()
    return { meter: meter && { top: meter.top, bottom: meter.bottom, height: meter.height },
      lib: lib && { top: lib.top, bottom: lib.bottom }, scroll: scroll && { top: scroll.top, bottom: scroll.bottom }, height: innerHeight }
  })
  if (bounds.meter) {
    assert.ok(bounds.meter.height > 80 && bounds.meter.top >= 0 && bounds.meter.bottom <= bounds.height + 1, label + ' usage meter clipped ' + JSON.stringify(bounds))
    assert.ok(bounds.lib && bounds.scroll && bounds.scroll.bottom <= bounds.meter.top + 1, label + ' usage overlaps scroll ' + JSON.stringify(bounds))
  }
}

function coldManifest(resources) {
  return resources.map((name) => {
    const raw = readFileSync(join(root, 'web/dist', name.replace(/^\//, '')))
    return { file: name.replace(/^\/assets\//, ''), raw: raw.length, gzip: gzipSync(raw).length }
  })
}

await withServer(async (host) => {
  const { browser, base, token, read, issue, api } = host
  const first = await api('/v3/documents', { kind: 'note', title: '光的折射',
    markdown: '# 光的折射\n\n## 折射定律\n光从空气进入水中时传播速度改变，入射角与折射角满足折射定律。' }, 'POST', 'unified')
  await api('/v3/documents', { kind: 'note', title: '透镜成像',
    markdown: '# 透镜成像\n\n## 成像公式\n物距、像距与焦距满足凸透镜成像公式。' }, 'POST', 'unified')
  const source = await api('/v3/sources', { kind: 'article', title: '光学讲义',
    text: '# 光学讲义\n\n## 透镜\n凸透镜会聚光线，凹透镜发散光线。' }, 'POST', 'unified')
  const temp = await api('/v3/documents', { kind: 'note', title: '临时置顶', markdown: '# 临时置顶\n\n稍后删除。' }, 'POST', 'unified')
  const sourceId = source.source_id

  // ---------- Sidebar: pins, real usage meter, relay row, themes ----------
  const side = await openPage(browser, base, token, { height: 920 })
  const page = side.page
  await installBridge(page)
  await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
  await page.locator('.library-v8').waitFor()
  await page.locator('.sidebar-usage__relay.is-on').waitFor()
  const resources = await page.evaluate(() => performance.getEntriesByType('resource')
    .map((entry) => new URL(entry.name))
    .filter((url) => url.origin === location.origin && /\.(js|css)$/.test(url.pathname))
    .map((url) => url.pathname))
  assert.ok(resources.length >= 2, 'cold load should fetch production JS and CSS')
  for (const name of resources) {
    assert.doesNotMatch(name, /(Vibe|Studio|KaTeX|katex|Pdf|Vrm|three|IndexView|PromptBar|DesktopPanel|Companion)/i, 'cold learn fetched lazy chunk ' + name)
  }
  const loadedText = await page.evaluate(async () => {
    const urls = performance.getEntriesByType('resource').map((r) => r.name).filter((p) => /\.(js|css)$/.test(p))
    return (await Promise.all(urls.map(async (url) => (await fetch(url)).text()))).join('\n')
  })
  assert.doesNotMatch(loadedText, /prompt-bar__|vibe-workspace|vibe-scope|katex-display/)
  console.log('COLD_START_MANIFEST ' + JSON.stringify(coldManifest(resources)))

  const noteRow = page.locator('.v8-notes .tree-row').filter({ hasText: '光的折射' }).first()
  await noteRow.hover()
  await noteRow.getByRole('button', { name: '置顶 光的折射', exact: true }).click()
  await page.locator('.v8-pinned-open').filter({ hasText: '光的折射' }).waitFor()
  const sourceRow = page.locator('.v8-sources .tree-row').filter({ hasText: '光学讲义' }).first()
  await sourceRow.hover()
  await sourceRow.getByRole('button', { name: '置顶 光学讲义', exact: true }).click()
  await page.locator('.v8-pinned-open').filter({ hasText: '光学讲义' }).waitFor()
  const tempRow = page.locator('.v8-notes .tree-row').filter({ hasText: '临时置顶' }).first()
  await tempRow.hover()
  await tempRow.getByRole('button', { name: '置顶 临时置顶', exact: true }).click()
  await page.locator('.v8-pinned-open').filter({ hasText: '临时置顶' }).waitFor()
  let pinned = await page.evaluate(() => JSON.parse(localStorage.getItem('lumina:pinned:unified') ?? '[]'))
  assert.deepEqual(new Set(pinned.map((item) => item.kind + ':' + item.id)),
    new Set(['note:' + first.id, 'note:' + temp.id, 'source:' + sourceId]))

  const deleted = await fetch(base + '/v3/documents/' + temp.id + '?base_rev=1', {
    method: 'DELETE', headers: { Authorization: 'Bearer ' + token } })
  assert.equal(deleted.status, 204)
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.sidebar-usage__relay.is-on').waitFor()
  await page.waitForFunction((id) => {
    const items = JSON.parse(localStorage.getItem('lumina:pinned:unified') ?? '[]')
    return items.length === 2 && !items.some((item) => item.id === id)
  }, temp.id)
  assert.equal(await page.locator('.v8-pinned-open').filter({ hasText: '临时置顶' }).count(), 0)
  assert.equal(await page.locator('.v8-pinned-open').count(), 2)

  const seeded = await read('/v3/vibe/suggestions')
  assert.equal(seeded.source, 'ai')
  assert.equal(seeded.empty_library, false)
  assert.deepEqual(seeded.items, suggestionRounds[0])
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.sidebar-usage__relay.is-on').waitFor()
  const ent = await read('/v3/entitlements')
  assert.ok(ent.ai_used >= 1)
  await page.locator('.sidebar-usage').getByText(`${ent.ai_used} / ${ent.ai_limit} 次`).waitFor()
  assert.match(await page.locator('.sidebar-usage__relay').innerText(), /百炼中转已连 · 8 模型/)

  await page.locator('.sidebar-usage__relay').click()
  const dialog = page.getByRole('dialog', { name: '桌面设置与更新' })
  await dialog.waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  await page.mouse.move(1, 1)
  await assertLayout(page, 'sidebar-light', ['.library-v8', '.v8-scroll', '.v8-pinned', '.v8-pinned-row', '.sidebar-usage', '.sidebar-usage__relay'])
  await page.screenshot({ path: join(shots, 'sidebar-v8-light.png'), animations: 'disabled' })
  await page.locator('[data-theme-toggle][aria-label="切换到深色"]').click()
  await page.locator('html[data-theme=dark]').waitFor()
  await page.mouse.move(1, 1)
  await assertLayout(page, 'sidebar-dark', ['.library-v8', '.v8-scroll', '.v8-pinned', '.v8-pinned-row', '.sidebar-usage', '.sidebar-usage__relay'])
  await page.screenshot({ path: join(shots, 'sidebar-v8-dark.png'), animations: 'disabled' })
  assert.deepEqual(side.errors, [])
  console.log('PASS sidebar-v8 light/dark pins, ghost cleanup, real usage meter, relay row opens desktop settings')
  await side.context.close()

  // ---------- Empty library + unconfigured relay -> save wakes 8 models without reload ----------
  const empty = await openPage(browser, base, issue('empty-user'), { height: 960 })
  const emptyPage = empty.page
  let relaySaved = false
  let capHits = 0
  await installBridge(emptyPage, { url: '', hasToken: false, onSaved: () => { relaySaved = true } })
  await emptyPage.route('**/v3/ai/capabilities', async (route) => {
    capHits += 1
    if (!relaySaved) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        configured: false, provider: 'local', chat_model: null, chat_models: [], vision_enabled: false,
        tts_enabled: false, embedding_enabled: false }) })
    }
    return route.continue()
  })
  await emptyPage.goto(base + '/#/index', { waitUntil: 'networkidle' })
  await emptyPage.locator('.vibe-suggest-empty').waitFor()
  assert.equal(await emptyPage.locator('.vibe-pill').count(), 0)
  assert.doesNotMatch(await emptyPage.locator('body').innerText(), /飞机|冬天呼出|梯度下降到底/)
  await emptyPage.locator('.prompt-bar__pick').getByText('本地提炼').waitFor()
  await emptyPage.locator('.prompt-bar__pick[aria-label="选择模型"]').click()
  const emptyOptions = emptyPage.locator('.prompt-bar__menu [role=option]')
  await emptyOptions.first().waitFor()
  assert.equal(await emptyOptions.count(), 2)
  const emptyMenu = await emptyPage.locator('.prompt-bar__menu').innerText()
  assert.match(emptyMenu, /本地提炼/)
  assert.match(emptyMenu, /连接 AI 中转服务/)
  assert.match(emptyMenu, /Mac mini 中转地址与口令/)
  await emptyPage.locator('.vibe-suggest-empty').evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await emptyPage.waitForTimeout(250)
  const emptyMenuBox = await emptyPage.locator('.prompt-bar__menu').boundingBox()
  const emptyGuideBox = await emptyPage.locator('.vibe-suggest-empty').boundingBox()
  assert.ok(emptyMenuBox && emptyMenuBox.y >= 0 && emptyMenuBox.y + emptyMenuBox.height <= 960, 'empty model menu clipped')
  assert.ok(emptyGuideBox && emptyGuideBox.y >= 0 && emptyGuideBox.y + emptyGuideBox.height <= 960, 'empty guide clipped')
  assert.ok(emptyGuideBox.y >= emptyMenuBox.y + emptyMenuBox.height + 8, 'empty guide overlapped by model menu')
  await assertLayout(emptyPage, 'index-empty', ['.index-page', '.index-wrap', '.prompt-bar__menu', '.vibe-suggest-empty'])
  await emptyPage.screenshot({ path: join(shots, 'index-empty-and-relay.png'), animations: 'disabled' })

  const capReady = emptyPage.waitForResponse((res) => res.url().endsWith('/v3/ai/capabilities') && res.status() === 200)
  await emptyOptions.filter({ hasText: '连接 AI 中转服务' }).click()
  const desk = emptyPage.getByRole('dialog', { name: '桌面设置与更新' })
  await desk.waitFor()
  await emptyPage.evaluate(() => { window.__noReloadMarker = 'kept' })
  await desk.getByLabel('中转服务器地址').fill('https://relay.example.org')
  await desk.getByLabel('访问口令').fill('controlled-token')
  await desk.getByRole('button', { name: '保存设置', exact: true }).click()
  await desk.getByText(/设置已保存/).waitFor()
  await capReady
  assert.equal(await emptyPage.evaluate(() => window.__noReloadMarker), 'kept')
  await emptyPage.keyboard.press('Escape')
  await desk.waitFor({ state: 'hidden' })
  await emptyPage.locator('.prompt-bar__pick').getByText('qwen3.8-flash').waitFor()
  assert.ok(capHits >= 2)
  await emptyPage.locator('.prompt-bar__pick[aria-label="选择模型"]').click()
  const loadedOptions = emptyPage.locator('.prompt-bar__menu [role=option]')
  await loadedOptions.first().waitFor()
  const loadedNames = await loadedOptions.evaluateAll((nodes) => nodes.map((node) => node.querySelector('.prompt-bar__row-name')?.textContent ?? ''))
  assert.equal(loadedNames.length, 9)
  assert.deepEqual(loadedNames.slice(0, 8), ['qwen3.8-flash', 'qwen4-max', 'qwen3.8-max', 'qwen3.7-plus', 'deepseek-v4-pro', 'deepseek-v4.1-flash', 'glm-5.4', 'auto'])
  assert.equal(loadedNames[8], '本地提炼')
  assert.ok(!loadedNames.includes('连接 AI 中转服务'))
  assert.deepEqual(empty.errors, [])
  console.log('PASS empty library guide, relay setup menu, desktop save wakes 8 models without reload')
  await empty.context.close()

  // ---------- Library-grounded AI suggestions + 8-model dropdown ----------
  const lib = await openPage(browser, base, token, { height: 1000 })
  const libPage = lib.page
  await libPage.goto(base + '/#/index', { waitUntil: 'networkidle' })
  const pills = libPage.locator('.vibe-suggestions .vibe-pill')
  await pills.first().waitFor()
  assert.deepEqual(await pills.allInnerTexts(), suggestionRounds[0])
  assert.ok(materialPrompts.some((prompt) => prompt.includes('光的折射') && prompt.includes('光学讲义')), 'AI prompt must include user library')
  assert.ok(!materialPrompts.some((prompt) => /sk-sp-/.test(prompt)), 'API key must not enter suggestion prompt')
  const apiSug = await read('/v3/vibe/suggestions')
  assert.deepEqual(apiSug, { items: suggestionRounds[0], empty_library: false, source: 'ai', basis_count: 3 })

  await libPage.locator('.prompt-bar__pick').getByText('qwen3.8-flash').waitFor()
  await libPage.locator('.prompt-bar__pick[aria-label="选择模型"]').click()
  const libOptions = libPage.locator('.prompt-bar__menu [role=option]')
  await libOptions.first().waitFor()
  const cloudNames = await libOptions.evaluateAll((nodes) => nodes.map((node) => node.querySelector('.prompt-bar__row-name')?.textContent ?? ''))
  assert.equal(cloudNames.filter((name) => name !== '本地提炼').length, 8)
  assert.ok(cloudNames.includes('本地提炼'))
  await libPage.locator('.vibe-suggestions').evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await libPage.waitForTimeout(260)
  const libMenuBox = await libPage.locator('.prompt-bar__menu').boundingBox()
  const libSuggestionsBox = await libPage.locator('.vibe-suggestions').boundingBox()
  assert.ok(libMenuBox && libMenuBox.y >= 0 && libMenuBox.y + libMenuBox.height <= 1000, 'model menu clipped')
  assert.ok(libSuggestionsBox && libSuggestionsBox.y >= 0 && libSuggestionsBox.y + libSuggestionsBox.height <= 1000, 'suggestions clipped')
  assert.ok(libSuggestionsBox.y >= libMenuBox.y + libMenuBox.height + 8, 'suggestions overlapped by model menu')
  await assertLayout(libPage, 'index-library', ['.index-page', '.index-wrap', '.prompt-bar__menu', '.vibe-suggestions', '.vibe-suggestions-head'])
  await libPage.screenshot({ path: join(shots, 'index-library-suggestions.png'), animations: 'disabled' })

  const refreshRes = libPage.waitForResponse((res) => res.url().includes('/v3/vibe/suggestions') && res.url().includes('refresh=1'))
  await libPage.locator('.vibe-refresh').click()
  await refreshRes
  await libPage.waitForFunction((want) => {
    const got = [...document.querySelectorAll('.vibe-suggestions .vibe-pill')].map((node) => node.textContent)
    return got.join('\u0000') === want.join('\u0000')
  }, suggestionRounds[1])
  assert.deepEqual(await pills.allInnerTexts(), suggestionRounds[1])

  const createdTopic = libPage.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/v3/vibe/topics'))
  const asked = libPage.waitForResponse((res) => res.url().includes('/v3/vibe/topics/') && res.url().endsWith('/ask'))
  await pills.first().click()
  const createdRes = await createdTopic
  assert.equal(createdRes.request().postDataJSON().question, suggestionRounds[1][0])
  await asked
  await libPage.locator('.vibe-qa .vibe-prose').filter({ hasText: '折射定律' }).waitFor()
  assert.ok(libPage.url().includes('#/index?topic='))
  assert.deepEqual(lib.errors, [])
  console.log('PASS library-grounded AI suggestions, refresh batch, click-to-ask, 8 cloud models + local')
  await lib.context.close()
}, peer, { chatModel: 'qwen3.8-flash', tokenPlan: true })
