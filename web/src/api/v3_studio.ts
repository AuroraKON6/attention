import { ApiError, createTransport } from './http'
import { apiMode } from './index'
import { notifyMembershipError } from '../lib/paywall'

/** Wire types for `/v3/studio`. Artifact `content` follows the frozen kind schemas. */
export type SourceKind = 'note' | 'pdf' | 'article' | 'video' | 'text'
export type StudioKind =
  | 'audio' | 'slides' | 'video' | 'mindmap' | 'report'
  | 'flashcards' | 'quiz' | 'infographic' | 'website' | 'comic'
export type JobMode = 'generate' | 'draft' | 'outline'
export type WorkStatus = 'draft' | 'outline_ready' | 'running' | 'ready' | 'failed'
export type SlideLayout = 'cover' | 'agenda' | 'comparison' | 'metrics' | 'process' | 'text_image' | 'summary'
export type SlideVisual = {
  kind: 'image' | 'diagram'
  asset_id?: string | null
  image_url?: string | null
  diagram?: unknown
}
export type ChatPreset = 'free' | 'summary' | 'plain' | 'quiz' | 'cheatsheet' | 'traps'
export type ReportStyle = 'guide' | 'cheatsheet' | 'traps' | 'outline'
export type ChatMessage = { role: 'user' | 'assistant'; content: string }

export type StudioSource = {
  ref: string
  kind: SourceKind
  title: string
  chars: number
  updated_at: string | null
}

export type StudioCitation = { index: number; ref: string; kind: SourceKind; title: string }
export type StudioMeta = { citations: StudioCitation[]; context_chars: number; sources_used: number }

export type StudioCapabilities = {
  configured: boolean
  provider: string
  chat_model: string | null
  vision_enabled: boolean
  tts_enabled: boolean
  embedding_enabled: boolean
  image_enabled?: boolean
  image_model?: string | null
  asr_enabled?: boolean
  note_context_limit?: number
  studio_context_limit?: number
  text_configured?: boolean
  image_configured?: boolean
  tts_configured?: boolean
}

export type StudioChannel = 'text' | 'image' | 'speech'
export type ChannelMode = 'local' | 'model' | 'none'

export type StudioArtifactSummary = {
  id: string
  studio_kind: StudioKind
  title: string
  /** V14-14: "mixed" when text is local but image or speech goes to the cloud. */
  mode: 'local' | 'model' | 'mixed'
  source_count: number
  created_at: string
  summary: string
  source_refs?: string[]
  schema_version?: number
  status?: WorkStatus
  rev?: number
  updated_at?: string
  estimated_calls?: number
  actual_calls?: number
  error?: string | null
}

export type StudioArtifact = StudioArtifactSummary & { source_refs: string[]; content: unknown }

export type WorkSummary = StudioArtifactSummary & {
  status: WorkStatus
  rev: number
  schema_version: number
  updated_at: string
  estimated_calls: number
  actual_calls: number
  error: string | null
  source_refs: string[]
  /** V14-14 additive per-channel reconciliation; absent on older backends. */
  mode_by_channel?: Partial<Record<StudioChannel, ChannelMode>>
  actual_calls_by_channel?: Partial<Record<StudioChannel, number>>
  usage_json?: unknown
}

export type SelfRating = null | 'pending' | 'met' | 'needs_review'
export type QuizAnswerState = {
  picked: number[]
  text: string
  submitted: boolean
  self_rating: SelfRating
}
export type QuizProgress = {
  cursor: number
  answers: Record<string, QuizAnswerState>
}
export type ReportProgress = {
  completed_checkpoint_ids: string[]
}
export type WorkProgress = {
  quiz: QuizProgress | null
  report: ReportProgress | null
}
export type Enrollment = {
  content_rev: number
  indices: number[]
  source_id: string
}
export type NoteSave = { doc_id: string; title: string }

export type Work = WorkSummary & {
  content: unknown
  config_json: unknown
  outline_json: unknown
  content_rev?: number
  progress_json?: WorkProgress | null
  enrollments?: Enrollment[]
  note_save?: NoteSave | null
}

