import { api, apiMode } from '../api'
import type { Me } from '../api/types'
import { study } from '../api/v3_study'
import { normalizeAuthUser } from './authUser'

export type OfflineReason = 'network' | 'timeout' | 'server_5xx'

export interface DesktopAuthStateLike {
  loggedIn?: boolean
  mode?: 'online' | 'offline'
  user?: unknown
  devOtp?: boolean
  error?: string
  errorStatus?: number
  errorCode?: string
  canEnterOffline?: boolean
  offlineReason?: string | null
  offlineSince?: string | null
  authServerUrl?: string
}

export interface DesktopAuthBridge {
  authState?: () => Promise<DesktopAuthStateLike>
  authEnterOffline?: () => Promise<DesktopAuthStateLike>
  authRetryOnline?: () => Promise<DesktopAuthStateLike>
  authLogout?: () => Promise<unknown>
  authRedeem?: (code: string) => Promise<unknown>
  uiPrefsLoad?: (userId: string) => Promise<unknown>
  onAuthState?: (listener: (state: DesktopAuthStateLike) => void) => () => void
}

export interface AuthSessionMarker {
  user: import('./app').AuthUserSummary
  server: string
  devOtp?: boolean
}

export const OFFLINE_REASONS: readonly OfflineReason[] = ['network', 'timeout', 'server_5xx']
export const OFFLINE_AI_MESSAGE = 'AI 需要联网，当前仅可使用本机学习功能'
export const SESSION_KEY = 'lumina.auth.session'
export const IDENTITY_KEY = 'lumina.identity'

export function desktopBridge(): DesktopAuthBridge | undefined {
  return typeof window === 'undefined' ? undefined : (window as Window & { attentionDesktop?: DesktopAuthBridge }).attentionDesktop
}

/** Only an explicit desktop signal with an allowed transport failure may offer offline entry. */
export function offlineEntryAllowed(state: DesktopAuthStateLike | null | undefined): boolean {
  if (!state || state.mode === 'offline') return false
  if (state.canEnterOffline !== true) return false
  if (state.errorStatus === 401 || state.errorStatus === 403) return false
  return OFFLINE_REASONS.includes(state.offlineReason as OfflineReason)
}

export async function enterOffline(): Promise<DesktopAuthStateLike | null> {
  const bridge = desktopBridge()
  if (!bridge?.authEnterOffline) return null
  return bridge.authEnterOffline()
}

export async function hydrateDesktopPrefs(userId: string): Promise<void> {
  if (!desktopBridge()?.uiPrefsLoad) return
  try {
    const { hydrateDesktopUiPrefs } = await import('../theme/prefsBridge')
    await hydrateDesktopUiPrefs(userId)
  } catch { /* best-effort hydration */ }
}

export function authBase(marker?: AuthSessionMarker | null): string {
  return (marker?.server || localStorage.getItem('lumina.auth.baseUrl') || '').replace(/\/+$/, '')
}

export function readMarker(): AuthSessionMarker | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { user?: unknown; server?: unknown; devOtp?: unknown }
    const user = normalizeAuthUser(parsed.user)
    return user ? { user, server: typeof parsed.server === 'string' ? parsed.server : '', devOtp: parsed.devOtp === true } : null
  } catch {
    return null
  }
}

export function writeMarker(marker: AuthSessionMarker): void {
  try { localStorage.setItem(SESSION_KEY, JSON.stringify(marker)) } catch { /* storage may be blocked */ }
}

export function setIdentity(userId: string | null): void {
  try { userId ? localStorage.setItem(IDENTITY_KEY, 'jwt.' + userId) : localStorage.removeItem(IDENTITY_KEY) } catch { /* ignore */ }
}

export function clearAuthStorage(): void {
  try {
    for (const key of ['lumina_bearer_token', 'lumina.auth.token', SESSION_KEY, IDENTITY_KEY]) localStorage.removeItem(key)
  } catch { /* ignore */ }
}

export type MarkerCheck = { ok: true; user: import('./app').AuthUserSummary } | { ok: false; invalid: boolean }

/** Registry session marker must re-validate against the auth relay; stale markers never self-authorize. */
export async function validateMarker(token: string, marker: AuthSessionMarker): Promise<MarkerCheck> {
  const base = authBase(marker)
  try {
    const response = await fetch(base + '/auth/me', {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
    if (response.status === 401 || response.status === 403) return { ok: false, invalid: true }
    if (!response.ok) return { ok: false, invalid: false }
    const user = normalizeAuthUser(((await response.json().catch(() => null)) as { user?: unknown } | null)?.user)
    if (!user) return { ok: false, invalid: false }
    return { ok: true, user }
  } catch {
    return { ok: false, invalid: false }
  }
}

export async function readProfile(): Promise<Me> {
  const profile = await api.me()
  if (apiMode !== 'live') return profile
  const benefits = await study.benefits().catch(() => null)
  if (!benefits) return profile
  return {
    ...profile, plan: benefits.plan, plan_until: benefits.plan_until,
    ai_used: benefits.ai_used, ai_limit: benefits.ai_limit, ai_day: benefits.ai_day,
    ai_unlimited: benefits.ai_unlimited === true,
    storage_bytes: benefits.storage_bytes, storage_limit_bytes: benefits.storage_limit_bytes,
  }
}

// Offline runtime fetch/WebSocket guard: AI surfaces never reach the network or fake success.
let offlineRuntime = false
let guardsInstalled = false
let rawFetch: typeof window.fetch | undefined
let NativeWebSocket: typeof WebSocket | undefined

function isOfflineAiPath(pathname: string): boolean {
  const path = pathname.replace(/^\/api(?=\/v3|\/ai)/, '')
  return /^\/(?:v3\/(?:ai|studio|vibe|agent|concepts|search\/ask|graph\/(?:insight|index-note)|documents\/[^/]+\/(?:gloss|recall-check))|ai\/)/.test(path)
}

export function setOfflineRuntime(on: boolean): void {
  offlineRuntime = on
  if (!on || guardsInstalled || typeof window === 'undefined') return
  guardsInstalled = true
  rawFetch = window.fetch.bind(window)
  NativeWebSocket = window.WebSocket
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (offlineRuntime) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      try {
        if (isOfflineAiPath(new URL(url, location.origin).pathname)) {
          return new Response(JSON.stringify({ detail: OFFLINE_AI_MESSAGE }), {
            status: 503, headers: { 'Content-Type': 'application/json' },
          })
        }
      } catch { /* malformed URL falls through */ }
    }
    return rawFetch!(input, init)
  }
  if (NativeWebSocket) {
    const Native = NativeWebSocket
    class OfflineGuardWebSocket extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        if (offlineRuntime && /\/ws\//.test(String(url))) throw new Error(OFFLINE_AI_MESSAGE)
        super(url, protocols)
      }
    }
    window.WebSocket = OfflineGuardWebSocket as typeof WebSocket
  }
}
