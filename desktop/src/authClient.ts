import { authServer } from './config'
import type { DesktopAuthPasswordInput, DesktopAuthResult, DesktopAuthState, DesktopAuthUser, DesktopTestAccount, Preferences } from './types'

export interface AuthHttpResult {
  ok: boolean
  status: number
  data: unknown
  detail?: string
  code?: string
  retryAfter?: number
}

export interface AuthRequestInit {
  method?: string
  body?: unknown
  token?: string
  timeout?: number
}

const USER_ID = /^[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,127}$/

export function isDisabledResponse(data: unknown): boolean {
  const record = data && typeof data === 'object' ? data as Record<string, unknown> : null
  if (!record) return false
  const user = record.user && typeof record.user === 'object' ? record.user as Record<string, unknown> : null
  return record.disabled === true || user?.disabled === true
}

export function parseAuthUser(raw: unknown): DesktopAuthUser | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (value.disabled === true) return null
  if (typeof value.user_id !== 'string' || !USER_ID.test(value.user_id)) return null
  if (typeof value.display_name !== 'string' || !value.display_name.trim()) return null
  if (typeof value.role !== 'string' || !value.role) return null
  if (value.plan !== 'free' && value.plan !== 'pro') return null
  const nullable = (input: unknown) => input === null || input === undefined ? null : typeof input === 'string' ? input : undefined
  const email = nullable(value.email), phone = nullable(value.phone), planUntil = nullable(value.plan_until)
  if (email === undefined || phone === undefined || planUntil === undefined) return null
  const username = typeof value.username === 'string' && value.username.trim() ? value.username.trim() : null
  return {
    user_id: value.user_id, username, email, phone, display_name: value.display_name.trim(), role: value.role,
    plan: value.plan, plan_until: planUntil, is_test: value.is_test === true,
    ai_unlimited: value.ai_unlimited === true,
  }
}

export function parseTestAccount(raw: unknown): DesktopTestAccount | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (typeof value.display_name !== 'string' || typeof value.plan !== 'string') return null
  return {
    ...(typeof value.user_id === 'string' ? { user_id: value.user_id } : {}),
    ...(typeof value.email === 'string' || value.email === null ? { email: value.email as string | null } : {}),
    ...(typeof value.phone === 'string' || value.phone === null ? { phone: value.phone as string | null } : {}),
    display_name: value.display_name, plan: value.plan,
    ...(typeof value.role === 'string' ? { role: value.role } : {}),
  }
}

export function userFromResponse(data: unknown): DesktopAuthUser | null {
  if (isDisabledResponse(data)) return null
  const record = data && typeof data === 'object' ? data as { user?: unknown } : null
  return parseAuthUser(record?.user)
}

export function parseAuthConfig(raw: unknown): Pick<DesktopAuthState, 'devOtp' | 'testAccounts' | 'passwordLoginEnabled' | 'otpLoginEnabled' | 'allowSelfRegister'> {
  const cfg = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
  if (!cfg) return {}
  const out: Pick<DesktopAuthState, 'devOtp' | 'testAccounts' | 'passwordLoginEnabled' | 'otpLoginEnabled' | 'allowSelfRegister'> = {}
  if (typeof cfg.dev_otp === 'boolean') out.devOtp = cfg.dev_otp
  if (typeof cfg.password_login_enabled === 'boolean') out.passwordLoginEnabled = cfg.password_login_enabled
  if (typeof cfg.otp_login_enabled === 'boolean') out.otpLoginEnabled = cfg.otp_login_enabled
  if (typeof cfg.allow_self_register === 'boolean') out.allowSelfRegister = cfg.allow_self_register
  if (Array.isArray(cfg.test_accounts)) {
    out.testAccounts = cfg.test_accounts
      .map(parseTestAccount).filter((item): item is DesktopTestAccount => item !== null)
  }
  return out
}

export function parsePasswordLogin(input: unknown): DesktopAuthPasswordInput | null {
  if (!input || typeof input !== 'object') return null
  const value = input as Record<string, unknown>
  if (typeof value.identifier !== 'string') return null
  const identifier = value.identifier.trim()
  if (!identifier || identifier.length > 254) return null
  if (typeof value.password !== 'string' || value.password.length < 1 || value.password.length > 256) return null
  return { identifier, password: value.password }
}

const PASSWORD_CODES = new Set(['invalid_credentials', 'account_disabled', 'rate_limited', 'invalid_input', 'otp_disabled'])

