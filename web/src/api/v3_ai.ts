import { ApiError, createTransport } from './http'
import { apiMode, docs } from './index'
import type { SearchHitV3, SearchScope } from './v3types'

type Provider = 'bailian' | 'openai' | 'local'
export type Capabilities = {
  configured: boolean
  provider: Provider
  chat_model: string | null
  chat_models?: { id: string; tag?: string }[]
  vision_enabled: boolean
  tts_enabled: boolean
  embedding_enabled: boolean
  ai_mode?: 'custom' | 'relay' | 'local'
  agent_available?: boolean
  agent_route?: 'relay' | 'none'
  text_configured?: boolean
  image_configured?: boolean
  tts_configured?: boolean
}
export type Citation = {
  index: number
  title: string
  snippet: string
  channel?: SearchHitV3['channel']
  target?: SearchHitV3['target']
  kind?: 'library' | 'file' | 'web'
  locator?: { root_id: string; path: string }
  url?: string
  score?: number
  source_id?: string
  start_sec?: number | null
  /** V14-20 additive: full evidence passage for per-sentence support checks. */
  passage?: string
  /** V14-20 additive: original contiguous evidence segments with real coordinates. */
  segments?: { target?: unknown; start?: number; end?: number; text: string }[]
}
export type Concept = { title: string; summary: string; tags: string[] }
export type ConceptTarget = { doc_id: string } | { source_id: string }
export type Extraction = { mode: 'local' | 'model'; concepts: Concept[] }
export type AnswerCoverage = {
  included_pages: number[]
  uncovered_pages: number[]
  truncated: boolean
}
export type SentenceSupport = { text: string; supported: boolean; chars?: number }
export type Answer = {
  answer: string
  mode: 'local' | 'model'
  provider: Provider
  citations: Citation[]
  hits: SearchHitV3[]
  model?: string
  /** V14-20 additive: evidence coverage and per-sentence support from the backend. */
  coverage?: AnswerCoverage
  support?: SentenceSupport[]
}

const base = import.meta.env.VITE_LUMINA_API_BASE ?? (import.meta.env.PROD ? '' : '/api')
const user = new URLSearchParams(location.search).get('user') ?? import.meta.env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)

export const ai = {
  extract: async (target: ConceptTarget, limit?: number): Promise<Extraction> => {
    const max = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(0, Math.min(200, Math.round(limit))) : 0
    const result = await transport.call<Extraction>('POST', '/v3/ai/extract-concepts', target, max > 0 ? { limit: max } : undefined)
    return max > 0 ? { ...result, concepts: result.concepts.slice(0, max) } : result
  },
  review: (target: ConceptTarget, concepts: Concept[]) =>
    transport.call('POST', '/v3/ai/concepts/review', { ...target, concepts }),

  async capabilities(): Promise<Capabilities> {
    if (apiMode === 'live') return transport.call('GET', '/v3/ai/capabilities')
    return { configured: false, provider: 'local', chat_model: null, chat_models: [], vision_enabled: false, tts_enabled: false, embedding_enabled: false }
  },

  async ask(query: string, scope: SearchScope, opts?: AbortSignal | { signal?: AbortSignal; model?: string; context_hash?: string }): Promise<Answer> {
    const options = opts instanceof AbortSignal ? { signal: opts } : opts ?? {}
    options.signal?.throwIfAborted()
    const body = { query, scope, ...(options.model ? { model: options.model } : {}),
      ...(options.context_hash ? { context_hash: options.context_hash } : {}) }
    if (apiMode === 'live') return transport.call('POST', '/v3/search/ask', body, undefined, options.signal)
    const hits = await docs.search(query, scope, 8)
    options.signal?.throwIfAborted()
    const citations = hits.map((hit, i) => ({ ...hit, index: i + 1, title: hit.title ?? '示例资料' }))
    const answer = citations.map(c => '• ' + c.snippet + ' [' + c.index + ']').join('\n')
    return { answer, mode: 'local', provider: 'local', citations, hits, model: 'local' }
  },

  async speech(text: string): Promise<Blob> {
    if (apiMode === 'mock') throw new ApiError(503, 'tts_unconfigured')
    const response = await transport.request('POST', '/v3/ai/tts', { text })
    return response.blob()
  },
}
