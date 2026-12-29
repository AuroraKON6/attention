// The browser, application, database, PDF, HTTP grader transport and JWT checks are real.
// Only the external model responses and the embedded video provider are controlled.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { root } from './e2e_host.mjs'

export const proof = join(root, '.orch/runs/run-lumina-v3-unified')
export const shots = join(proof, 'screenshots')

const python = join(root, '.venv/bin/python')
const generate = String.raw`
from io import BytesIO
import sys
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, NameObject
from scripts.verify_v3_w2 import pdf_fixture
writer = PdfWriter(clone_from=BytesIO(pdf_fixture(100)[0]))
for i, page in enumerate(writer.pages, 1):
    if i in (2, 3):
        continue
    stream = DecodedStreamObject()
    content = f"""
0.08 0.20 0.30 rg
BT /F1 13 Tf 54 742 Td (NETWORKS     /     STUDY GUIDE                                     {i:02d}   /   100) Tj ET
0.12 0.50 0.49 RG 54 722 498 2 re f
BT /F1 32 Tf 54 655 Td (HTTP and request latency) Tj ET
BT /F1 17 Tf 54 614 Td (How long does a single request take?) Tj ET
BT /F1 15 Tf 54 560 Td (A message travels to a server and a response comes back.) Tj ET
BT /F1 15 Tf 54 536 Td (For a new TCP connection, allow one extra round trip.) Tj ET
0.90 0.96 0.95 rg 54 410 498 86 re f
0.05 0.33 0.33 rg
BT /F1 23 Tf 82 448 Td (T = 2 RTT + L / R) Tj ET
0.08 0.20 0.30 rg
BT /F1 15 Tf 54 365 Td (RTT     Round-trip time) Tj ET
BT /F1 15 Tf 54 338 Td (L          Payload size in bits) Tj ET
BT /F1 15 Tf 54 311 Td (R         Link throughput in bits per second) Tj ET
BT /F1 20 Tf 54 238 Td (Try it) Tj ET
BT /F1 15 Tf 54 202 Td (Compare a new connection with a persistent connection.) Tj ET
BT /F1 15 Tf 54 178 Td (Which term changes as the response grows?) Tj ET
"""
    stream.set_data(content.encode())
    page[NameObject("/Contents")] = writer._add_object(stream)
writer.write(sys.argv[1])
`

export async function withServer(test, bailian, { chatModel = 'qwen-plus', speechModel, localOnly = false, tokenPlan = false, byokBoundary = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'lumina-unified-'))
  const secret = randomBytes(36).toString('hex')
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  function issue(sub) {
    const signed = [encode({ alg: 'HS256', typ: 'JWT' }), encode({ sub, exp: Math.floor(Date.now()/1000) + 900 })].join('.')
    return signed + '.' + createHmac('sha256', secret).update(signed).digest('base64url')
  }
  const token = issue('unified')
  const calls = []
  const model = createServer(async (req, res) => {
    let data = ''
    req.setEncoding('utf8')
    for await (const chunk of req) data += chunk
    if (bailian) return bailian(req.url, data ? JSON.parse(data) : null, res, calls, req)
    const { messages, stream } = JSON.parse(data)
    calls.push({ stream, text: messages.at(-1).content })
    const content = stream
      ? '无状态指每个请求都能独立理解。例如连续查看两篇文章，第二次请求仍需提供自己的访问凭据。复用连接可以减少等待时间，不会改变这条规则。'
      : JSON.stringify({ quality: 0.8, rating: 3, missed: [], feedback: '说明了复用连接节省一次握手的原因。' })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
  const relayCalls = []
  const relay = byokBoundary ? createServer(async (req, res) => {
    let data = ''
    req.setEncoding('utf8')
    for await (const chunk of req) data += chunk
    relayCalls.push({ url: req.url, data })
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ detail: 'unexpected_relay_call' }))
  }) : null
  let child, browser, log = ''
  try {
    await mkdir(shots, { recursive: true })
    const pdfFile = join(dir, 'HTTP 网络讲义.pdf')
    execFileSync(python, ['-c', generate, pdfFile], { cwd: root })
    model.listen(0, '127.0.0.1')
    await once(model, 'listening')
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LUMINA_|OPENAI_|LIVEKIT_|BAILIAN_|DASHSCOPE_|PG)|proxy/i.test(k)))
    Object.assign(env, { LUMINA_DATABASE_URL: join(dir, 'empty.sqlite'), LUMINA_LIBRARY_DIR: join(dir, 'library'),
      LUMINA_JWT_SECRET: secret, OPENAI_BASE_URL: 'http://127.0.0.1:' + model.address().port + '/v1',
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', OPENAI_MODEL: 'controlled',
      OPENAI_API_KEY: randomBytes(24).toString('hex') })
    if (bailian && !byokBoundary) Object.assign(env, { DASHSCOPE_BASE_URL: env.OPENAI_BASE_URL.replace('/v1', '/compatible-mode/v1'),
      DASHSCOPE_API_KEY: (tokenPlan ? 'sk-sp-' : '') + env.OPENAI_API_KEY, BAILIAN_CHAT_MODEL: chatModel })
    if (speechModel) env.BAILIAN_TTS_MODEL = speechModel
    if (localOnly) {
      for (const name of Object.keys(env)) if (/^(OPENAI_|BAILIAN_|DASHSCOPE_)/.test(name)) delete env[name]
    }
    if (byokBoundary) {
      relay.listen(0, '127.0.0.1')
      await once(relay, 'listening')
      Object.assign(env, { LUMINA_AI_MODE: 'custom', OPENAI_MODEL: chatModel,
        ATTENTION_AGENT_UPSTREAM_URL: 'http://127.0.0.1:' + relay.address().port,
        ATTENTION_AGENT_UPSTREAM_TOKEN: 'independent-relay-token' })
    }
    child = spawn(python, ['-m','uvicorn','lumina.app:app','--host','127.0.0.1','--port','0','--no-use-colors','--no-access-log'],
      { cwd: root, env, stdio: ['ignore','ignore','pipe'] })
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error(log)), 30000)
      child.stderr.on('data', data => {
        log = (log + data).slice(-6000)
        const url = log.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
        if (url) { clearTimeout(timer); resolve(url) }
      })
      child.once('exit', () => { clearTimeout(timer); reject(Error(log)) })
      child.once('error', reject)
    })
    async function read(path) {
      const res = await fetch(base + path, { headers: { Authorization: 'Bearer ' + token } })
      assert.ok(res.ok, path + ' ' + res.status)
      return res.json()
    }
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-swiftshader'] })
    console.log('Production Chrome', browser.version(), 'Uvicorn PID', child.pid, base)
    async function api(path, data, method, sub) {
      const res = await fetch(base + path, { method, body: JSON.stringify(data),
        headers: { Authorization: 'Bearer ' + issue(sub), 'Content-Type': 'application/json' } })
      assert.ok(res.ok, path + ' ' + res.status)
      return res.json()
    }
    await test({ browser, base, token, pdfFile, calls, relayCalls, read, issue, api, dir })
    assert.doesNotMatch(log, /Traceback/)
  } catch (error) {
    console.error(log)
    throw error
  } finally {
    await browser?.close()
    if (child?.pid && child.exitCode == null && !child.signalCode) {
      const exit = once(child, 'exit')
      child.kill()
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      try { await exit } finally { clearTimeout(timer) }
    }
    model.close()
    relay?.close()
    await rm(dir, { recursive: true, force: true })
  }
}
