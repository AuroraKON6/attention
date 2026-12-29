// Production bundle + real Chrome + isolated JWT/Uvicorn.
// Verifies the shared WarmTooltip format bar beside #添加标签 and the VoicePill in AskPanel.
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v101/screenshots')
await mkdir(shots, { recursive: true })
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const FORBIDDEN = /(VoicePill|AskPanel|ogl|Studio|KaTeX|katex|PdfReader|VrmStage|CompanionMode|SignalOrb|CrystalizedBall|Strands|IndexView|NoteEditor)/i

async function openPage(browser, base, token, { width = 1440, height = 960, theme = 'light' } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, locale: 'zh-CN' })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const errors = []
  const sockets = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()) })
  page.on('websocket', (ws) => sockets.push(ws.url()))
  await page.addInitScript(({ token, theme }) => {
    localStorage.setItem('lumina_bearer_token', token)
    localStorage.setItem('lumina.theme', theme)
    const raf = window.requestAnimationFrame.bind(window)
    const caf = window.cancelAnimationFrame.bind(window)
    const live = new Set()
    window.__rafLive = live
    window.requestAnimationFrame = (cb) => {
      let id = 0
      id = raf((t) => {
        live.delete(id)
        cb(t)
      })
      live.add(id)
      return id
    }
    window.cancelAnimationFrame = (id) => {
      live.delete(id)
      caf(id)
    }
    class FakeRecognition {
      constructor() {
        this.lang = ''
        this.continuous = false
        this.interimResults = false
        this.active = false
      }
      start() {
        this.active = true
        setTimeout(() => {
          if (!this.active) return
          this.onstart?.()
          setTimeout(() => {
            if (!this.active) return
            this.onresult?.({ results: [[{ transcript: '这是口述测试内容' }]] })
          }, 50)
        }, 30)
      }
      stop() {
        if (!this.active) return
        this.active = false
        setTimeout(() => this.onend?.(), 80)
      }
      abort() {
        this.active = false
        setTimeout(() => this.onend?.(), 10)
      }
    }
    window.SpeechRecognition = FakeRecognition
    window.webkitSpeechRecognition = FakeRecognition
  }, { token, theme })
  return { context, page, errors, sockets }
}

async function selectEditorText(page, needle) {
  const ok = await page.locator('.cm-content').evaluate((content, text) => {
    content.focus()
    for (const line of content.querySelectorAll('.cm-line')) {
      if (!line.textContent?.includes(text)) continue
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        const i = node.data.indexOf(text)
        if (i < 0) continue
        const range = document.createRange()
        range.setStart(node, i)
        range.setEnd(node, i + text.length)
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
        return true
      }
    }
    return false
  }, needle)
  assert.ok(ok, 'editor text to select: ' + needle)
  await wait(120)
}

async function coldManifest(page) {
  return page.evaluate(() => performance.getEntriesByType('resource')
    .map((entry) => new URL(entry.name))
    .filter((url) => url.origin === location.origin && /\.(js|css)$/.test(url.pathname))
    .map((url) => url.pathname))
}

