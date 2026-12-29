import { ApiError, createTransport } from './http'
import type { SearchScope, SearchTarget } from './v3types'
import type { VibeBlock, VibeMark } from '../views/vibe/parser'
import { notifyMembershipError } from '../lib/paywall'

const base = import.meta.env.VITE_LUMINA_API_BASE ?? (import.meta.env.PROD ? '' : '/api')
const user = new URLSearchParams(location.search).get('user') ?? import.meta.env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)

export type VibeAnchor = VibeMark & { qa: string }
export type VibeCitation = {
  index: number
  title: string
  channel: 'document' | 'source' | 'node' | 'annotation'
  snippet: string
  target: SearchTarget
}
export type VibeQA = {
  id: string
  at: string
  q: string
  thread: string
  anchor: VibeAnchor | null
  retell: { qa: string } | null
  color: string | null
  model: string
  mode: 'model' | 'local'
  blocks: VibeBlock[]
  citations: VibeCitation[]
  interrupted: boolean
  marks: VibeMark[]
  qmarks: VibeMark[]
}
export type VibeTopic = {
  id: string
  title: string
  scope: string
  brief: string
  starters: string[]
  preparing: boolean
  created_at: string
  updated_at: string
  qas: VibeQA[]
}
export type VibeTopicSummary = {
  id: string
  title: string
  scope: string
  count: number
  last: string
  at: string
  preparing: boolean
}
export type VibeMentalModel = {
  topic_id: string
  topic_title: string
  qa_id: string
  thread: string
  block_index: number
  title: string
  alt: string
  svg: string
  kept_at: string
}
export type VibeAsk = {
  question: string
  thread?: string
  anchor?: VibeAnchor | null
  retell?: { qa: string } | null
  card?: boolean
  model?: string | null
  scope?: SearchScope
  effort?: number
  source?: 'library' | 'upload' | 'folder'
  upload_ids?: string[]
  grant_ids?: string[]
  web_search?: boolean
}
export type VibeSuggestions = {
  items: string[]
  empty_library: boolean
  source: 'empty' | 'ai' | 'library'
  basis_count: number
}
export type VibeHandlers = {
  onMeta?: (meta: { topic_id?: string; thread?: string; mode?: string; model?: string; citations?: VibeCitation[] }) => void
  onStatus?: (text: string) => void
  onDelta?: (text: string) => void
  onDone?: (payload: { qa: VibeQA; topic_meta?: { title?: string; scope?: string; starters?: string[]; preparing?: boolean }; mode?: string; model?: string }) => void
  onError?: (payload: { detail?: string; qa?: VibeQA }) => void
}

function authHeaders(json = false): Record<string, string> {
  return {
    ...(transport.token ? { Authorization: 'Bearer ' + transport.token } : { 'X-User-Id': user }),
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  }
}

async function fail(res: Response): Promise<never> {
  const data = await res.json().catch(() => null)
  if (res.status === 402) notifyMembershipError(res.status, data, 'Vibe 图解学习')
  throw new ApiError(res.status, data?.detail ?? res.statusText, data)
}

async function readSSE(res: Response, handlers: VibeHandlers) {
  const reader = res.body?.getReader()
  if (!reader) throw new ApiError(502, 'empty_stream')
  const dec = new TextDecoder()
  let buf = ''
  const emit = (block: string) => {
    let event = 'message'
    const data: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    }
    if (!data.length) return false
    const payload = JSON.parse(data.join('\n')) as Record<string, unknown>
    if (event === 'meta') handlers.onMeta?.(payload)
    else if (event === 'status') handlers.onStatus?.(String(payload.text ?? ''))
    else if (event === 'delta') handlers.onDelta?.(String(payload.text ?? ''))
    else if (event === 'done') { handlers.onDone?.(payload as Parameters<NonNullable<VibeHandlers['onDone']>>[0]); return true }
    else if (event === 'error') { handlers.onError?.(payload as { detail?: string; qa?: VibeQA }); return true }
    return false
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const parts = buf.split(/\r?\n\r?\n/)
      buf = parts.pop() ?? ''
      for (const part of parts) if (emit(part)) return
    }
    if (!buf.trim() || !emit(buf)) throw new ApiError(502, 'incomplete_stream')
  } finally {
    reader.releaseLock()
  }
}

const enc = (id: string) => encodeURIComponent(id)

export const vibe = {
  list: (signal?: AbortSignal) =>
    transport.call<{ topics: VibeTopicSummary[]; models: VibeMentalModel[] }>('GET', '/v3/vibe/topics', undefined, undefined, signal),

  suggestions: (refresh = false, signal?: AbortSignal) =>
    transport.call<VibeSuggestions>('GET', '/v3/vibe/suggestions', undefined,
      refresh ? { refresh: 1 } : undefined, signal),

  get: (id: string, signal?: AbortSignal) =>
    transport.call<{ topic: VibeTopic }>('GET', `/v3/vibe/topics/${enc(id)}`, undefined, undefined, signal),

  create: (question: string, signal?: AbortSignal) =>
    transport.call<{ topic: VibeTopic }>('POST', '/v3/vibe/topics', { question }, undefined, signal),

  remove: (id: string, signal?: AbortSignal) =>
    transport.call<void>('DELETE', `/v3/vibe/topics/${enc(id)}`, undefined, undefined, signal),

  async ask(id: string, body: VibeAsk, handlers: VibeHandlers, signal?: AbortSignal) {
    const res = await fetch(`${base}/v3/vibe/topics/${enc(id)}/ask`, {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify({
        question: body.question,
        thread: body.thread ?? '',
        anchor: body.anchor ?? null,
        retell: body.retell ?? null,
        card: body.card ?? false,
        model: body.model ?? null,
        scope: body.scope ?? 'all',
        effort: body.effort ?? 1,
        source: body.source ?? 'library',
        upload_ids: body.upload_ids ?? [],
        grant_ids: body.grant_ids ?? [],
        web_search: body.web_search ?? false,
      }),
      signal,
    })
    if (!res.ok) await fail(res)
    await readSSE(res, handlers)
  },

  patch: (id: string, qaId: string, body: { marks?: VibeMark[]; qmarks?: VibeMark[]; color?: string | null; keep_block?: { index: number; kept: boolean } }, signal?: AbortSignal) =>
    transport.call<{ qa: VibeQA }>('PATCH', `/v3/vibe/topics/${enc(id)}/qa/${enc(qaId)}`, body, undefined, signal),

  removeThread: (id: string, threadId: string, signal?: AbortSignal) =>
    transport.call<{ deleted_ids: string[] }>('DELETE', `/v3/vibe/topics/${enc(id)}/threads/${enc(threadId)}`, undefined, undefined, signal),

  saveNote: (id: string, thread = '', signal?: AbortSignal) =>
    transport.call<{ doc_id: string; title: string }>('POST', `/v3/vibe/topics/${enc(id)}/save-note`, { thread }, undefined, signal),
}
