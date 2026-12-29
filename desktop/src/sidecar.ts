import { spawn, type ChildProcess } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DEFAULT_AUTH_SERVER, tokenOriginFor } from './config'
import type { DesktopAuthUser, Preferences } from './types'

const host = '127.0.0.1'
export const DIAGNOSTIC_LOG_LIMIT = 512 * 1024

export function redactDiagnostic(input: string, secrets: string[] = []): string {
  let text = input
  for (const secret of [...new Set(secrets.filter((value) => typeof value === 'string' && value.length > 0))]
    .sort((a, b) => b.length - a.length)) text = text.split(secret).join('[REDACTED]')
  return text
    .replace(/((?:['"]?authorization['"]?|x-api-key|api[_-]?key)\s*[:=]\s*)(?:['"]?)(?:basic\s+|bearer\s+)?[^'"\s,;}&\]]+/gi, '$1[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/((?:['"]?(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|secret|password|authorization|credential|signature|sig|X-Amz-(?:Signature|Credential|Security-Token))['"]?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}&\]]+)/gi, '$1[REDACTED]')
    .replace(/([?&][^=&\s]*(?:key|token|secret|auth|password|signature|sig|credential)[^=&\s]*=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9._-]+/gi, '[REDACTED]')
}

export function environmentSecrets(env: Record<string, string | undefined>): string[] {
  return Object.entries(env)
    .filter(([key, value]) => typeof value === 'string' && value.length > 0 &&
      /(?:api[_-]?key|token|secret|password|authorization|credential|signature)/i.test(key))
    .map(([, value]) => value as string)
}

export class DiagnosticLog {
  constructor(readonly path: string, private secrets: string[] = []) {}

  write(input: string): void {
    try {
      let text = redactDiagnostic(input, this.secrets)
      if (Buffer.byteLength(text) > DIAGNOSTIC_LOG_LIMIT) text = Buffer.from(text).subarray(0, DIAGNOSTIC_LOG_LIMIT).toString('utf8')
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      const bytes = Buffer.byteLength(text)
      const size = existsSync(this.path) ? statSync(this.path).size : 0
      if (size + bytes > DIAGNOSTIC_LOG_LIMIT) {
        rmSync(this.path + '.old', { force: true })
        if (existsSync(this.path)) {
          renameSync(this.path, this.path + '.old')
          chmodSync(this.path + '.old', 0o600)
        }
      }
      const fd = openSync(this.path, 'a', 0o600)
      try { writeSync(fd, text) } finally { closeSync(fd) }
      chmodSync(this.path, 0o600)
    } catch { /* Diagnostics must never prevent startup. */ }
  }
}

export interface SidecarAgentOptions {
  bin?: string
  rg?: string
}

export interface SidecarOptions {
  agent?: SidecarAgentOptions
  backendArgs?: string[]
  onStart?: () => void
  onSpawn?: () => void
  onHealth?: () => void
}

/** Agent engine env: only verified centre session credentials, never the static relay token. */
export function agentEnvironment(input: {
  origin?: string
  authToken?: string
  controlSecret: string
  binPath?: string
  rgPath?: string
}): Record<string, string> {
  const env: Record<string, string> = { ATTENTION_AGENT_CONTROL_SECRET: input.controlSecret }
  if (input.binPath) env.ATTENTION_AGENT_BIN = input.binPath
  if (input.rgPath) env.ATTENTION_AGENT_RG = input.rgPath
  const origin = (input.origin ?? '').replace(/\/+$/, '')
  if (origin && input.authToken) {
    env.ATTENTION_AGENT_UPSTREAM_URL = origin
    env.ATTENTION_AGENT_UPSTREAM_TOKEN = input.authToken
  }
  return env
}

/** Start env for the sidecar: only a token bound to the exact agent target reaches the engine. */
export function agentSessionEnvironment(
  prefs: Pick<Preferences, 'relayUrl' | 'authServerUrl' | 'authToken' | 'authTokenOrigin' | 'aiMode'>,
  authToken: string | undefined,
  options: { controlSecret: string; binPath?: string; rgPath?: string },
): Record<string, string> {
  const custom = prefs.aiMode === 'custom'
  const target = (prefs.relayUrl || prefs.authServerUrl || DEFAULT_AUTH_SERVER).replace(/\/+$/, '')
  const center = tokenOriginFor(prefs)
  const bound = !custom && authToken && center === target ? authToken : ''
  const env = agentEnvironment({
    origin: custom ? undefined : target, authToken: bound || undefined, controlSecret: options.controlSecret,
    binPath: options.binPath, rgPath: options.rgPath,
  })
  env.LUMINA_AI_MODE = custom ? 'custom' : (prefs.relayUrl || authToken ? 'relay' : 'local')
  if (custom || !bound) {
    env.ATTENTION_AGENT_UPSTREAM_URL = ''
    env.ATTENTION_AGENT_UPSTREAM_TOKEN = ''
  }
  if (authToken && center) {
    env.ATTENTION_AUTH_CENTER_URL = center
    env.ATTENTION_AUTH_CENTER_TOKEN = authToken
  }
  return env
}

export function aiEnvironment(prefs: Preferences, authToken?: string, user?: DesktopAuthUser | null): Record<string, string> {
  let env: Record<string, string>
  if (prefs.aiMode === 'custom') {
    if (!prefs.customApiKey) {
      env = {}
    } else env = prefs.customProvider === 'bailian'
      ? {
        DASHSCOPE_API_KEY: prefs.customApiKey,
        ...(prefs.customBaseUrl ? { DASHSCOPE_BASE_URL: prefs.customBaseUrl } : {}),
        ...(prefs.customModel ? { BAILIAN_CHAT_MODEL: prefs.customModel } : {}),
      }
      : {
        OPENAI_API_KEY: prefs.customApiKey,
        ...(prefs.customBaseUrl ? { OPENAI_BASE_URL: prefs.customBaseUrl } : {}),
        ...(prefs.customModel ? { OPENAI_MODEL: prefs.customModel } : {}),
      }
  } else if (prefs.relayToken) {
    env = { ATTENTION_RELAY_URL: prefs.relayUrl, ATTENTION_RELAY_TOKEN: prefs.relayToken }
  } else if (authToken) {
    const target = (prefs.relayUrl || prefs.authServerUrl || DEFAULT_AUTH_SERVER).replace(/\/+$/, '')
    env = { ATTENTION_RELAY_URL: target, ATTENTION_RELAY_TOKEN: tokenOriginFor(prefs) === target ? authToken : '' }
  } else {
    env = { ATTENTION_RELAY_URL: prefs.relayUrl, ATTENTION_RELAY_TOKEN: '' }
  }
  if (user?.ai_unlimited === true && typeof user.user_id === 'string' && USER_ID.test(user.user_id)) {
    env.LUMINA_AUTH_USER_ID = user.user_id
    env.LUMINA_AI_UNLIMITED = '1'
  }
  return env
}

export function offlineEnvironment(controlSecret: string): Record<string, string> {
  return {
    LUMINA_AI_MODE: 'local', LUMINA_AI_UNLIMITED: '',
    ATTENTION_AUTH_CENTER_URL: '', ATTENTION_AUTH_CENTER_TOKEN: '',
    ATTENTION_AGENT_UPSTREAM_URL: '', ATTENTION_AGENT_UPSTREAM_TOKEN: '',
    ATTENTION_AGENT_CONTROL_SECRET: controlSecret,
    ATTENTION_RELAY_URL: '', ATTENTION_RELAY_TOKEN: '',
    DASHSCOPE_API_KEY: '', OPENAI_API_KEY: '', BAILIAN_API_KEY: '',
  }
}

const USER_ID = /^[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,127}$/

/** Build the local sidecar bearer only for an explicitly authenticated tenant. */
export function authorizationFor(
  user: { user_id?: string } | null | undefined,
  signer: (userId: string) => string | undefined,
): string | undefined {
  const id = user?.user_id
  if (typeof id !== 'string' || !USER_ID.test(id)) return undefined
  const header = signer(id)
  return typeof header === 'string' && header.startsWith('Bearer ') ? header : undefined
}

async function freePort() {
  const server = createServer()
  server.listen(0, host)
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}

export class Sidecar {
  private child?: ChildProcess
  private port = 0
  private secret = randomBytes(32).toString('hex')
  readonly logPath: string

  constructor(private backend: string, private data: string, private web: string, private onCrash: () => void,
    private options: SidecarOptions = {}) { this.logPath = join(data, 'backend.stderr.log') }

  get origin() { return 'http://' + host + ':' + this.port }
  get pid() { return this.child?.pid ?? 0 }

  private signed(claims: Record<string, unknown>) {
    const encode = (x: object) => Buffer.from(JSON.stringify(x)).toString('base64url')
    const body = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(claims)
    return 'Bearer ' + body + '.' + createHmac('sha256', this.secret).update(body).digest('base64url')
  }

  bearer(userId?: string) {
    if (typeof userId !== 'string' || !USER_ID.test(userId)) return undefined
    return this.signed({ sub: userId, exp: Math.floor(Date.now() / 1000) + 60 })
  }

  controlToken(userId?: string) {
    if (typeof userId !== 'string' || !USER_ID.test(userId)) return undefined
    return this.signed({ sub: userId, scope: 'agent_control', exp: Math.floor(Date.now() / 1000) + 60 })
  }

  async start(prefs: Preferences, authToken?: string, user?: DesktopAuthUser | null, offline = false) {
    this.port ||= await freePort()
    this.secret = randomBytes(32).toString('hex')
    this.options.onStart?.()
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(DASHSCOPE_|OPENAI_|BAILIAN_|ATTENTION_|LUMINA_|LIVEKIT_|VITE_|PYTHON|UVICORN_)/i.test(key)))
    const childEnv: Record<string, string> = { ...env, LUMINA_JWT_SECRET: this.secret, LUMINA_DB: join(this.data,'lumina.sqlite3'),
      LUMINA_LIBRARY_DIR: join(this.data,'library'), LUMINA_STATIC_DIR: this.web, ATTENTION_PARENT_PIPE: '1',
      ...aiEnvironment(prefs, authToken, user),
      ...agentSessionEnvironment(prefs, authToken, { controlSecret: this.secret,
        binPath: this.options.agent?.bin, rgPath: this.options.agent?.rg }),
      ...(offline ? offlineEnvironment(this.secret) : {}) }
    const proc = spawn(this.backend, [...(this.options.backendArgs ?? []), '--host', host, '--port', String(this.port),
      '--data-dir', this.data, '--static-dir', this.web], {
      env: childEnv, cwd: this.data, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'],
    })
    const secrets = [this.secret, prefs.relayToken, prefs.customApiKey, ...environmentSecrets(process.env),
      ...environmentSecrets(childEnv), ...(prefs.authToken ? [prefs.authToken] : [])].filter((secret): secret is string => Boolean(secret))
    const log = new DiagnosticLog(this.logPath, secrets)
    let stderr = ''
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      const lines = stderr.split(/\r?\n/)
      stderr = lines.pop() ?? ''
      for (const line of lines) log.write(line + '\n')
      if (Buffer.byteLength(stderr) > DIAGNOSTIC_LOG_LIMIT) { log.write(stderr); stderr = '' }
    })
    proc.stderr?.once('end', () => { if (stderr) log.write(stderr) })
    this.child = proc
    let ready = false
    proc.once('exit', () => {
      if (this.child === proc && ready) this.onCrash()
    })
    await once(proc, 'spawn')
    this.options.onSpawn?.()
    try {
      for (let n = 0; n < 200; n++) {
        if (proc.exitCode !== null || proc.signalCode || this.child !== proc) break
        try {
          const res = await fetch(this.origin + '/health', {
            redirect: 'error', signal: AbortSignal.timeout(1000),
          })
          if (res.ok && (await res.json() as {ok?: boolean}).ok === true && this.child === proc) {
            ready = true
            this.options.onHealth?.()
            return
          }
        } catch { /* Uvicorn is still starting. */ }
        await delay(150)
      }
      throw Error('本地服务启动失败，请检查数据目录和安装包')
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  async stop() {
    const child = this.child
    this.child = undefined
    if (!child?.pid || child.exitCode !== null || child.signalCode) return
    const exited = once(child, 'exit')
    // Windows maps SIGTERM to TerminateProcess. Close stdin first for cooperative shutdown.
    child.stdin?.end()
    if (process.platform !== 'win32') child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 6000)
    try { await exited } finally { clearTimeout(force) }
  }
}