export type StudioAccount = {
  plan: string
  ai_used: number
  ai_limit: number
  ai_day: string
  ai_unlimited: boolean
  ai_unavailable?: boolean
  plan_until?: string | null
  storage_bytes?: number
  storage_limit_bytes?: number
}

export type JobRequest = {
  studio_kind: StudioKind
  mode?: JobMode
  source_refs?: string[]
  source_ids?: string[]
  doc_ids?: string[]
  title?: string | null
  instruction?: string | null
  options?: unknown
}

export type ConfigPatch = {
  base_rev: number
  title?: string | null
  instruction?: string | null
  options?: unknown
  source_refs?: string[]
  source_ids?: string[]
  doc_ids?: string[]
}

export type OutlinePatch = { base_rev: number; outline: unknown }
export type RenderRequest = { base_rev: number }
export type ExportFile = { blob: Blob; filename: string }

export type ChatHandlers = {
  onMeta?: (meta: StudioMeta) => void
  onDelta?: (text: string) => void
  onDone?: (done: { mode: string; reply: string }) => void
  onError?: (detail: string) => void
}

export type ChatBody = {
  source_refs: string[]
  messages: ChatMessage[]
  preset?: ChatPreset
  stream?: boolean
}

export type GenerateBody = {
  studio_kind: StudioKind
  source_refs: string[]
  title?: string
  instruction?: string
  options?: { report_style?: ReportStyle; use_image_model?: boolean }
}

export const KIND_LABEL: Record<StudioKind, string> = {
  audio: '音频概览',
  slides: '演示文稿',
  video: '视频概览',
  mindmap: '思维导图',
  report: '报告',
  flashcards: '闪卡',
  quiz: '测验',
  infographic: '信息图',
  website: '网站',
  comic: '漫画',
}

const env = import.meta.env
const base = env.VITE_LUMINA_API_BASE ?? (env.PROD ? '' : '/api')
const user = new URLSearchParams(location.search).get('user') ?? env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)

const MOCK_CAPS: StudioCapabilities = {
  configured: false,
  provider: 'local',
  chat_model: null,
  vision_enabled: false,
  tts_enabled: false,
  embedding_enabled: false,
  image_enabled: false,
  image_model: null,
  asr_enabled: false,
  note_context_limit: 60000,
  studio_context_limit: 100000,
}

function authHeaders(json = false): Record<string, string> {
  return {
    ...(transport.token ? { Authorization: 'Bearer ' + transport.token } : { 'X-User-Id': user }),
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  }
}

async function fail(res: Response): Promise<never> {
  const data = await res.json().catch(() => null)
  if (res.status === 402) notifyMembershipError(res.status, data, 'Studio 创作')
  throw new ApiError(res.status, data?.detail ?? res.statusText, data)
}

async function live<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  try {
    return await transport.call<T>(method, path, body, undefined, signal)
  } catch (err) {
    if (err instanceof ApiError && err.status === 402) notifyMembershipError(err.status, err.body, 'Studio 创作')
    throw err
  }
}

function filenameOf(res: Response, fallback: string) {
  const disposition = res.headers.get('Content-Disposition') ?? ''
  const star = disposition.match(/filename\*=UTF-8''([^;]+)/i)
  if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')) } catch { /* fall through */ } }
  const plain = disposition.match(/filename="?([^";]+)"?/i)
  return plain ? plain[1] : fallback
}

async function exportFile(path: string, fallback: string, signal?: AbortSignal): Promise<ExportFile> {
  const res = await fetch(base + path, { headers: authHeaders(), signal })
  if (!res.ok) await fail(res)
  return { blob: await res.blob(), filename: filenameOf(res, fallback) }
}

function pack(messages: ChatMessage[]): ChatMessage[] {
  const clean = messages
    .map((m) => ({ role: m.role, content: Array.from(m.content.trim()).slice(0, 4000).join('') }))
    .filter((m) => /\S/.test(m.content))
  let tail = clean.slice(-20)
  while (tail.length && tail[tail.length - 1].role !== 'user') tail = tail.slice(0, -1)
  if (!tail.length) throw new ApiError(422, 'user_required')
  return tail
}

