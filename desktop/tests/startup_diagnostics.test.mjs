import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { apply, defaults } from '../out/config.js'
import { recordStartupDiagnostic, startupFailureMessage, StartupTrace } from '../out/main.js'
import {
  DIAGNOSTIC_LOG_LIMIT, DiagnosticLog, environmentSecrets, redactDiagnostic, Sidecar,
} from '../out/sidecar.js'

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'attention-diag-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function assertPrivateMode(path) {
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
}

test('diagnostic redaction removes auth headers, saved keys, upstream keys and secret queries', () => {
  const saved = 'relay-token-ExAmPlE-9f3a'
  const custom = 'sk-custom-secret-value-123456'
  const raw = [
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'Authorization: Basic dXNlcjpwYXNzd29yZA==',
    `{"relay_token":"${saved}","customApiKey":"${custom}","max_tokens":12}`,
    `GET /v1/models?api_key=${custom}&token=query-secret-999&limit=2`,
    `upstream failed: DASHSCOPE_API_KEY=${custom} OPENAI_API_KEY=sk-upstream-key-123456`,
    'Bearer top-secret-bearer-token',
  ].join('\n')
  const clean = redactDiagnostic(raw, [saved, custom, 'upstream-secret-value'])
  for (const secret of [saved, custom, 'query-secret-999', 'top-secret-bearer-token', 'sk-upstream-key-123456', 'dXNlcjpwYXNzd29yZA==']) {
    assert.ok(!clean.includes(secret), 'secret leaked: ' + secret)
  }
  assert.match(clean, /\[REDACTED\]/)
  assert.match(clean, /limit=2/)
  assert.deepEqual(environmentSecrets({ DASHSCOPE_API_KEY: 'sk-12345678', PATH: '/bin', RELAY_TOKEN: 'r-12345' }), ['sk-12345678', 'r-12345'])
})

test('diagnostic redaction covers python quotes, AWS signatures and 3-char/dotted keys', () => {
  const shortKey = 'k3y'
  const raw = [
    "{'Authorization': 'Basic dXNlcjpwYXNz'}",
    '{"X-Amz-Signature":"deadbeefcafe","X-Amz-Credential":"AKIA/2026/us-east-1/s3/aws4_request"}',
    'X-Amz-Security-Token: FwoGZXIvYXdzEtoken',
    'GET /x?X-Amz-Signature=abc123&signature=def456&sig=ghi789&token=tok999',
    `custom key ${shortKey} and header Authorization: Basic dXNlcjpwYXNz and sk-abc.def`,
    'upstream sk-proj-abc.def-123',
  ].join('\n')
  const clean = redactDiagnostic(raw, [shortKey])
  for (const secret of [shortKey, 'dXNlcjpwYXNz', 'deadbeefcafe', 'AKIA/2026', 'FwoGZXIvYXdzEtoken',
    'abc123', 'def456', 'ghi789', 'tok999', '.def', 'sk-abc.def', 'sk-proj-abc.def-123']) {
    assert.ok(!clean.includes(secret), 'leaked: ' + secret + ' in ' + clean)
  }
  assert.deepEqual(environmentSecrets({ CUSTOM_API_KEY: shortKey, PATH: '/bin' }), [shortKey])
})

test('diagnostic log uses 0600 on POSIX, stays bounded at 512KiB, keeps one .old and never throws on write failure', async t => {
  const dir = await temp(t)
  const path = join(dir, 'backend.stderr.log')
  const log = new DiagnosticLog(path, ['secret-value'])
  log.write('first line token=secret-value\n')
  await assertPrivateMode(path)
  const chunk = 'a'.repeat(DIAGNOSTIC_LOG_LIMIT - 100)
  log.write(chunk)
  log.write(chunk + 'rotation')
  assert.ok((await stat(path)).size <= DIAGNOSTIC_LOG_LIMIT)
  assert.ok((await stat(path + '.old')).size <= DIAGNOSTIC_LOG_LIMIT)
  await assertPrivateMode(path + '.old')
  log.write('tail\n')
  assert.ok((await stat(path)).size < DIAGNOSTIC_LOG_LIMIT)
  assert.ok((await stat(path + '.old')).size <= DIAGNOSTIC_LOG_LIMIT)
  const blocker = join(dir, 'not-a-directory')
  await writeFile(blocker, 'x')
  assert.doesNotThrow(() => new DiagnosticLog(join(blocker, 'child.log')).write('must not throw'))
  assert.equal(existsSync(join(blocker, 'child.log')), false)
})

