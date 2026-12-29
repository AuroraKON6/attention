/** Mac mini central auth client: OTP login/register, JWT session and pro redemption. */

export type AuthChannel = 'email' | 'phone'
export type AuthPurpose = 'login' | 'register'
export type AuthDelivery = 'email' | 'sms' | 'local_test'
export type AuthPlan = 'free' | 'pro'

export interface AuthUser {
  user_id: string
  username?: string | null
  email: string | null
  phone: string | null
  display_name: string
  role: string
  is_test: boolean
  plan: AuthPlan
  plan_until: string | null
  ai_unlimited?: boolean
}

export interface AuthConfig {
  auth_required: boolean
  channels: AuthChannel[]
  dev_otp: boolean
  smtp_configured: boolean
  sms_configured: boolean
  password_login_enabled?: boolean
  otp_login_enabled?: boolean
  allow_self_register?: boolean
  test_accounts: AuthUser[]
}

export interface SendCodeResult {
  ok: true
  channel: AuthChannel
  cooldown_sec: number
  expires_sec: number
  delivery: AuthDelivery
  dev_code?: string
}

export interface VerifyInput {
  identifier: string
  code: string
  purpose: AuthPurpose
  display_name?: string
}

export interface AuthSuccess {
  token: string
  expires_at?: number
  user: AuthUser
}

export interface VerifyResult extends AuthSuccess {
  expires_at: number
}

export interface PasswordLoginResult extends AuthSuccess {
  ok: true
}

export interface MeResult {
  user: AuthUser
  expires_at: number
}

export interface RedeemResult {
  ok: boolean
  user: AuthUser
  plan: AuthPlan
  plan_until: string | null
}

export interface IdentifierHint {
  kind: AuthChannel
  valid: boolean
  normalized: string
  message: string
}

export const AUTH_TOKEN_KEY = 'lumina.auth.token'
export const AUTH_BASE_URL_KEY = 'lumina.auth.baseUrl'

/** Electron preload bridge shape: receives the /auth path plus a standard RequestInit. */
export type AuthBridge = (path: string, init: RequestInit) => Promise<Response>

export interface AuthClientOptions {
  /** Absolute auth origin (e.g. https://auth.example.com); empty string = same origin. */
  baseUrl?: string | (() => string)
  /** Desktop IPC bridge callback; when present it replaces fetch and receives the /auth path. */
  bridge?: AuthBridge
  fetchImpl?: typeof fetch
  /** Explicit token or token getter; falls back to the locally stored session token. */
  token?: string | (() => string | null)
  /** Persist issued tokens in localStorage (default true). */
  persistToken?: boolean
}

export class AuthApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly detail: unknown
  readonly retryAfter?: number

  constructor(status: number, detail: string, code?: string, retryAfter?: number) {
    super(detail)
    this.name = 'AuthApiError'
    this.status = status
    this.detail = detail
    this.code = code
    this.retryAfter = retryAfter
  }
}

export function isAuthApiError(error: unknown): error is AuthApiError {
  return error instanceof AuthApiError
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : error instanceof Error && error.name === 'AbortError'
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function loadAuthToken(): string | null {
  try {
    return storage()?.getItem(AUTH_TOKEN_KEY) || null
  } catch {
    return null
  }
}

export function saveAuthToken(token: string): void {
  try {
    storage()?.setItem(AUTH_TOKEN_KEY, token)
  } catch {
    /* storage can be unavailable in private mode; the caller still receives the token */
  }
}

export function clearAuthToken(): void {
  try {
    storage()?.removeItem(AUTH_TOKEN_KEY)
  } catch {
    /* ignore */
  }
}

export function loadAuthBaseUrl(): string {
  try {
    return storage()?.getItem(AUTH_BASE_URL_KEY) || ''
  } catch {
    return ''
  }
}

export function saveAuthBaseUrl(baseUrl: string): void {
  try {
    const store = storage()
    if (!store) return
    if (baseUrl) store.setItem(AUTH_BASE_URL_KEY, baseUrl)
    else store.removeItem(AUTH_BASE_URL_KEY)
  } catch {
    /* ignore */
  }
}

/** Normalize an operator-supplied auth server origin; throws on non-http(s) input. */
export function normalizeAuthBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('认证服务器地址无效，请填写完整地址，例如 https://auth.example.com')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('认证服务器地址需以 http:// 或 https:// 开头')
  }
  return url.href.replace(/\/+$/, '')
}

const EMAIL_LOCAL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/
const EMAIL_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const PHONE = /^1[3-9]\d{9}$/

