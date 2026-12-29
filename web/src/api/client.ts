import type {
  Avatar,
  Diff,
  Graph,
  L1,
  Me,
  Node,
  Plan,
  PlaybackMode,
  Preflight,
  RateIn,
  RateOut,
  ReviewSummary,
  SearchHit,
  SourceIn,
  SourceOut,
  VoiceSession,
} from './types'
import type { Transport } from './http'
import { loadSources, rememberSource, type SourceMeta } from './sources'

export { ApiError } from './http'

/** Every legacy (v1/v2) call the UI makes. Implemented by the live HTTP client and the in-memory mock. */
export interface LuminaApi {
  readonly mode: 'live' | 'mock'
  /** Identity scope for browser-local caches. */
  readonly userId: string
  /** Client-side registry of sources imported from this browser. */
  knownSources(): SourceMeta[]
  me(): Promise<Me>
  patchMe(avatar: Avatar): Promise<Me>
  createSource(input: SourceIn): Promise<SourceOut>
  preflight(sourceId: string): Promise<Preflight>
  plan(sourceId: string, mode: PlaybackMode): Promise<Plan>
  node(id: string): Promise<Node>
  patchNode(id: string, body: string): Promise<Node>
  addAnnotation(nodeId: string, quote: string, text: string): Promise<L1>
  deleteAnnotation(nodeId: string, annotationId: string): Promise<void>
  diff(nodeId: string, selection: string): Promise<Diff>
  acceptDiff(nodeId: string, previewId: string): Promise<Node>
  graph(): Promise<Graph>
  exportMarkdown(sourceId?: string): Promise<Blob>
  due(limit?: number): Promise<{
    items: Node[]; total?: number
    /** V14-23 additive load governance projection. */
    overdue_total?: number; daily_new_remaining?: number; estimated_minutes?: number
  }>
  startVoice(limit?: number): Promise<VoiceSession>
  rate(nodeId: string, input: RateIn): Promise<RateOut>
  summary(days?: number): Promise<ReviewSummary>
  search(q: string, limit?: number): Promise<{ hits: SearchHit[] }>
  /** WebSocket URL for /ws/tutor/{session_id}. */
  tutorUrl(sessionId: string): string
}

export function createLiveApi(t: Transport): LuminaApi {
  const { call, request } = t
  // A blank production base must not inherit the page's ?user= or ?api= query.
  const wsBase = new URL(t.base || '/', window.location.href)
  wsBase.protocol = wsBase.protocol === 'https:' ? 'wss:' : 'ws:'
  const query = t.token ? `token=${encodeURIComponent(t.token)}` : `user_id=${encodeURIComponent(t.userId)}`
  const enc = encodeURIComponent

  return {
    mode: 'live',
    get userId() {
      return t.scope
    },
    knownSources: () => (t.hasToken && !t.scope ? [] : loadSources(t.scope)),
    me: t.me,
    patchMe: (avatar) => call('PATCH', '/me', { avatar }),
    createSource: async (input) => {
      const out = await call<SourceOut>('POST', '/sources', input)
      rememberSource(t.scope, {
        id: out.source_id,
        title: input.title || out.title || input.url || '未命名资料',
        kind: input.kind,
        url: out.url ?? input.url ?? null,
      })
      return out
    },
    preflight: (id) => call('GET', `/sources/${enc(id)}/preflight`),
    plan: (id, mode) => call('GET', `/sources/${enc(id)}/plan`, undefined, { playback_mode: mode }),
    node: (id) => call('GET', `/nodes/${enc(id)}`),
    patchNode: (id, body) => call('PATCH', `/nodes/${enc(id)}`, { body }),
    addAnnotation: (id, quote, text) => call('POST', `/nodes/${enc(id)}/annotations`, { quote, text }),
    deleteAnnotation: (id, aid) => call('DELETE', `/nodes/${enc(id)}/annotations/${enc(aid)}`),
    diff: (id, selection) => call('POST', `/nodes/${enc(id)}/diff`, { selection }),
    acceptDiff: (id, preview_id) => call('POST', `/nodes/${enc(id)}/diff/accept`, { preview_id }),
    graph: () => call('GET', '/graph'),
    exportMarkdown: async (id) => {
      const response = await request('GET', '/export/markdown', undefined, id == null ? undefined : { source_id: id })
      return response.blob()
    },
    due: (limit = 20) => call('GET', '/reviews/due', undefined, { limit }),
    startVoice: (limit = 20) => call('POST', '/reviews/voice', { limit }),
    rate: (id, input) => call('POST', `/reviews/${enc(id)}/rate`, input),
    summary: (days = 7) => call('GET', '/reviews/summary', undefined, { days }),
    search: (q, limit = 20) => call('GET', '/search', undefined, { q, limit }),
    // Browser WebSocket handshakes cannot set an Authorization header.
    tutorUrl: (sid) => `${wsBase.href.replace(/\/$/, '')}/ws/tutor/${enc(sid)}?${query}`,
  }
}