test('sidecar streams redacted backend stderr and reports spawn/health stages', async t => {
  const dir = await temp(t)
  const data = join(dir, 'data')
  await mkdir(data, { recursive: true })
  const relay = 'relay-token-ExAmPlE-9f3a', custom = 'sk-custom-secret-value-123456', bearer = 'center-auth-token-1234567890'
  const backendScript = join(dir, 'backend.mjs')
  await writeFile(backendScript, [
    "import { createServer } from 'node:http'",
    'const args = process.argv.slice(2)',
    "const port = Number(args[args.indexOf('--port') + 1])",
    `process.stderr.write('Authorization: Bearer ${bearer}\\n')`,
    `process.stderr.write('relay=${relay} custom_key=${custom}\\n')`,
    `process.stderr.write('GET /x?token=query-secret-123456789\\n')`,
    "const server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{\"ok\":true}')).listen(port, '127.0.0.1')",
    'let closing = false',
    'const shutdown = () => {',
    '  if (closing) return',
    '  closing = true',
    '  server.close(() => process.exit(0))',
    '  server.closeAllConnections()',
    '}',
    'process.stdin.resume()',
    "process.stdin.once('end', shutdown)",
    "process.stdin.once('close', shutdown)",
  ].join('\n'))
  const events = []
  const sidecar = new Sidecar(process.execPath, data, dir, () => {}, {
    backendArgs: [backendScript],
    onStart: () => events.push('start'), onSpawn: () => events.push('spawn'), onHealth: () => events.push('health'),
  })
  const prefs = apply(defaults, {
    relayUrl: 'https://relay.example', relayToken: relay, aiMode: 'custom',
    customProvider: 'bailian', customApiKey: custom, authToken: bearer, authServerUrl: 'https://auth.example',
  })
  t.after(() => sidecar.stop())
  await sidecar.start(prefs)
  for (let i = 0; i < 40 && !existsSync(sidecar.logPath); i++) await delay(25)
  await delay(120)
  assert.deepEqual(events.slice(0, 3), ['start', 'spawn', 'health'])
  const text = await readFile(sidecar.logPath, 'utf8')
  for (const secret of [relay, custom, bearer, 'query-secret-123456789']) assert.ok(!text.includes(secret), secret)
  assert.match(text, /Authorization: \[REDACTED\]/)
  assert.match(text, /\[REDACTED\]/)
  await assertPrivateMode(sidecar.logPath)
  await sidecar.stop()
})

test('startup trace is monotonic from boot start and failure message names stage, log and actions', async t => {
  let now = 0
  const trace = new StartupTrace(() => now)
  trace.enter('boot')
  now = 12; trace.markBootAuth()
  now = 50; trace.markSidecarSpawn()
  now = 90; trace.markFirstHealth()
  now = 140; trace.markReadyToShow()
  assert.deepEqual(trace.snapshot(), {
    boot_auth_ms: 12, sidecar_spawn_ms: 50, first_health_ms: 90, ready_to_show_ms: 140, stage: 'ready',
  })
  now = 170
  trace.enter('sidecar_health')
  assert.deepEqual(trace.snapshot(new Error('boom')), {
    boot_auth_ms: 12, sidecar_spawn_ms: 50, first_health_ms: 90, ready_to_show_ms: 140,
    stage: 'failed', failed_stage: 'sidecar_health',
  })
  const message = startupFailureMessage({ stage: 'sidecar_health', logPath: '/data/backend.stderr.log', error: new Error('boom') })
  assert.match(message, /本地服务健康检查/)
  assert.match(message, /sidecar_health/)
  assert.match(message, /\/data\/backend\.stderr\.log/)
  assert.match(message, /重试/)
  assert.match(message, /打开数据目录/)
  const dir = await temp(t)
  const logPath = join(dir, 'startup.log')
  recordStartupDiagnostic(logPath, trace, new Error('boom'))
  const saved = JSON.parse((await readFile(logPath, 'utf8')).trim())
  assert.equal(saved.stage, 'failed')
  assert.equal(saved.failed_stage, 'sidecar_health')
  assert.equal(saved.ready_to_show_ms, 140)
  await assertPrivateMode(logPath)
})