/** Mirror the server's identifier normalization so the form can validate while typing. */
export function classifyIdentifier(raw: string): IdentifierHint {
  const value = raw.trim()
  const kind: AuthChannel = value.includes('@') ? 'email' : 'phone'
  if (!value) return { kind, valid: false, normalized: '', message: '' }
  if (kind === 'email') {
    const email = value.toLowerCase()
    const at = email.indexOf('@')
    const local = email.slice(0, at)
    const domain = email.slice(at + 1)
    const localOk = local.length > 0 && local.length <= 64 && !local.startsWith('.')
      && !local.endsWith('.') && !local.includes('..') && EMAIL_LOCAL.test(local)
    const valid = email.length <= 254 && localOk && EMAIL_DOMAIN.test(domain)
    return {
      kind,
      valid,
      normalized: valid ? email : '',
      message: valid ? '邮箱格式正确' : '请输入有效的邮箱，例如 name@example.com',
    }
  }
  const phone = value.replace(/[\s-]/g, '').replace(/^\+86/, '')
  const valid = PHONE.test(phone)
  return {
    kind,
    valid,
    normalized: valid ? phone : '',
    message: valid ? '手机号格式正确' : '请输入 11 位中国大陆手机号',
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveToken(options: AuthClientOptions, explicit?: string): string | null {
  if (explicit !== undefined) return explicit
  const configured = typeof options.token === 'function' ? options.token() : options.token
  return configured ?? loadAuthToken()
}

export class AuthClient {
  private readonly options: AuthClientOptions

  constructor(options: AuthClientOptions = {}) {
    this.options = options
  }

  private resolveBase(): string {
    const base = typeof this.options.baseUrl === 'function' ? this.options.baseUrl() : this.options.baseUrl
    return (base ?? '').trim().replace(/\/+$/, '')
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    token?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (token) headers.Authorization = `Bearer ${token}`
    const init: RequestInit = {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    }
    let response: Response
    try {
      if (this.options.bridge) {
        response = await this.options.bridge(path, init)
      } else {
        const fetcher = this.options.fetchImpl ?? globalThis.fetch.bind(globalThis)
        response = await fetcher(`${this.resolveBase()}${path}`, init)
      }
    } catch (error) {
      if (isAbortError(error)) throw error
      throw new AuthApiError(0, '无法连接认证服务，请检查服务器地址', 'network_error')
    }
    const text = await response.text()
    let parsed: unknown = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
    }
    if (!response.ok) {
      const record = isRecord(parsed) ? parsed : {}
      const detail = typeof record.detail === 'string' ? record.detail : `请求失败（HTTP ${response.status}）`
      const code = typeof record.code === 'string' ? record.code : undefined
      const rawRetry = typeof record.retry_after === 'number'
        ? record.retry_after
        : Number(response.headers.get('retry-after') ?? '')
      const retryAfter = Number.isFinite(rawRetry) && rawRetry > 0 ? rawRetry : undefined
      throw new AuthApiError(response.status, detail, code, retryAfter)
    }
    return parsed as T
  }

  config(signal?: AbortSignal): Promise<AuthConfig> {
    return this.request<AuthConfig>('GET', '/auth/config', undefined, undefined, signal)
  }

  sendCode(identifier: string, purpose: AuthPurpose, signal?: AbortSignal): Promise<SendCodeResult> {
    return this.request<SendCodeResult>('POST', '/auth/send-code', { identifier, purpose }, undefined, signal)
  }

  async verify(input: VerifyInput, signal?: AbortSignal): Promise<VerifyResult> {
    const result = await this.request<VerifyResult>('POST', '/auth/verify', input, undefined, signal)
    if (this.options.persistToken !== false) saveAuthToken(result.token)
    return result
  }

  async passwordLogin(input: { identifier: string; password: string }, signal?: AbortSignal): Promise<PasswordLoginResult> {
    const result = await this.request<PasswordLoginResult>('POST', '/auth/password-login', input, undefined, signal)
    if (this.options.persistToken !== false) saveAuthToken(result.token)
    return result
  }

  me(token?: string, signal?: AbortSignal): Promise<MeResult> {
    return this.request<MeResult>('GET', '/auth/me', undefined, this.requireToken(token), signal)
  }

  async logout(token?: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
    const used = this.requireToken(token)
    const result = await this.request<{ ok: boolean }>('POST', '/auth/logout', undefined, used, signal)
    if (this.options.persistToken !== false) clearAuthToken()
    return result
  }

  redeem(code: string, token?: string, signal?: AbortSignal): Promise<RedeemResult> {
    return this.request<RedeemResult>('POST', '/auth/redeem', { code }, this.requireToken(token), signal)
  }

  private requireToken(explicit?: string): string {
    const token = resolveToken(this.options, explicit)
    if (!token) throw new AuthApiError(401, '未登录或会话已失效', 'unauthorized')
    return token
  }
}

export function createAuthClient(options: AuthClientOptions = {}): AuthClient {
  return new AuthClient(options)
}

/** Convenience wrapper for Electron preload IPC bridges; no baseUrl or network fetch needed. */
export function createBridgedAuthClient(
  bridge: AuthBridge,
  options: Omit<AuthClientOptions, 'bridge'> = {},
): AuthClient {
  return new AuthClient({ ...options, bridge })
}
