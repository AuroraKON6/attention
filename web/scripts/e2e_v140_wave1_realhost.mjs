// Real-backend fixture host for the Wave 1B --real-server E2E: an isolated auth relay
// (lumina.relay:app), a real learning backend (lumina.app:app) on SQLite, and a controlled
// local OpenAI-compatible peer. Only the external model peer is replaced; JWT, DB, PDF and
// Chrome are real.
import { spawn, execFileSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'

const python = join(root, '.venv/bin/python')

function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(LUMINA_|ATTENTION_|OPENAI_|DASHSCOPE_|BAILIAN_|LIVEKIT_|PG|VITE_)|proxy/i.test(key)))
}

export async function startService(module, env, label) {
  let log = ''
  const child = spawn(python, ['-m', 'uvicorn', module, '--host', '127.0.0.1', '--port', '0',
    '--no-use-colors', '--no-access-log'],
    { cwd: root, env: { ...cleanEnv(), ...env, PYTHONDONTWRITEBYTECODE: '1', NO_COLOR: '1' }, stdio: ['ignore', 'ignore', 'pipe'] })
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} startup timed out\n${log}`)), 30000)
    child.stderr.on('data', (data) => {
      log = (log + data).slice(-8000)
      const url = log.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
      if (url) { clearTimeout(timer); resolve(url) }
    })
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`${label} exited\n${log}`)) })
    child.once('error', reject)
  })
  return {
    base,
    async stop() {
      if (child.exitCode != null || child.signalCode) return
      const exit = once(child, 'exit')
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      try { await exit } finally { clearTimeout(timer) }
    },
  }
}

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

/** A real auth-server JWT (iss=attention-auth, jti, token version) for a seeded test account. */
export function issueAuthToken(secret, sub, plan = 'free') {
  const now = Math.floor(Date.now() / 1000)
  const data = b64url({ alg: 'HS256', typ: 'JWT' }) + '.' + b64url({
    sub, iss: 'attention-auth', iat: now, exp: now + 3600,
    jti: randomBytes(16).toString('hex'), tv: 1, plan, plan_until: null,
  })
  return data + '.' + createHmac('sha256', secret).update(data).digest('base64url')
}

function modelPeer() {
  const calls = []
  let seq = 0
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end('{"detail":"not_found"}')
      return
    }
    let body = {}
    try { body = JSON.parse(raw) } catch { body = {} }
    calls.push(body)
    if (body.response_format && body.response_format.type === 'json_object') {
      // Studio structured generation: a valid flashcards artifact.
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ cards: [
        { front: '导数刻画____变化率。', back: '瞬时', tag: '数学' },
        { front: '可导与连续的关系？', back: '可导一定连续，但连续不一定可导。', tag: '数学' },
      ] }) } }] }))
      return
    }
    if (body.stream) {
      const last = (body.messages ?? []).at(-1)
      const vision = Array.isArray(last?.content)
      seq += 1
      const text = vision ? '第 1 页图框转写：折射定律。' : `模型回复#${seq}：已检查条件、反例与误解。`
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: '导数刻画瞬时变化率。[1] 这是一句没有证据支撑的推测。' } }] }))
  })
  return { server, calls }
}

export async function startRealStack({ chatModel = 'test-chat', visionModel = 'test-vision' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'lumina-wave1b-real-'))
  const secret = randomBytes(32).toString('hex')
  const peer = modelPeer()
  peer.server.listen(0, '127.0.0.1')
  await once(peer.server, 'listening')
  const modelBase = `http://127.0.0.1:${peer.server.address().port}/v1`
  const authDb = join(dir, 'auth', 'auth.sqlite3')
  const learningDb = join(dir, 'lumina.sqlite3')
  let auth, app
  try {
    auth = await startService('lumina.relay:app', {
      ATTENTION_AUTH_DB: authDb, ATTENTION_AUTH_SECRET: secret, ATTENTION_AUTH_DEV_OTP: '1',
      ATTENTION_AUTH_SEED_TEST_ACCOUNTS: 'true',
      ATTENTION_SEASON_REDEEM_CODES: 'SEASON-CODE', ATTENTION_BYOK_REDEEM_CODES: 'BYOK-CODE',
      LUMINA_DB: learningDb,
    }, 'auth relay')
    app = await startService('lumina.app:app', {
      LUMINA_DATABASE_URL: learningDb, LUMINA_LIBRARY_DIR: join(dir, 'library'),
      LUMINA_STATIC_DIR: join(root, 'web/dist'), LUMINA_JWT_SECRET: secret,
      ATTENTION_AUTH_DB: authDb, ATTENTION_AUTH_SECRET: secret,
      OPENAI_BASE_URL: modelBase, OPENAI_API_KEY: randomBytes(24).toString('hex'),
      OPENAI_MODEL: chatModel, OPENAI_VISION_MODEL: visionModel,
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    }, 'learning backend')
  } catch (error) {
    await auth?.stop()
    await app?.stop()
    peer.server.close()
    await rm(dir, { recursive: true, force: true })
    throw error
  }
  return {
    dir, secret, authBase: auth.base, base: app.base, calls: peer.calls,
    makePdf(name, { count = 2, blank = true } = {}) {
      const file = join(dir, name)
      const script = `import sys\nfrom scripts.verify_v3_w2 import pdf_fixture\nopen(sys.argv[1],'wb').write(pdf_fixture(count=${Number(count)}, blank=${blank ? 'True' : 'False'})[0])`
      execFileSync(python, ['-c', script, file], { cwd: root, env: { ...cleanEnv(), PYTHONDONTWRITEBYTECODE: '1' } })
      return file
    },
    async close() {
      await app.stop()
      await auth.stop()
      await new Promise((resolve) => peer.server.close(resolve))
      await rm(dir, { recursive: true, force: true })
    },
  }
}
