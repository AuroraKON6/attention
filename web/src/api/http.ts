import type { Me } from './types'
import { notifyMembershipError } from '../lib/paywall'

function aiFeature(path: string): string | undefined {
  if (path.includes('/vibe')) return 'Vibe 图解学习'
  if (path.includes('/studio')) return 'Studio 创作'
  if (path.includes('/search/ask')) return '全库 AI 综合回答'
  if (path.includes('/extract-concepts') || path.includes('/concepts/review')) return '提炼知识点'
  if (path.includes('/gloss')) return '划词 AI 解释'
  if (path.includes('/ai/tts')) return 'AI 语音朗读'
  if (path.includes('/study')) return 'AI 严苛打卡评分'
  if (path.includes('/ai/')) return 'AI 会员能力'
  return undefined
}

export class ApiError extends Error {
  readonly status: number
  readonly detail: unknown
  /** Whole JSON error body; a 409 carries the server's current `rev` next to `detail`. */
  readonly body: unknown
  constructor(status: number, detail: unknown, body: unknown = null) {
    super(typeof detail === 'string' ? detail : `HTTP ${status}`)
    this.status = status
    this.detail = detail
    this.body = body
  }
  get isQuota() {
    return this.status === 429
  }
  get isNetwork() {
    return this.status === 0
  }
  get isConflict() {
    return this.status === 409
  }
  /** Server revision reported with a 409, wherever the backend placed it. */
  get currentRev(): number | null {
    const pick = (v: unknown) => (v && typeof v === 'object' && typeof (v as { rev?: unknown }).rev === 'number' ? (v as { rev: number }).rev : null)
    return pick(this.body) ?? pick(this.detail)
  }
  get code(): string {
    if (typeof this.detail === 'string') return this.detail
    const c = this.detail && typeof this.detail === 'object' ? (this.detail as { code?: unknown }).code : null
    return typeof c === 'string' ? c : ''
  }
}

export type Query = Record<string, string | number | null | undefined>

export interface Transport {
  /** Identity-scoped key for browser caches (drafts, source registry). Empty until a bearer user is known. */
  readonly scope: string
  readonly hasToken: boolean
  readonly base: string
  readonly userId: string
  readonly token: string | undefined
  me(): Promise<Me>
  request(method: string, path: string, body?: unknown, query?: Query, signal?: AbortSignal): Promise<Response>
  call<T>(method: string, path: string, body?: unknown, query?: Query, signal?: AbortSignal): Promise<T>
}

// Drafts and registries are keyed by identity, but a sign-in change in another tab
// must also drop everything this tab holds in memory; only a reload does that fully.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== 'lumina_bearer_token') return
    // A new identity must never replay the previous user's topic or search on reload.
    if (window.location.hash.startsWith('#/index?')) window.history.replaceState(null, '', '#/index')
    window.location.reload()
  })
}

function identityScope(): string {
  try {
    return localStorage.getItem('lumina.identity')?.trim() || ''
  } catch {
    return ''
  }
}

let meEpoch = 0
export function invalidateMe() { meEpoch += 1 }

export function createTransport(base: string, userId: string): Transport {
  const token = localStorage.getItem('lumina_bearer_token')?.trim() || undefined
  // A URL's ?user= must never choose a signed-in user's local cache scope.
  let scope = token ? '' : userId
  let loadingMe: Promise<Me> | undefined
  let seenEpoch = 0

  function me(): Promise<Me> {
    if (!token) return call('GET', '/me')
    if (loadingMe && seenEpoch === meEpoch) return loadingMe
    seenEpoch = meEpoch
    const p = call<Me>('GET', '/me')
      .then((profile) => {
        scope = `jwt.${profile.user_id}`
        return profile
      })
      .finally(() => {
        if (loadingMe === p) loadingMe = undefined
      })
    loadingMe = p
    return p
  }

  async function request(method: string, path: string, body?: unknown, query?: Query, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (token && !scope && path !== '/me') await me()
    signal?.throwIfAborted()
    const entries = Object.entries(query ?? {}).filter(([, v]) => v != null && v !== '')
    const qs = entries.length ? `?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)]))}` : ''
    let res: Response
    try {
      res = await fetch(`${base}${path}${qs}`, {
        method,
        signal,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : { 'X-User-Id': userId }),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e
      signal?.throwIfAborted()
      throw new ApiError(0, (e as Error).message || 'network_error')
    }
    if (!res.ok) {
      const data = await res.json().catch(() => null)
      signal?.throwIfAborted()
      if (res.status === 402) notifyMembershipError(res.status, data, aiFeature(path))
      throw new ApiError(res.status, data?.detail ?? res.statusText, data)
    }
    return res
  }

  async function call<T>(method: string, path: string, body?: unknown, query?: Query, signal?: AbortSignal): Promise<T> {
    const res = await request(method, path, body, query, signal)
    return res.status === 204 ? (undefined as T) : res.json()
  }

  return {
    get scope() {
      // Desktop sessions keep the token in the main process; a non-secret identity hint scopes local caches.
      return token ? scope : identityScope() || scope
    },
    hasToken: Boolean(token),
    base,
    userId,
    token,
    me,
    request,
    call,
  }
}
