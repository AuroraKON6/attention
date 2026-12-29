import { ApiError, createTransport } from './http'
import { notifyMembershipError } from '../lib/paywall'
import { readEventStream } from './sse'
import type { SearchHitV3, SearchScope, SearchTarget } from './v3types'

const base = import.meta.env.VITE_LUMINA_API_BASE ?? (import.meta.env.PROD ? '' : '/api')
const user = new URLSearchParams(location.search).get('user') ?? import.meta.env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)

export type AgentSourceMode = 'library' | 'upload' | 'folder'

export type AgentCitation = {
  index: number
  title: string
  snippet: string
  kind?: 'library' | 'file' | 'web'
  channel?: SearchHitV3['channel']
  target?: SearchTarget
  locator?: { root_id: string; path: string }
  url?: string
  score?: number
  source_id?: string
  start_sec?: number | null
  /** V14-20 additive: full evidence passage used for per-sentence support checks. */
  passage?: string
  segments?: { target?: unknown; start?: number; end?: number; text: string }[]
}

/** V14-20 additive: evidence-window coverage; never claim full-text conclusions. */
export type AgentCoverage = {
  included_pages: number[]
  uncovered_pages: number[]
  truncated: boolean
}

export type AgentUpload = {
  upload_id: string
  name: string
  size: number
  kind: string
}

export type AgentAskBody = {
  question: string
  source: AgentSourceMode
  upload_ids?: string[]
  grant_ids?: string[]
  web_search?: boolean
  model?: string
  scope?: SearchScope
  effort?: number
  /** V14-21 additive: echo the confirmed outbound preview hash; 409 forces re-confirm. */
  context_hash?: string
}

export type AgentDone = {
  answer: string
  mode?: 'model'
  provider?: string
  model?: string
  citations?: AgentCitation[]
  hits?: SearchHitV3[]
  run_id?: string
  coverage?: AgentCoverage
  support?: { text: string; supported: boolean; chars?: number }[]
}

export type AgentStreamHandlers = {
  onMeta?: (meta: { mode?: string; model?: string; citations?: AgentCitation[]; run_id?: string }) => void
  onStatus?: (text: string) => void
  onDelta?: (text: string) => void
  onDone?: (payload: AgentDone) => void
  onError?: (payload: { detail?: string; status?: number }) => void
}

function authHeaders(json = false): Record<string, string> {
  return {
    ...(transport.token ? { Authorization: 'Bearer ' + transport.token } : { 'X-User-Id': user }),
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  }
}

async function fail(res: Response): Promise<never> {
  const data = await res.json().catch(() => null)
  if (res.status === 402) notifyMembershipError(402, data, '全库 AI 综合回答')
  const detail = data && typeof data === 'object' && typeof (data as { detail?: unknown }).detail === 'string'
    ? (data as { detail: string }).detail : res.statusText
  throw new ApiError(res.status, detail, data)
}

async function request(input: RequestInfo, init: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init)
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error
    init.signal?.throwIfAborted()
    throw new ApiError(0, 'network_error')
  }
}

export const agentApi = {
  async uploadFile(file: File, signal?: AbortSignal): Promise<AgentUpload> {
    const form = new FormData()
    form.append('file', file, file.name)
    const res = await request(`${base}/v3/agent/uploads`, {
      method: 'POST', headers: authHeaders(false), body: form, signal,
    })
    if (!res.ok) await fail(res)
    const data = await res.json() as Partial<AgentUpload>
    if (!data || typeof data.upload_id !== 'string' || typeof data.name !== 'string' ||
        typeof data.kind !== 'string' || typeof data.size !== 'number') {
      throw new ApiError(502, 'invalid_response')
    }
    return { upload_id: data.upload_id, name: data.name, size: data.size, kind: data.kind }
  },

  async askStream(body: AgentAskBody, handlers: AgentStreamHandlers, signal?: AbortSignal): Promise<void> {
    const res = await request(`${base}/v3/agent/ask/stream`, {
      method: 'POST', headers: authHeaders(true), body: JSON.stringify(body), signal,
    })
    if (!res.ok) await fail(res)
    await readEventStream(res, (event, payload) => {
      if (event === 'meta') {
        handlers.onMeta?.(payload as { mode?: string; model?: string; citations?: AgentCitation[]; run_id?: string })
        return false
      }
      if (event === 'status') {
        handlers.onStatus?.(typeof payload.text === 'string' ? payload.text : '')
        return false
      }
      if (event === 'delta') {
        handlers.onDelta?.(typeof payload.text === 'string' ? payload.text : '')
        return false
      }
      if (event === 'done') {
        handlers.onDone?.(payload as unknown as AgentDone)
        return true
      }
      if (event === 'error') {
        handlers.onError?.({
          detail: typeof payload.detail === 'string' ? payload.detail : undefined,
          status: typeof payload.status === 'number' ? payload.status : undefined,
        })
        return true
      }
      return false
    })
  },
}