export function passwordLoginFailure(status: number, rawCode?: string): { error: string; code?: string } {
  if (rawCode === 'server_unconfigured') return { error: '请先配置认证服务器', code: 'server_unconfigured' }
  const code = rawCode && PASSWORD_CODES.has(rawCode) ? rawCode : undefined
  if (code === 'otp_disabled') return { error: '当前服务器仅支持账号密码登录', code }
  if (code === 'rate_limited' || status === 429) return { error: '尝试次数过多，请稍后再试', code: 'rate_limited' }
  if (code === 'account_disabled' || status === 403) return { error: '账号已停用，请联系管理员', code: 'account_disabled' }
  if (code === 'invalid_credentials' || status === 401) return { error: '账号或密码错误', code: 'invalid_credentials' }
  if (code === 'invalid_input' || status === 400) return { error: '请输入有效的账号和密码', code: code ?? 'invalid_input' }
  if (status === 0) return { error: '无法连接认证服务，请检查服务器地址', code: 'network_error' }
  return { error: '认证服务暂不可用，请稍后重试' }
}

export interface ParsedSendCode {
  identifier: string
  purpose: 'login' | 'register'
}

export function parseSendCode(input: unknown): ParsedSendCode | null {
  if (!input || typeof input !== 'object') return null
  const value = input as Record<string, unknown>
  const identifier = typeof value.identifier === 'string' ? value.identifier.trim() : ''
  const purpose = value.purpose === 'register' ? 'register' : value.purpose === 'login' ? 'login' : null
  if (!identifier || identifier.length > 254 || !purpose) return null
  return { identifier, purpose }
}

export function parseVerifyFields(input: unknown): (ParsedSendCode & { code: string; displayName: string }) | null {
  const base = parseSendCode(input)
  if (!base) return null
  const value = input as Record<string, unknown>
  const code = typeof value.code === 'string' ? value.code.trim() : ''
  if (!/^\d{6}$/.test(code)) return null
  const display = typeof value.display_name === 'string' ? value.display_name.trim() : ''
  return { ...base, code, displayName: display }
}

export function authFailureResult(
  prefs: Pick<Preferences, 'authServerUrl' | 'relayUrl'>, activeUser: DesktopAuthUser | null,
  error: string, errorStatus?: number, errorCode?: string, retryAfter?: number,
): DesktopAuthResult {
  let server = ''
  try { server = authServer(prefs) } catch { /* withheld */ }
  return {
    loggedIn: Boolean(activeUser), mode: 'online', canEnterOffline: false, offlineReason: null,
    offlineSince: null, authServerUrl: server, user: activeUser, error,
    ...(errorStatus !== undefined ? { errorStatus } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  }
}

export async function requestAuth(
  prefs: Pick<Preferences, 'authServerUrl' | 'relayUrl'>,
  fetchImpl: typeof fetch,
  path: string,
  init: AuthRequestInit = {},
): Promise<AuthHttpResult> {
  let endpoint: string
  try {
    const server = authServer(prefs)
    if (!server) return { ok: false, status: 0, data: null, detail: '请先配置认证服务器', code: 'server_unconfigured' }
    endpoint = server + path
  } catch {
    return { ok: false, status: 0, data: null, detail: '认证服务器地址无效', code: 'invalid_server' }
  }
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  if (init.token) headers.Authorization = 'Bearer ' + init.token
  try {
    const response = await fetchImpl(endpoint, {
      method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'), headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: 'error', signal: AbortSignal.timeout(init.timeout ?? 8000),
    })
    const status = response.status
    let text: string
    try {
      text = await response.text()
    } catch {
      // A truncated/dropped response body must not hide an HTTP error status such as 401.
      if (!response.ok) return { ok: false, status, data: null, detail: `请求失败（HTTP ${status}）` }
      throw Error('认证服务响应读取失败')
    }
    let data: unknown = null
    if (text) {
      try { data = JSON.parse(text) } catch { data = null }
    }
    if (response.ok) return { ok: true, status, data }
    const record = data && typeof data === 'object' ? data as Record<string, unknown> : {}
    const detail = typeof record.detail === 'string' ? record.detail : `请求失败（HTTP ${status}）`
    const headerRetry = Number(response.headers.get('retry-after') ?? '')
    const retryAfter = typeof record.retry_after === 'number'
      ? record.retry_after
      : Number.isFinite(headerRetry) && headerRetry > 0 ? headerRetry : undefined
    return {
      ok: false, status, data, detail,
      code: typeof record.code === 'string' ? record.code : undefined,
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    }
  } catch (error) {
    const timeout = error instanceof Error && error.name === 'TimeoutError'
    return {
      ok: false, status: 0, data: null, code: timeout ? 'timeout' : 'network_error',
      detail: timeout ? '认证服务连接超时，请稍后重试' : '无法连接认证服务，请检查服务器地址',
    }
  }
}
