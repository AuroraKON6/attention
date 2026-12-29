// Run after production build. LUMINA_W2_ROOT can point to a separate Wave 2 backend checkout.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { startBrowser, web, root } from './e2e_host.mjs'

const backend = resolve(process.env.LUMINA_W2_ROOT ?? root)
const folder = await mkdtemp(join(web, 'node_modules/w2-'))
const secret = randomBytes(32).toString('hex')
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LUMINA_|OPENAI_|LIVEKIT_|PG)/.test(k)))
Object.assign(env, { LUMINA_DATABASE_URL: join(folder, 'empty.sqlite'), LUMINA_LIBRARY_DIR: join(folder, 'private'),
  LUMINA_JWT_SECRET: secret, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: backend,
  UV_PROJECT_ENVIRONMENT: join(web, 'node_modules/.venv'), W2_TEMP: folder })
// Uvicorn and the real article extractor. Only the outbound HTML transport is a controlled fixture.
const boot = String.raw`
import asyncio, io, os, uvicorn
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from pathlib import Path
from pypdf import PdfWriter
import lumina.app as app
from lumina import article
from scripts.verify_v3_w2 import pdf_fixture
out = Path(os.environ["W2_TEMP"])
for label, options in [("scan", dict(blank=True)), ("locked", dict(encrypted=True))]:
    (out / (label + ".pdf")).write_bytes(pdf_fixture(1, **options)[0])
writer = PdfWriter(clone_from=io.BytesIO(pdf_fixture(100)[0]))
writer.add_metadata({"/Subject": "range probe " * 15000})
writer.write(out / "optics.pdf")
class Sample(BaseHTTPRequestHandler):
    def do_GET(self):
        text = "<p>光学🚀与折射。光线在两种介质之间的传播方向发生变化。</p>"
        body = ("<html><head><title>光学导论</title></head><body><article><h1>折射的条件</h1>"
          "<script>bad()</script><nav>bad-nav</nav><div class='ad'>bad-ad</div>" + text +
          "<p>透镜与棱镜都可以改变光线的方向。光线从空气进入玻璃时，速度通常会降低。</p>" +
          text + "<pre>print(123)</pre></article></body></html>").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass
sample = ThreadingHTTPServer(("127.0.0.1", 0), Sample)
Thread(target=sample.serve_forever, daemon=True).start()
async def transport(host, port):
    assert (host, port) == ("article.example", 80)
    return await asyncio.open_connection("127.0.0.1", sample.server_port)
article._open = transport
app._DIST = Path.cwd() / "dist"
uvicorn.run(app.create_app(), host="127.0.0.1", port=0, access_log=False, use_colors=False)
`
const python = join(backend, '.venv/bin/python')
const child = existsSync(python) ? spawn(python, ['-B', '-c', boot], { cwd: web, env, stdio: ['ignore', 'ignore', 'pipe'] })
  : spawn('uv', ['run', '--frozen', '--project', backend, 'python', '-B', '-c', boot], { cwd: web, env, stdio: ['ignore', 'ignore', 'pipe'] })