await withServer(async (host) => {
  const { browser, base, token, read, api } = host
  const markdown = ['第一行测试', '', '第二行测试', '', '第三行测试', '', '第四行链接测试'].join('\n')
  const note = await api('/v3/documents', { kind: 'note', title: '格式与口述测试', markdown, tags: [] }, 'POST', 'unified')
  const docId = note.id

  // ---------- 1. Light theme: cold manifest, format bar, shared tooltip ----------
  const light = await openPage(browser, base, token, { theme: 'light' })
  const { page, errors, sockets } = light
  await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
  await page.locator('.note-pane').waitFor()
  await page.waitForLoadState('networkidle')
  const assets = await coldManifest(page)
  assert.ok(assets.some((p) => /\/assets\/index-.*\.js$/.test(p)), 'cold entry script')
  for (const name of assets) assert.doesNotMatch(name, FORBIDDEN, 'cold #/learn fetched lazy chunk ' + name)
  const manifest = []
  let coldJsText = ''
  let coldCssText = ''
  for (const path of assets) {
    const raw = await readFile(join(root, 'web/dist', path.replace(/^\//, '')))
    manifest.push({ file: path.replace(/^\/assets\//, ''), raw: raw.length, gzip: gzipSync(raw).length })
    if (path.endsWith('.js')) coldJsText += raw.toString('utf8')
    else coldCssText += raw.toString('utf8')
  }
  assert.doesNotMatch(coldJsText, /voice-pill__|VoicePill|ask-panel/, 'cold entry JS must not carry VoicePill/AskPanel')
  assert.doesNotMatch(coldCssText, /voice-pill__/, 'cold entry CSS must not carry VoicePill styles')
  assert.equal(sockets.length, 0, 'cold #/learn must not open a WebSocket')
  console.log('COLD_START_MANIFEST ' + JSON.stringify(manifest))

  await page.goto(base + '/#/learn?doc=' + docId, { waitUntil: 'networkidle' })
  await page.locator('.cm-content').waitFor()
  await page.locator('.note-format-bar').waitFor()
  await page.evaluate(() => document.fonts.ready)
  const bar = await page.evaluate(() => {
    const row = document.querySelector('.note-meta-row').getBoundingClientRect()
    const tag = document.querySelector('.tag-add').getBoundingClientRect()
    const barEl = document.querySelector('.note-format-bar').getBoundingClientRect()
    const buttons = [...document.querySelectorAll('.note-format-btn')]
    return {
      row: { left: row.left, right: row.right, top: row.top, bottom: row.bottom },
      tag: { left: tag.left, right: tag.right, top: tag.top, bottom: tag.bottom },
      bar: { left: barEl.left, right: barEl.right, top: barEl.top, bottom: barEl.bottom },
      labels: buttons.map((b) => b.getAttribute('aria-label')),
      toolbar: document.querySelector('.note-format-bar').getAttribute('aria-label'),
      sameLine: barEl.top < tag.bottom && barEl.bottom > tag.top,
    }
  })
  assert.equal(bar.toolbar, '快捷格式')
  assert.deepEqual(bar.labels, ['加粗', '斜体', '标题', '行内代码', '数学公式', '双链笔记', '无序列表', '引用'])
  assert.ok(bar.sameLine, 'format toolbar must sit on the same row as #添加标签 ' + JSON.stringify(bar))
  assert.ok(bar.bar.left >= bar.tag.right - 2, 'format toolbar sits to the right of #添加标签')
  assert.ok(bar.bar.right <= bar.row.right + 1 && bar.bar.right >= bar.row.right - 12, 'format toolbar right-aligns in the tag row')

  const boldBtn = page.getByRole('button', { name: '加粗', exact: true })
  await boldBtn.hover()
  await page.locator('.warm-tooltip[data-open="true"]').waitFor()
  const tipA = await page.evaluate(() => {
    const tips = document.querySelectorAll('.warm-tooltip')
    const tip = document.querySelector('.warm-tooltip')
    const r = tip.getBoundingClientRect()
    const btn = [...document.querySelectorAll('.note-format-btn')].find((b) => b.getAttribute('aria-label') === '加粗')
    const br = btn.getBoundingClientRect()
    return {
      count: tips.length, id: tip.id, text: tip.querySelector('.warm-tooltip__pane.is-cur .warm-tooltip__text')?.textContent,
      kbd: tip.querySelector('.warm-tooltip__kbd')?.textContent,
      arrow: Boolean(tip.querySelector('.warm-tooltip__arrow')),
      side: tip.dataset.side, opacity: Number(getComputedStyle(tip).opacity),
      rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
      btn: { cx: br.left + br.width / 2, top: br.top },
      described: btn.getAttribute('aria-describedby'),
      portal: tip.parentElement === document.body,
      transform: tip.style.transform,
    }
  })
  assert.equal(tipA.count, 1, 'exactly one shared portal bubble')
  assert.equal(tipA.text, '加粗')
  assert.equal(tipA.kbd, '⌘B')
  assert.ok(tipA.arrow && tipA.portal)
  assert.equal(tipA.side, 'top')
  assert.ok(tipA.opacity > 0.9)
  assert.equal(tipA.described, tipA.id, 'aria-describedby points at the tooltip')
  assert.ok(tipA.rect.left >= 0 && tipA.rect.right <= 1440 && tipA.rect.top >= 0, 'tooltip on screen')
  assert.ok(tipA.rect.bottom <= tipA.btn.top + 1, 'tooltip above the trigger')

  const italicBtn = page.getByRole('button', { name: '斜体', exact: true })
  const t0 = Date.now()
  await italicBtn.hover()
  await page.waitForFunction(() => document.querySelector('.warm-tooltip__pane.is-cur .warm-tooltip__text')?.textContent === '斜体')
  const warmMs = Date.now() - t0
  assert.ok(warmMs < 280, 'warm hand-off must skip the cold delay, took ' + warmMs + 'ms')
  await wait(420)
  const tipB = await page.evaluate(() => {
    const tips = document.querySelectorAll('.warm-tooltip')
    const tip = document.querySelector('.warm-tooltip')
    const r = tip.getBoundingClientRect()
    const btn = [...document.querySelectorAll('.note-format-btn')].find((b) => b.getAttribute('aria-label') === '斜体')
    const br = btn.getBoundingClientRect()
    return {
      count: tips.length, text: tip.querySelector('.warm-tooltip__pane.is-cur .warm-tooltip__text')?.textContent,
      kbd: tip.querySelector('.warm-tooltip__kbd')?.textContent,
      rect: { left: r.left, right: r.right, top: r.top },
      center: r.left + r.width / 2, btnCenter: br.left + br.width / 2,
      transform: tip.style.transform, open: tip.dataset.open,
    }
  })
  assert.equal(tipB.count, 1)
  assert.equal(tipB.text, '斜体')
  assert.equal(tipB.kbd, '⌘I')
  assert.equal(tipB.open, 'true')
  assert.ok(Math.abs(tipB.center - tipB.btnCenter) < 4, 'bubble travelled to the italic anchor')
  assert.notEqual(tipB.transform, tipA.transform, 'bubble transform moved with the spring')
  assert.ok(tipB.rect.left >= 0 && tipB.rect.right <= 1440 && tipB.rect.top >= 0)

  const wikiBtn = page.getByRole('button', { name: '双链笔记', exact: true })
  await wikiBtn.hover()
  await page.waitForFunction(() => document.querySelector('.warm-tooltip__pane.is-cur .warm-tooltip__text')?.textContent === '双链笔记')
  await wait(420)
  const tipC = await page.evaluate(() => {
    const tips = document.querySelectorAll('.warm-tooltip')
    const tip = document.querySelector('.warm-tooltip')
    const r = tip.getBoundingClientRect()
    const btn = [...document.querySelectorAll('.note-format-btn')].find((b) => b.getAttribute('aria-label') === '双链笔记')
    const br = btn.getBoundingClientRect()
    return {
      count: tips.length, kbd: tip.querySelector('.warm-tooltip__kbd')?.textContent,
      rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
      center: r.left + r.width / 2, btnCenter: br.left + br.width / 2,
      vw: innerWidth, vh: innerHeight,
    }
  })
  assert.equal(tipC.count, 1, 'still one shared bubble after sliding twice')
  assert.equal(tipC.kbd, '[[')
  assert.ok(Math.abs(tipC.center - tipC.btnCenter) < 4)
  assert.ok(tipC.rect.left >= 0 && tipC.rect.right <= tipC.vw && tipC.rect.top >= 0 && tipC.rect.bottom <= tipC.vh)
  console.log('WARM_TOOLTIP warm hand-off', warmMs + 'ms', 'travel settled, 1 shared bubble, no clipping')

  await boldBtn.hover()
  await page.waitForFunction(() => document.querySelector('.warm-tooltip__pane.is-cur .warm-tooltip__text')?.textContent === '加粗')
  await wait(420)
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: join(shots, 'editor-warm-tooltip-light.png'), animations: 'disabled', caret: 'hide' })
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('.warm-tooltip[data-open="true"]'))

  // ---------- 2. Formatting buttons edit real CodeMirror markdown and keep focus ----------
  const patchFor = (action) => Promise.all([
    page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname.endsWith('/v3/documents/' + docId)),
    action(),
  ]).then(async ([res]) => {
    assert.equal(res.status(), 200)
    await page.locator('.save-state.is-saved').waitFor()
    return (await res.json()).markdown ?? (await read('/v3/documents/' + docId)).markdown
  })
  const clickFormat = async (label) => {
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname.endsWith('/v3/documents/' + docId)),
      page.getByRole('button', { name: label, exact: true }).click(),
    ])
    assert.equal(res.status(), 200)
    const focused = await page.evaluate(() => Boolean(document.activeElement?.closest('.cm-content')))
    assert.ok(focused, label + ' must keep focus in the editor')
    await page.locator('.save-state.is-saved').waitFor()
    return (await res.json()).markdown ?? (await read('/v3/documents/' + docId)).markdown
  }

  await selectEditorText(page, '第一行测试')
  let text = await clickFormat('加粗')
  assert.ok(text.includes('**第一行测试**'), 'bold wraps selection: ' + text)

  await page.locator('.cm-line').filter({ hasText: '第二行测试' }).click()
  text = await clickFormat('标题')
  assert.ok(text.includes('## 第二行测试'), 'heading toggles ## prefix: ' + text)

  await selectEditorText(page, '第三行测试')
  text = await clickFormat('数学公式')
  assert.ok(text.includes('$第三行测试$'), 'math wraps selection: ' + text)

  await selectEditorText(page, '第四行链接测试')
  const [wikiRes] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname.endsWith('/v3/documents/' + docId)),
    page.getByRole('button', { name: '双链笔记', exact: true }).click(),
  ])
  assert.equal(wikiRes.status(), 200)
  await page.locator('.cm-tooltip-autocomplete').waitFor()
  text = (await wikiRes.json()).markdown ?? (await read('/v3/documents/' + docId)).markdown
  assert.ok(text.includes('[[第四行链接测试]]'), 'wiki wraps selection and triggers completion: ' + text)
  await page.keyboard.press('Escape')
  console.log('FORMAT_ACTIONS bold/heading/math/wiki changed real markdown and kept focus')

  // ---------- 3. VoicePill inside AskPanel ----------
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
  await page.locator('.ask-panel').waitFor()
  await page.locator('.voice-pill').waitFor()
  assert.equal(await page.locator('.voice-pill').getAttribute('data-recording'), 'false')
  assert.match(await page.locator('.voice-tools__hint').innerText(), /点击或按住口述/)
  const rafBaseline = await page.evaluate(() => window.__rafLive.size)
  const pill = page.locator('.voice-pill__button')
  await pill.click()
  await page.locator('.voice-pill[data-recording="true"]').waitFor()
  await page.waitForFunction(() => document.querySelector('.ask-panel textarea')?.value === '这是口述测试内容')
  await wait(260)
  const cap = await page.evaluate(() => {
    const panel = document.querySelector('.ask-panel').getBoundingClientRect()
    const row = document.querySelector('.ask-panel .voice-tools').getBoundingClientRect()
    const pillEl = document.querySelector('.voice-pill').getBoundingClientRect()
    const capsule = document.querySelector('.voice-pill__capsule').getBoundingClientRect()
    const style = getComputedStyle(document.querySelector('.voice-pill__capsule'))
    return {
      panel: { left: panel.left, right: panel.right, top: panel.top, bottom: panel.bottom },
      row: { left: row.left, right: row.right },
      pill: { left: pillEl.left, right: pillEl.right, top: pillEl.top, bottom: pillEl.bottom },
      capsule: { left: capsule.left, right: capsule.right, top: capsule.top, bottom: capsule.bottom, width: capsule.width, height: capsule.height },
      opacity: Number(style.opacity), visibility: style.visibility,
      scroll: document.querySelector('.ask-panel').scrollWidth - document.querySelector('.ask-panel').clientWidth,
    }
  })
  assert.ok(cap.opacity > 0.9 && cap.visibility === 'visible', 'capsule expanded')
  assert.ok(cap.capsule.right <= cap.pill.left - 2, 'capsule expands to the left of the pill')
  assert.ok(cap.capsule.left >= cap.panel.left + 4 && cap.capsule.left >= 0, 'capsule is not clipped by the drawer edge')
  assert.ok(cap.capsule.right <= cap.panel.right - 4 && cap.capsule.width >= 150 && cap.capsule.height >= 34)
  assert.ok(cap.scroll <= 1, 'drawer has no horizontal overflow')
  assert.ok(Math.abs((cap.capsule.top + cap.capsule.bottom) / 2 - (cap.pill.top + cap.pill.bottom) / 2) < 2)

  const wave = await page.evaluate(() => {
    const c = document.querySelector('.voice-pill__wave')
    const ctx = c.getContext('2d')
    const { width, height } = c
    const data = ctx.getImageData(0, 0, width, height).data
    let lit = 0
    const colors = new Set()
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 12) {
        lit++
        if (colors.size < 64) colors.add(((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3))
      }
    }
    return { w: width, h: height, lit, ratio: +(lit / (width * height)).toFixed(3), colors: colors.size }
  })
  assert.ok(wave.w > 60 && wave.h > 20 && wave.lit > 60 && wave.ratio > 0.02 && wave.colors >= 1, 'waveform painted ' + JSON.stringify(wave))

  const clockA = await page.locator('.voice-pill__time').textContent()
  await page.waitForFunction((prev) => document.querySelector('.voice-pill__time')?.textContent !== prev, clockA)
  const clockB = await page.locator('.voice-pill__time').textContent()
  assert.match(clockA, /^\d+:\d{2}$/)
  assert.notEqual(clockB, clockA, 'timer advances while listening')
  const liveDuring = await page.evaluate(() => window.__rafLive.size)
  assert.ok(liveDuring > rafBaseline, 'waveform RAF active while listening')
  console.log('VOICE_PILL painted', JSON.stringify(wave), 'clock', clockA, '→', clockB, 'capsule', Math.round(cap.capsule.width) + 'x' + Math.round(cap.capsule.height))
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: join(shots, 'ask-voice-pill-listening-light.png'), animations: 'disabled', caret: 'hide' })

  // Slide left to cancel: draft is cleared and the capsule collapses.
  const box = await pill.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 - 96, box.y + box.height / 2, { steps: 10 })
  await page.locator('.voice-pill[data-armed="true"]').waitFor()
  assert.match(await page.locator('.voice-pill__cancel').innerText(), /松开取消/)
  await page.mouse.up()
  await page.locator('.voice-pill[data-recording="false"]').waitFor()
  await page.waitForFunction(() => document.querySelector('.ask-panel textarea')?.value === '')
  assert.ok(await page.locator('.ask-panel').isVisible(), 'cancel keeps the drawer open')
  await wait(400)
  assert.equal(await page.locator('.voice-pill__capsule').evaluate((el) => getComputedStyle(el).visibility), 'hidden')
  const rafAfterCancel = await page.evaluate(() => window.__rafLive.size)
  assert.ok(rafAfterCancel <= rafBaseline, `waveform RAF stopped after cancel: ${rafAfterCancel} vs ${rafBaseline}`)
  console.log('VOICE_CANCEL draft cleared, capsule collapsed, RAF', rafAfterCancel)

  // Tap to start again, tap to stop: transcript stays for sending.
  await pill.click()
  await page.locator('.voice-pill[data-recording="true"]').waitFor()
  await page.waitForFunction(() => document.querySelector('.ask-panel textarea')?.value === '这是口述测试内容')
  await pill.click()
  await page.locator('.voice-pill[data-recording="false"]').waitFor()
  assert.equal(await page.locator('.ask-panel textarea').inputValue(), '这是口述测试内容', 'tap stop keeps transcript')
  assert.match(await page.locator('.voice-tools__hint').innerText(), /已录 \d+ 秒/)
  await page.locator('.voice-tools__clear').click()
  assert.equal(await page.locator('.ask-panel textarea').inputValue(), '')
  console.log('VOICE_TAP stop kept transcript; clear button reset draft')

  // Esc stops recording (without closing the drawer) and keeps the transcript.
  await pill.click()
  await page.locator('.voice-pill[data-recording="true"]').waitFor()
  await page.waitForFunction(() => document.querySelector('.ask-panel textarea')?.value === '这是口述测试内容')
  await page.keyboard.press('Escape')
  await page.locator('.voice-pill[data-recording="false"]').waitFor()
  assert.ok(await page.locator('.ask-panel').isVisible(), 'Esc stops VoicePill before the drawer')
  assert.equal(await page.locator('.ask-panel textarea').inputValue(), '这是口述测试内容')

  // Unmount while recording: audio + RAF are released.
  await pill.click()
  await page.locator('.voice-pill[data-recording="true"]').waitFor()
  await wait(220)
  assert.ok(await page.evaluate(() => window.__rafLive.size) > rafBaseline)
  await page.getByRole('button', { name: '收起导师' }).click()
  await page.locator('.ask-panel').waitFor({ state: 'detached' })
  await wait(450)
  const rafAfterUnmount = await page.evaluate(() => window.__rafLive.size)
  assert.equal(rafAfterUnmount, 0, 'all VoicePill RAF callbacks released after unmount')
  console.log('VOICE_UNMOUNT RAF', rafAfterUnmount)
  assert.deepEqual(errors, [], 'light page console/page errors')
  await light.context.close()

  // ---------- 3b. VoicePill mic init failure releases tracks/context and never leaks RAF ----------
  const runMicFailure = async (mode) => {
    const failure = await openPage(browser, base, token, { theme: 'light' })
    const fp = failure.page
    await fp.addInitScript((scenario) => {
      window.__micStops = 0
      window.__micCtxClosed = 0
      window.__micTracks = [
        { stopped: 0, stop() { this.stopped += 1; window.__micStops += 1 } },
        { stopped: 0, stop() { this.stopped += 1; window.__micStops += 1 } },
      ]
      const stream = { getTracks: () => window.__micTracks }
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: async () => stream },
      })
      if (scenario === 'context') {
        window.AudioContext = class { constructor() { throw new Error('mock_audio_context_failure') } }
      } else {
        window.AudioContext = class {
          constructor() { this.state = 'running' }
          resume() { return Promise.resolve() }
          createMediaStreamSource() {
            if (scenario === 'source') throw new Error('mock_media_source_failure')
            return {
              connect() { if (scenario === 'connect') throw new Error('mock_connect_failure') },
              disconnect() {},
            }
          }
          createAnalyser() {
            if (scenario === 'analyser') throw new Error('mock_analyser_failure')
            return { fftSize: 0, smoothingTimeConstant: 0, disconnect() {}, getByteTimeDomainData() {} }
          }
          close() { window.__micCtxClosed += 1; this.state = 'closed'; return Promise.resolve() }
        }
      }
    }, mode)
    await fp.goto(base + '/#/learn?doc=' + docId, { waitUntil: 'networkidle' })
    await fp.locator('.cm-content').waitFor()
    await fp.getByRole('button', { name: 'AI 助手', exact: true }).click()
    await fp.locator('.ask-panel').waitFor()
    await fp.locator('.voice-pill__button').click()
    await fp.locator('.voice-pill[data-recording="true"]').waitFor()
    await fp.waitForFunction(() => window.__micStops === 2)
    await wait(160)
    assert.ok(await fp.evaluate(() => window.__rafLive.size) > 0, mode + ' waveform RAF active while listening')
    await fp.getByRole('button', { name: '收起导师' }).click()
    await fp.locator('.ask-panel').waitFor({ state: 'detached' })
    await wait(450)
    const result = await fp.evaluate(() => ({
      stops: window.__micStops,
      tracks: window.__micTracks.map((track) => track.stopped),
      ctxClosed: window.__micCtxClosed,
      raf: window.__rafLive.size,
    }))
    assert.equal(result.stops, 2, mode + ' every mic track stop() must run: ' + JSON.stringify(result))
    assert.deepEqual(result.tracks, [1, 1], mode + ' each track stopped once')
    if (mode !== 'context') assert.equal(result.ctxClosed, 1, 'owned AudioContext must close on ' + mode + ' failure')
    assert.equal(result.raf, 0, mode + ' RAF must return to zero')
    assert.deepEqual(failure.errors, [], mode + ' mic init failure must not throw uncaught errors')
    await failure.context.close()
    console.log('VOICE_MIC_FAILURE', mode, JSON.stringify(result))
  }
  await runMicFailure('context')
  await runMicFailure('source')
  await runMicFailure('analyser')
  await runMicFailure('connect')

  // Cancel (unmount or tap stop) while getUserMedia is still pending: late-resolved tracks must still be stopped.
  const runMicCancel = async (trigger) => {
    const failure = await openPage(browser, base, token, { theme: 'light' })
    const fp = failure.page
    await fp.addInitScript(() => {
      window.__micStops = 0
      window.__micTracks = [
        { stopped: 0, stop() { this.stopped += 1; window.__micStops += 1 } },
        { stopped: 0, stop() { this.stopped += 1; window.__micStops += 1 } },
      ]
      const stream = { getTracks: () => window.__micTracks }
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: () => new Promise((resolve) => { window.__resolveMic = () => resolve(stream) }) },
      })
    })
    await fp.goto(base + '/#/learn?doc=' + docId, { waitUntil: 'networkidle' })
    await fp.locator('.cm-content').waitFor()
    await fp.getByRole('button', { name: 'AI 助手', exact: true }).click()
    await fp.locator('.ask-panel').waitFor()
    await fp.locator('.voice-pill__button').click()
    await fp.locator('.voice-pill[data-recording="true"]').waitFor()
    await wait(120)
    assert.equal(await fp.evaluate(() => window.__micStops), 0, 'tracks pending before ' + trigger)
    if (trigger === 'unmount') {
      await fp.getByRole('button', { name: '收起导师' }).click()
      await fp.locator('.ask-panel').waitFor({ state: 'detached' })
    } else {
      await fp.locator('.voice-pill__button').click()
      await fp.locator('.voice-pill[data-recording="false"]').waitFor()
    }
    await wait(120)
    assert.equal(await fp.evaluate(() => window.__rafLive.size), 0, trigger + ' cancels RAF before getUserMedia resolves')
    await fp.evaluate(() => window.__resolveMic())
    await fp.waitForFunction(() => window.__micStops === 2)
    await wait(160)
    const result = await fp.evaluate(() => ({
      stops: window.__micStops,
      tracks: window.__micTracks.map((track) => track.stopped),
      raf: window.__rafLive.size,
    }))
    assert.equal(result.stops, 2, trigger + ' late mic tracks must stop: ' + JSON.stringify(result))
    assert.deepEqual(result.tracks, [1, 1], trigger + ' each track stopped once')
    assert.equal(result.raf, 0, trigger + ' RAF must stay zero')
    assert.deepEqual(failure.errors, [], trigger + ' mic cancel must not throw uncaught errors')
    await failure.context.close()
    console.log('VOICE_MIC_CANCEL', trigger, JSON.stringify(result))
  }
  await runMicCancel('unmount')
  await runMicCancel('stop')

  // ---------- 4. Dark theme: format bar + listening VoicePill ----------
  const dark = await openPage(browser, base, token, { theme: 'dark' })
  const dp = dark.page
  await dp.goto(base + '/#/learn?doc=' + docId, { waitUntil: 'networkidle' })
  await dp.locator('.cm-content').waitFor()
  await dp.locator('.note-format-bar').waitFor()
  assert.equal(await dp.evaluate(() => document.documentElement.dataset.theme), 'dark')
  await dp.getByRole('button', { name: 'AI 助手', exact: true }).click()
  await dp.locator('.ask-panel').waitFor()
  const dpill = dp.locator('.voice-pill__button')
  await dpill.click()
  await dp.locator('.voice-pill[data-recording="true"]').waitFor()
  await dp.waitForFunction(() => document.querySelector('.ask-panel textarea')?.value === '这是口述测试内容')
  await dp.waitForFunction(() => document.querySelector('.voice-pill__time')?.textContent !== '0:00')
  await wait(320)
  const darkState = await dp.evaluate(() => {
    const capsule = document.querySelector('.voice-pill__capsule').getBoundingClientRect()
    const panel = document.querySelector('.ask-panel').getBoundingClientRect()
    const bar = document.querySelector('.note-format-bar').getBoundingClientRect()
    const wave = document.querySelector('.voice-pill__wave')
    const ctx = wave.getContext('2d')
    const data = ctx.getImageData(0, 0, wave.width, wave.height).data
    let lit = 0
    for (let i = 3; i < data.length; i += 4) if (data[i] > 12) lit++
    return {
      bg: getComputedStyle(document.body).backgroundColor,
      capsule: { left: capsule.left, right: capsule.right, width: capsule.width },
      panel: { left: panel.left, right: panel.right },
      bar: { left: bar.left, right: bar.right, top: bar.top, visibility: getComputedStyle(document.querySelector('.note-format-bar')).visibility },
      capsuleColor: getComputedStyle(wave).color,
      lit,
      clip: capsule.left < panel.left || capsule.right > panel.right || bar.left < 0 || bar.right > innerWidth,
    }
  })
  assert.ok(darkState.bg && darkState.bg !== 'rgb(250, 249, 245)', 'dark theme applied: ' + darkState.bg)
  assert.ok(darkState.capsule.width >= 150 && darkState.lit > 60, 'dark waveform painted')
  assert.equal(darkState.clip, false, 'dark layout has no clipping')
  await dp.evaluate(() => document.fonts.ready)
  await dp.screenshot({ path: join(shots, 'editor-and-voice-dark.png'), animations: 'disabled', caret: 'hide' })
  await dp.getByRole('button', { name: '收起导师' }).click()
  await dp.locator('.ask-panel').waitFor({ state: 'detached' })
  await wait(400)
  assert.equal(await dp.evaluate(() => window.__rafLive.size), 0)
  assert.deepEqual(dark.errors, [], 'dark page console/page errors')
  console.log('DARK theme', darkState.bg, 'capsule', Math.round(darkState.capsule.width), 'px, waveform lit', darkState.lit)
  await dark.context.close()
  console.log('PASS warm tooltip format bar + VoicePill + cold-start isolation, 0 errors')
}, undefined)