function refsOf(refs: string[]): string[] {
  const out = refs.filter((ref) => /^(doc|src):[^\s:]+$/.test(ref)).slice(0, 50)
  if (!out.length) throw new ApiError(422, 'source_not_found')
  return out
}

async function readSSE(res: Response, handlers: ChatHandlers) {
  const type = res.headers.get('content-type') ?? ''
  if (type.includes('application/json')) {
    const data = await res.json()
    handlers.onMeta?.(data)
    if (data.reply) handlers.onDone?.(data)
    return
  }
  const reader = res.body?.getReader()
  if (!reader) throw new ApiError(502, 'empty_stream')
  const dec = new TextDecoder()
  let buf = ''
  const emit = (block: string) => {
    let event = 'message'
    const data: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).trim())
    }
    if (!data.length) return
    const payload = JSON.parse(data.join('\n'))
    if (event === 'meta') handlers.onMeta?.(payload)
    else if (event === 'delta') handlers.onDelta?.(String(payload.text ?? ''))
    else if (event === 'done') handlers.onDone?.(payload)
    else if (event === 'error') handlers.onError?.(String(payload.detail ?? 'upstream_failed'))
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const parts = buf.split(/\r?\n\r?\n/)
      buf = parts.pop() ?? ''
      for (const part of parts) emit(part)
    }
    if (buf.trim()) emit(buf)
  } finally {
    reader.releaseLock()
  }
}

async function local() {
  return import('../views/studio/mockStudio')
}

function assetPath(url: string) {
  if (url.startsWith('/v3/')) return url
  const id = url.split('/').filter(Boolean).pop() || url
  return '/v3/studio/assets/' + encodeURIComponent(id)
}

function aborted() {
  return new DOMException('aborted', 'AbortError')
}

/** Mock 没有浏览器 fetch，这里在已中止或中止发生时抛出 AbortError。 */
function withSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  if (signal.aborted) return Promise.reject(aborted())
  return new Promise<T>((resolve, reject) => {
    let stopped = false
    const onAbort = () => { stopped = true }
    signal.addEventListener('abort', onAbort, { once: true })
    const done = () => signal.removeEventListener('abort', onAbort)
    work.then(
      (value) => { done(); if (stopped) reject(aborted()); else resolve(value) },
      (err) => { done(); reject(stopped ? aborted() : err) },
    )
  })
}