let log = '', base, browser, page
const assets = new Set(), frames = [], errors = [], replies = []
const ready = new Promise((ok, fail) => {
  const timeout = setTimeout(() => fail(Error(log)), 60_000)
  child.stderr.on('data', part => {
    log = (log + part).slice(-5000)
    const url = log.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
    if (url) { clearTimeout(timeout); ok(url) }
  })
  child.once('exit', () => { clearTimeout(timeout); fail(Error(log)) })
  child.once('error', fail)
})
function jwt(sub) {
  const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url')
  const value = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({ sub, exp: Math.floor(Date.now() / 1000) + 900 })
  return value + '.' + createHmac('sha256', secret).update(value).digest('base64url')
}
const user = 'reader-a'
const token = jwt(user)
const read = async path => {
  const res = await fetch(base + path, { headers: { Authorization: 'Bearer ' + token } })
  assert.ok(res.ok, path + ' ' + res.status)
  return res.json()
}
const button = name => page.getByRole('button', { name, exact: true })
const loc = selector => page.locator(selector)
const query = name => new URLSearchParams(page.url().split('?').at(-1)).get(name)
const waitFor = (method, suffix) => page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname.endsWith(suffix))
const step = async (name, fn) => {
  await fn()
  assert.deepEqual(errors, [])
  console.log('PASS', name)
}
async function selectText(locator, from, to) {
  await locator.evaluate((el, [a, b]) => {
    const text = el.firstChild
    window.getSelection().setBaseAndExtent(text, a, text, b ?? text.length)
  }, [from, to])
  await loc('.reader-selection').waitFor()
}
const add = async tab => {
  await loc('.library-sources [aria-label="添加资料"]').click()
  await loc('.reader-import').waitFor()
  if (tab) await button(tab).click()
}
async function submit(kind) {
  const created = waitFor('POST', '/v3/sources')
  await button('导入').click()
  const response = await created
  const data = await response.json()
  assert.equal(data.kind, kind, JSON.stringify(data))
  await page.waitForURL(url => url.hash.includes(data.source_id))
  return data
}
const sizes = async pattern => {
  let bytes = 0
  for (const path of assets) if (pattern.test(path)) bytes += gzipSync(await readFile(join(web, 'dist', path))).length
  return bytes
}
const snap = async name => {
  if (process.env.W2_SHOTS) await page.screenshot({ path: join(process.env.W2_SHOTS, name + '.png') })
}
let doc, source, article, pdf, sockets = 0, patch
try {
  base = await ready
  browser = await startBrowser()
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', deviceScaleFactor: 2 })
  page.setDefaultTimeout(9000)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
  await page.addInitScript(({ origin, t }) => {
    if (window.top !== window || location.origin !== origin) return
    localStorage.setItem('lumina_bearer_token', t)
    const release = URL.revokeObjectURL
    window.revoked = []
    URL.revokeObjectURL = url => { window.revoked.push(url); release.call(URL, url) }
    // Controlled speech recognition events, no microphone access.
    window.SpeechRecognition = class {
      start() {
        this.onstart()
        this.onspeechstart()
        this.onresult({ results: [[{ transcript: '光线在两种介质传播时速度不同，斜入射会改变方向。' }]] })
      }
      stop() { this.onspeechend(); this.onend() }
      abort() {}
    }
    navigator.mediaDevices.getDisplayMedia = async () => { throw new DOMException('fixture denial', 'NotAllowedError') }
  }, { origin: base, t: token })
  page.on('pageerror', e => errors.push(e.message))
  page.on('response', r => {
    const { pathname, origin } = new URL(r.url())
    if (origin !== base) return
    replies.push([r.request().method(), pathname, r.status()])
    if (r.status() >= 400) errors.push([pathname, r.status()])
  })
  page.on('request', r => {
    const url = new URL(r.url())
    if (url.origin === base && url.pathname.startsWith('/assets/')) assets.add(url.pathname)
  })
  page.on('websocket', ws => {
    sockets++
    ws.on('framesent', frame => frames.push(JSON.parse(frame.payload)))
  })
  // This test checks embed URL construction and degraded timing without contacting video providers.
  await page.route(/^https:\/\/(player\.bilibili\.com|www\.youtube-nocookie\.com)\//, route => route.abort())
  await step('cold / edit budgets, no optional resources', async () => {
    await page.goto(base + '/#/learn')
    await loc('.note-empty').waitFor()
    await page.waitForLoadState('networkidle')
    const bytes = await sizes(/\.(js|css)$/)
    console.log('cold gzip', bytes)
    assert.ok(bytes > 0 && bytes <= 250 * 1024)
    await loc('.note-empty-actions').getByText('新建笔记').click()
    await loc('.cm-content').waitFor()
    doc = query('doc')
    patch = () => waitFor('PATCH', '/documents/' + doc)
    const edit = (await sizes(/\.(js|css)$/)) - bytes
    console.log('edit gzip', edit)
    assert.ok(edit > 0 && edit <= 220 * 1024)
    assert.equal(sockets, 0)
  })
  await step('private Bilibili part, millisecond timeline, time point, no PDF or WS', async () => {
    await add()
    await loc('input[inputmode=url]').fill('https://www.bilibili.com/video/BV16x411V7Qg?p=2')
    await loc('#chapters').fill('WEBVTT\n\n00:00.000 --> 00:01.237\nOptics\n\n00:01.241 --> 00:03.905\nRefraction')
    source = await submit('video')
    await loc('.cue').nth(1).waitFor()
    await loc('[aria-label="搜索字幕"]').fill('Refraction')
    await page.waitForFunction(() => document.querySelectorAll('.cue').length === 1)
    await button('0:01.241').click()
    const url = new URL(await loc('.reader iframe').getAttribute('src'))
    assert.equal(url.searchParams.get('page'), '2')
    assert.equal(url.searchParams.get('t'), '1')
    await button('截帧').click()
    await loc('.reader-selection').getByText(/保留时间点/).waitFor()
    await button('取消摘录').click()
    await selectText(loc('.cue-text'), 0, 5)
    await button('存摘录').click()
    await loc('.reader-selection').waitFor({ state: 'detached' })
    const saved = patch()
    await button('插时间点进笔记').click()
    await loc('.citation-card').first().waitFor()
    assert.equal((await saved).status(), 200)
    const items = (await read('/v3/annotations?source_id=' + source.source_id)).items
    assert.equal(items[0].quote, 'Refraction')
    assert.equal(items[0].anchor.start_ms, 1241)
    assert.equal(items[1].anchor.start_ms, 1241)
    assert.equal(sockets, 0)
    await snap('video')
  })
  await step('article over controlled HTTP, repeated paragraph and emoji round-trip', async () => {
    await add('网页')
    await loc('input[inputmode=url]').fill('http://article.example/optics')
    article = await submit('article')
    const copies = loc('[data-block]').filter({ hasText: '光学🚀' })
    await copies.nth(1).waitFor()
    assert.doesNotMatch(await loc('.reader-article').innerText(), /bad/)
    await selectText(copies.nth(1), 2, 7)
    const saved = patch()
    await button('插入当前笔记').click()
    assert.equal((await saved).status(), 200)
    const [a] = (await read('/v3/annotations?source_id=' + article.source_id)).items
    assert.equal(a.quote, '🚀与折射')
    assert.equal(a.anchor.block_id, await copies.nth(1).getAttribute('data-block'))
    await loc('.citation-card[data-annotation="' + a.id + '"]').click()
    await copies.nth(1).locator('mark.is-target').waitFor()
    assert.equal(query('doc'), doc)
    assert.equal(query('annotation'), a.id)
    assert.equal(sockets, 0)
    await snap('article')
  })
  await step('study_ask, local reply, AI citation, section_end, recall and enroll', async () => {
    await selectText(loc('[data-block]').filter({ hasText: '透镜' }), 0, 8)
    await button('问 AI').click()
    const field = loc('[aria-label="提问内容"]')
    await field.fill('解释这句话')
    await button('发送提问').click()
    await loc('.ask-reply small').getByText('本地提示').waitFor()
    const saved = patch()
    await button('插入讲解').click()
    const note = await (await saved).json()
    assert.match(note.markdown, /AI 讲解/)
    assert.ok(frames.some(f => f.type === 'study_ask' && f.payload.annotation_id && f.payload.input === 'text' && !('seconds' in f.payload)))
    await button('考考我').click()
    await loc('.ask-reply small').waitFor()
    await button('加入遗忘曲线复习').click()
    await button('已加入复习').waitFor()
    await button('口述').click()
    await page.getByRole('button', { name: /^停止/ }).click()
    const result = waitFor('POST', '/v3/recalls')
    await button('提交复述').click()
    const recall = await result
    assert.equal(recall.request().postDataJSON().input, 'voice')
    assert.ok(recall.request().postDataJSON().seconds >= 1)
    assert.ok((await recall.json()).next_review_at)
    assert.ok(frames.some(f => f.type === 'section_end'))
    await button('收起导师').click()
    assert.equal(await sizes(/pdf|\.bcmap|\.wasm/i), 0)
  })
  await step('YouTube zero time point and embed fallback', async () => {
    await add()
    await loc('input[inputmode=url]').fill('https://www.youtube.com/watch?v=aqz-KE-bpKQ')
    const yt = await submit('video')
    await button('加载官方播放器').click()
    assert.match(await loc('.reader iframe').getAttribute('src'), /^https:\/\/www\.youtube-nocookie\.com\/embed\/aqz-KE-bpKQ\?enablejsapi=1/)
    const saved = patch()
    await button('插时间点进笔记').click()
    await saved
    const [a] = (await read('/v3/annotations?source_id=' + yt.source_id)).items
    assert.equal(a.anchor.start_ms, 0)
    await loc('.library-sources .tree-main').filter({ hasText: '光学导论' }).click()
    await loc('.reader-article').waitFor()
    assert.equal(await sizes(/pdf|\.bcmap|\.wasm/i), 0)
  })
  await step('tablet and phone viewport splits', async () => {
    for (const [width, height, ratio] of [[1280, 768, .55], [768, 1100, .5], [390, 844, 1]]) {
      await page.setViewportSize({ width, height })
      await loc(width < 768 ? '.workspace.is-phone' : '.workspace.is-tablet').waitFor()
      await loc('.reader:visible').waitFor()
      const widths = await loc('.split-pane:visible').evaluateAll(list => list.map(el => el.clientWidth))
      console.log('viewport', width, height, widths)
      assert.equal(widths.length, width < 768 ? 1 : 2)
      assert.ok(Math.abs(widths[0] / widths.reduce((a, b) => a + b) - ratio) < .005)
      assert.ok(widths.every(w => w >= 320))
      const small = await loc('.reader button:visible').evaluateAll(list => list.filter(b => b.offsetWidth < 44 || b.offsetHeight < 44).map(b => b.textContent))
      assert.deepEqual(small, [])
      await snap('layout-' + width)
    }
    await page.setViewportSize({ width: 1440, height: 900 })
  })
  await step('PDF local rejection and 100-page upload with real Range requests', async () => {
    await add('PDF')
    for (const [name, msg] of [['locked', '加密'], ['scan', '扫描件']]) {
      await loc('.reader-import input[type=file]').setInputFiles(join(folder, name + '.pdf'))
      await button('导入').click()
      await loc('.reader-import [role=alert]').getByText(new RegExp(msg)).waitFor()
    }
    await loc('.reader-import input[type=file]').setInputFiles(join(folder, 'optics.pdf'))
    pdf = await submit('pdf')
    assert.equal(pdf.unit_count, 100)
    await loc('[data-page="1"] .textLayer span').first().waitFor()
    await loc('[data-page="1"][aria-busy=false]').waitFor()
    assert.ok(replies.some(([, path, status]) => path.endsWith('/file') && status === 206))
    assert.equal(replies.filter(([m, path]) => m === 'POST' && path === '/v3/sources').length, 4)
    const cost = await sizes(/PdfReader-|pdf\.worker/)
    console.log('PDF gzip', cost)
    assert.ok(cost > 0 && cost <= 900 * 1024)
    await snap('pdf')
  })
  const jump = async n => {
    const field = loc('.page-number')
    await field.fill(String(n))
    await field.press('Enter')
    await loc('[data-page="' + n + '"][aria-busy=false]').waitFor()
  }
  await step('rotated text, crop preview, private thumbnail and locator', async () => {
    await jump(3)
    const pg = loc('[data-page="3"]')
    await selectText(pg.locator('.textLayer span').first(), 0, 7)
    await button('存摘录').click()
    await loc('.reader-selection').waitFor({ state: 'detached' })
    const [a] = (await read('/v3/annotations?source_id=' + pdf.source_id)).items
    assert.equal(a.quote, 'Wave 🚀')
    assert.equal(a.anchor.page, 3)
    const b = await pg.locator('.textLayer span').first().boundingBox()
    await button('框选公式/图表').click()
    await page.mouse.move(b.x - 5, b.y - 5)
    await page.mouse.down()
    await page.mouse.move(b.x + b.width + 5, b.y + b.height + 5)
    await page.mouse.up()
    await loc('img[alt="仅本地裁图预览"]').waitFor()
    assert.equal((await read('/v3/annotations?source_id=' + pdf.source_id)).items.length, 1)
    const saved = patch()
    await button('确认并插入当前笔记').click()
    await loc('.citation-thumb img').waitFor()
    assert.equal((await saved).status(), 200)
    const image = await loc('.citation-thumb img').getAttribute('src')
    assert.match(image, /^blob:/)
    const id = await loc('.citation-thumb').getAttribute('data-annotation')
    const size = await loc('.citation-thumb img').evaluate(img => [img.naturalWidth, img.naturalHeight])
    assert.ok(size[0] < 80 && size[1] > 100, 'Only the selected formula should be visible')
    const res = await fetch(base + '/v3/annotations/' + id + '/image', { headers: { Authorization: 'Bearer ' + jwt('reader-b') } })
    assert.equal(res.status, 404)
    await jump(100)
    await loc('.citation-card').filter({ hasText: '第 3 页' }).click()
    await loc('[data-page="3"] .pdf-mark.is-target').waitFor()
    await page.waitForFunction(() => document.querySelector('.page-number').value === '3')
    const delta = await pg.evaluate(el => {
      const text = el.querySelector('.textLayer span').getBoundingClientRect()
      const mark = el.querySelector('.pdf-mark.is-target').getBoundingClientRect()
      return [text.left - 5 - mark.left, text.top - 5 - mark.top, text.right + 5 - mark.right, text.bottom + 5 - mark.bottom]
    })
    assert.ok(delta.every(n => Math.abs(n) <= 2), JSON.stringify(delta))
    await snap('locator')
    const second = await browser.newPage({ viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true })
    second.setDefaultTimeout(9000)
    await second.addInitScript(({ origin, t }) => {
      if (location.origin === origin && window.top === window) localStorage.setItem('lumina_bearer_token', t)
    }, { origin: base, t: token })
    await second.goto(base + '/#/learn?doc=' + doc)
    await second.locator('.citation-thumb img').waitFor()
    await second.locator('.citation-card').filter({ hasText: '第 3 页' }).tap()
    await second.locator('[data-page="3"] .pdf-mark.is-target').waitFor()
    for (let i = 0; i < 4; i++) await second.getByRole('button', { name: '放大', exact: true }).tap()
    await second.waitForFunction(() => {
      const layer = document.querySelector('[data-page="3"][aria-busy=false] .pdf-layers')
      return layer?.offsetWidth > 800 && layer.style.transform === 'scale(1)'
    })
    const drift = await second.locator('[data-page="3"]').evaluate(el => {
      const span = el.querySelector('.textLayer span')
      const range = document.createRange()
      range.setStart(span.firstChild, 0)
      range.setEnd(span.firstChild, 7)
      const text = range.getBoundingClientRect()
      const mark = el.querySelector('.pdf-mark').getBoundingClientRect()
      return [text.left - mark.left, text.top - mark.top, text.right - mark.right, text.bottom - mark.bottom]
    })
    console.log('2x rotated DOM Range vs restored edges (px)', drift)
    assert.ok(drift.every(n => Math.abs(n) <= 2), '2x text drift ' + drift)
    await second.close()
  })
  await step('30 page turns with bounded canvases', async () => {
    const latency = []
    let max = 0
    for (let n = 5; n < 35; n++) {
      const at = performance.now()
      await jump(n)
      latency.push(performance.now() - at)
      const pixels = await loc('.pdf-page canvas').evaluateAll(els => els.map(c => c.width * c.height))
      max = Math.max(max, pixels.length)
      assert.ok(pixels.every(n => n <= 8e6))
    }
    console.log('canvas peak', max, 'turn P95 including automation', Math.round(latency.sort((a, b) => a - b)[28]), 'ms')
    assert.ok(max <= 5)
    assert.ok(latency[28] <= 300)
  })
  await step('cross-page insert survives a document switch and undoes in one transaction', async () => {
    await jump(8)
    await loc('[data-page="9"][aria-busy=false]').waitFor()
    const next = await fetch(base + '/v3/documents', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'note', title: '切换目标', markdown: 'Original' }),
    }).then(r => r.json())
    const original = await read('/v3/documents/' + doc)
    const thumb = await loc('.citation-thumb img').getAttribute('src')
    const hold = Promise.withResolvers()
    const arrived = Promise.withResolvers()
    const pause = async route => {
      if (route.request().method() === 'POST') {
        arrived.resolve()
        await hold.promise
      }
      await route.continue()
    }
    await page.route('**/v3/annotations', pause)
    await page.evaluate(() => {
      const run = n => document.querySelector('[data-page="' + n + '"] .textLayer span').firstChild
      getSelection().setBaseAndExtent(run(8), 0, run(9), 7)
    })
    await button('插入当前笔记').click()
    await arrived.promise
    await page.evaluate(({ next, sid }) => { location.hash = '/learn?source=' + sid + '&doc=' + next }, { next: next.id, sid: pdf.source_id })
    await loc('.cm-content').getByText('Original').waitFor()
    hold.resolve()
    await page.waitForFunction(url => window.revoked.includes(url), thumb)
    await loc('.reader-pending').waitFor()
    await page.unroute('**/v3/annotations', pause)
    assert.equal((await read('/v3/documents/' + doc)).markdown, original.markdown)
    assert.equal(await loc('.cm-content').innerText(), 'Original')
    const saved = waitFor('PATCH', '/documents/' + next.id)
    await loc('.reader-pending').getByText('插入当前笔记').click()
    const data = await (await saved).json()
    assert.match(data.markdown, /第 8 页[\s\S]*第 9 页/)
    const undo = waitFor('PATCH', '/documents/' + next.id)
    await loc('.cm-content').focus()
    await page.keyboard.press('ControlOrMeta+z')
    assert.equal((await (await undo).json()).markdown, 'Original')
  })
  assert.equal(await sizes(/CompanionMode|VrmStage|OrbStage|Lab-|ExamplesDialog|katex|three/i), 0)
  console.log('Chrome', browser.version(), 'WS', sockets, 'No external playback, physical device, real display sharing or paid model tested.')
} catch (error) {
  if (page) {
    console.error((await loc('body').innerText()).slice(-1400), errors, replies.slice(-8))
    await snap('failure')
  }
  console.error(log.slice(-1400))
  throw error
} finally {
  await browser?.close()
  if (child.exitCode == null && child.signalCode == null) {
    const done = once(child, 'exit')
    child.kill()
    await done
  }
  await rm(folder, { recursive: true, force: true })
}