export const studio = {
  capabilities(): Promise<StudioCapabilities> {
    if (apiMode !== 'live') return Promise.resolve(MOCK_CAPS)
    return transport.call('GET', '/v3/ai/capabilities')
  },

  async sources(): Promise<{ items: StudioSource[] }> {
    if (apiMode !== 'live') return (await local()).mockSources()
    return transport.call('GET', '/v3/studio/sources')
  },

  async chat(body: ChatBody, handlers: ChatHandlers, signal?: AbortSignal) {
    const payload = { ...body, source_refs: refsOf(body.source_refs), messages: pack(body.messages), stream: body.stream ?? true }
    if (apiMode !== 'live') return (await local()).mockChat(payload, handlers, signal)
    const res = await fetch(base + '/v3/studio/chat', {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify(payload),
      signal,
    })
    if (!res.ok) await fail(res)
    await readSSE(res, handlers)
  },

  async create(body: GenerateBody, signal?: AbortSignal): Promise<StudioArtifact> {
    if (signal?.aborted) throw aborted()
    const payload = { ...body, source_refs: refsOf(body.source_refs) }
    if (apiMode !== 'live') {
      const mod = await local()
      if (signal?.aborted) throw aborted()
      return withSignal(mod.mockCreate(payload, signal), signal)
    }
    const res = await fetch(base + '/v3/studio/artifacts', {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify(payload),
      signal,
    })
    if (!res.ok) await fail(res)
    return res.json()
  },

  async artifacts(): Promise<{ items: StudioArtifactSummary[] }> {
    if (apiMode !== 'live') return (await local()).mockList()
    return transport.call('GET', '/v3/studio/artifacts')
  },

  async artifact(id: string, signal?: AbortSignal): Promise<StudioArtifact> {
    if (signal?.aborted) throw aborted()
    if (apiMode !== 'live') {
      const mod = await local()
      if (signal?.aborted) throw aborted()
      return withSignal(mod.mockGet(id, signal), signal)
    }
    const res = await fetch(base + '/v3/studio/artifacts/' + encodeURIComponent(id), {
      headers: authHeaders(),
      signal,
    })
    if (!res.ok) await fail(res)
    return res.json()
  },

  async remove(id: string): Promise<void> {
    if (apiMode !== 'live') return (await local()).mockDelete(id)
    await transport.call('DELETE', '/v3/studio/artifacts/' + encodeURIComponent(id))
  },

  async media(id: string, signal?: AbortSignal): Promise<Blob> {
    if (signal?.aborted) throw aborted()
    if (apiMode !== 'live') {
      const mod = await local()
      if (signal?.aborted) throw aborted()
      return withSignal(mod.mockMedia(id), signal)
    }
    const res = await fetch(base + '/v3/studio/artifacts/' + encodeURIComponent(id) + '/media', {
      headers: authHeaders(),
      signal,
    })
    if (!res.ok) await fail(res)
    return res.blob()
  },

  async asset(url: string, signal?: AbortSignal): Promise<Blob> {
    if (signal?.aborted) throw aborted()
    if (apiMode !== 'live') {
      const mod = await local()
      if (signal?.aborted) throw aborted()
      return withSignal(mod.mockAsset(url), signal)
    }
    const res = await fetch(base + assetPath(url), { headers: authHeaders(), signal })
    if (!res.ok) await fail(res)
    return res.blob()
  },

  async saveNote(id: string, mode: 'open_or_create' | 'copy' = 'open_or_create'): Promise<{
    doc_id: string; title: string; already_saved: boolean; rev: number
  }> {
    if (apiMode !== 'live') return (await local()).mockSave(id, mode)
    return transport.call('POST', '/v3/studio/artifacts/' + encodeURIComponent(id) + '/save-note', { mode })
  },

  async enroll(id: string, indices?: number[]): Promise<{
    source_id: string; enrolled: number; already_enrolled: boolean; rev: number
  }> {
    const path = '/v3/studio/artifacts/' + encodeURIComponent(id) + '/enroll-fsrs'
    if (apiMode !== 'live') return (await local()).mockEnroll(id, indices)
    return transport.call('POST', path, indices ? { indices } : {})
  },

  async updateProgress(id: string, baseRev: number, progress: WorkProgress, signal?: AbortSignal): Promise<Work> {
    if (signal?.aborted) throw aborted()
    if (apiMode !== 'live') {
      const mod = await local()
      return withSignal(mod.mockUpdateProgress(id, { base_rev: baseRev, progress }), signal)
    }
    return live<Work>('PATCH', '/v3/studio/works/' + encodeURIComponent(id) + '/progress',
      { base_rev: baseRev, progress }, signal)
  },

  async account(signal?: AbortSignal): Promise<StudioAccount> {
    if (apiMode !== 'live') return { plan: 'pro', ai_used: 12, ai_limit: 100, ai_day: new Date().toISOString().slice(0, 10), ai_unlimited: false }
    const me = await live<{ plan?: string; ai_used?: number; ai_limit?: number; ai_day?: string; ai_unlimited?: boolean; ai_unavailable?: boolean; plan_until?: string | null; storage_bytes?: number; storage_limit_bytes?: number }>('GET', '/me', undefined, signal)
    return {
      plan: me.plan ?? 'free',
      ai_used: Math.max(0, Math.round(me.ai_used ?? 0)),
      ai_limit: Math.max(0, Math.round(me.ai_limit ?? 0)),
      ai_day: me.ai_day ?? '',
      ai_unlimited: me.ai_unlimited === true,
      ai_unavailable: me.ai_unavailable === true,
      plan_until: me.plan_until ?? null,
      storage_bytes: me.storage_bytes,
      storage_limit_bytes: me.storage_limit_bytes,
    }
  },

  async createJob(body: JobRequest, signal?: AbortSignal): Promise<Work> {
    if (signal?.aborted) throw aborted()
    const payload: JobRequest = {
      ...body,
      mode: body.mode ?? 'generate',
      source_refs: refsOf(body.source_refs ?? []),
      ...(body.instruction?.trim() ? { instruction: body.instruction.trim().slice(0, 500) } : { instruction: null }),
    }
    if (apiMode !== 'live') {
      const mod = await local()
      if (signal?.aborted) throw aborted()
      return withSignal(mod.mockJob(payload, signal), signal)
    }
    return live<Work>('POST', '/v3/studio/jobs', payload, signal)
  },

  async work(id: string, signal?: AbortSignal): Promise<Work> {
    if (signal?.aborted) throw aborted()
    if (apiMode !== 'live') {
      const mod = await local()
      if (signal?.aborted) throw aborted()
      return withSignal(mod.mockWork(id), signal)
    }
    return live<Work>('GET', '/v3/studio/works/' + encodeURIComponent(id), undefined, signal)
  },

  async patchConfig(id: string, body: ConfigPatch, signal?: AbortSignal): Promise<Work> {
    if (signal?.aborted) throw aborted()
    const payload: ConfigPatch = {
      ...body,
      ...(body.source_refs ? { source_refs: refsOf(body.source_refs) } : {}),
      ...(body.instruction !== undefined ? { instruction: body.instruction?.trim().slice(0, 500) || null } : {}),
    }
    if (apiMode !== 'live') {
      const mod = await local()
      return withSignal(mod.mockPatchConfig(id, payload), signal)
    }
    return live<Work>('PATCH', '/v3/studio/works/' + encodeURIComponent(id) + '/config', payload, signal)
  },

  async patchOutline(id: string, body: OutlinePatch, signal?: AbortSignal): Promise<Work> {
    if (signal?.aborted) throw aborted()
    if (apiMode !== 'live') {
      const mod = await local()
      return withSignal(mod.mockPatchOutline(id, body), signal)
    }
    return live<Work>('PATCH', '/v3/studio/works/' + encodeURIComponent(id) + '/outline', body, signal)
  },

  async render(id: string, body: RenderRequest, signal?: AbortSignal): Promise<Work> {
    if (signal?.aborted) throw aborted()
    if (apiMode !== 'live') {
      const mod = await local()
      return withSignal(mod.mockRender(id, body), signal)
    }
    return live<Work>('POST', '/v3/studio/works/' + encodeURIComponent(id) + '/render', body, signal)
  },

  async exportPptx(id: string, signal?: AbortSignal): Promise<ExportFile> {
    if (signal?.aborted) throw aborted()
    if (apiMode !== 'live') {
      const mod = await local()
      if (signal?.aborted) throw aborted()
      const blob = await withSignal(mod.mockMedia(id), signal)
      return { blob, filename: 'attention-slides.pptx' }
    }
    return exportFile('/v3/studio/works/' + encodeURIComponent(id) + '/export.pptx', 'attention-slides.pptx', signal)
  },

  async exportHtml(id: string, signal?: AbortSignal): Promise<ExportFile> {
    if (signal?.aborted) throw aborted()
    if (apiMode !== 'live') {
      const mod = await local()
      if (signal?.aborted) throw aborted()
      const row = await withSignal(mod.mockWork(id), signal)
      const content = row.content as { html?: string } | null
      return { blob: new Blob([content?.html ?? '<!doctype html><title>website</title>'], { type: 'text/html' }), filename: 'attention-website.html' }
    }
    return exportFile('/v3/studio/works/' + encodeURIComponent(id) + '/export.html', 'attention-website.html', signal)
  },
}

export function contextLabel(limit?: number) {
  const n = limit && limit > 0 ? limit : 100_000
  if (n >= 100_000) return '支持 10 万字长上下文'
  if (n % 10_000 === 0) return `支持 ${n / 10_000} 万字长上下文`
  return `支持 ${n.toLocaleString('zh-CN')} 字长上下文`
}

export function openNoteRef(ref: string, kind: string) {
  if (kind === 'note' && ref.startsWith('doc:')) return ref.slice(4)
  return null
}
