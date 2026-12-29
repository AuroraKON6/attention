// Mirrors docs/BACKEND_CONTRACT.md §4–§5. Keep field names identical to the wire format.

export type Health = 'solid' | 'fading' | 'blindspot'
export type PlaybackMode = 'full' | 'smart_skip' | 'digest'
export type SourceKind = 'course' | 'markdown' | 'text'
export type Rating = 1 | 2 | 3 | 4

export interface Persona {
  name: string
  style: string
}

export interface Avatar {
  vrm_url: string
  voice_id: string
  persona: Persona
}

export interface Me {
  user_id: string
  plan: string
  quota_month: string
  voice_limit_sec: number
  voice_used_sec: number
  ai_unlimited?: boolean
  avatar: Avatar
  /** v1.2.0 additive benefits mirrored from `/v3/entitlements`. */
  plan_until?: string | null
  ai_used?: number
  ai_limit?: number
  ai_day?: string
  storage_bytes?: number
  storage_limit_bytes?: number
  /** v1.4.2 additive: learning stage gate; absent on older backends (defaults to general + off). */
  learning_profile?: import('../paper/types').LearningProfile
}

export interface Anchor {
  source_id: string
  node_id: string
  start_sec: number | null
}

export interface L1 {
  id: string
  quote: string
  text: string
}

export interface Node extends Anchor {
  review_enabled?: boolean
  ordinal: number
  concept_key: string
  body: string
  end_sec: number | null
  annotations: L1[]
  stability: number | null
  difficulty: number | null
  last_rating: Rating | null
  last_review_at: string | null
  next_review_at: string
  retrievability: number
  health: Health
  /** V14-11 additive: scheduled-log count and backend four-grade preview (days). */
  schedule_rev?: number
  preview_days?: Partial<Record<Rating, number>>
  /** V14-18 additive: native origin for precise return-to-source; absent on old cards. */
  origin?: import('./v14').OriginV1
}

export interface Diff {
  preview_id: string
  node_id: string
  append: string
}

export interface Edge {
  from_id: string | null
  to_id: string
  prereq_key: string
}

export interface SourceIn {
  kind: SourceKind
  title?: string
  url?: string
  text?: string
  requires?: Record<string, string[]>
  vod_manifest_url?: string
}

export interface SourceOut {
  title?: string
  url?: string | null
  source_id: string
  origin: 'provided' | 'extracted' | 'link'
  compiled: boolean
  cache_hit: boolean
  vod_manifest_url: string | null
  nodes: Node[]
}

export interface PreflightGap {
  concept_key: string
  reason: 'missing' | 'weak'
  from_id: string | null
  to_id: string
  retrievability: number | null
}

export interface Preflight {
  gaps: PreflightGap[]
  warmup: { concept_key: string; seconds: number; hint: string }[]
}

export interface PlanItem extends Anchor {
  is_filler?: boolean
  end_sec: number | null
  summary: string
}

export interface SkipRange {
  node_id: string
  start_sec: number
  end_sec: number
  matched_node_id: string
  reason: string
}

export interface Plan {
  source_id: string
  playback_mode: PlaybackMode
  vod_manifest_url: string | null
  items: PlanItem[]
  skip_ranges: SkipRange[]
}

export interface Graph {
  nodes: Node[]
  edges: Edge[]
}

export interface VoiceScriptItem extends Anchor {
  prompt: string
  explanation: string
}

export interface VoiceSession {
  session_id: string
  script: VoiceScriptItem[]
  livekit_url: string | null
  livekit_token: string | null
}

/** V14-11 additive idempotency metadata. attempt_id and expected_rev must be sent together;
 *  omitting them keeps the legacy behaviour for old clients. */
export type RateMeta = {
  attempt_id?: string
  expected_rev?: number
  intent?: 'schedule' | 'extra_practice'
  practice_kind?: 'confusion' | null
}

export type RateIn = ({ rating: Rating } | { session_id: string; transcript: string; seconds: number }) & RateMeta

export interface RateOut {
  mode: 'note' | 'voice'
  rating: Rating
  quality: number | null
  node: Node
  /** V14-11 additive fields returned by the new backend. */
  schedule_rev?: number
  preview_days?: Partial<Record<Rating, number>>
  idempotent_replay?: boolean
}

export interface ReviewSummary {
  days: number
  review_count: number
  distinct_nodes: number
  again_count: number
  voice_count: number
}

export interface SearchHit extends Anchor {
  channel: 'source' | 'node'
  score: number
  snippet: string
}

// ---- Realtime duplex (§5) ----

export interface UpPayloads {
  player_tick: { source_id: string; position_sec: number }
  player_paused: { source_id: string; position_sec: number }
  text_selected: { node_id: string; selection: string }
  user_utterance: { text: string; seconds: number; seek_node_id?: string }
  barge_in: Record<string, never>
}

export type Emotion = 'neutral' | 'happy' | 'thinking' | 'surprised' | 'concerned' | (string & {})

export interface DownPayloads {
  avatar_emotion: { emotion: Emotion }
  avatar_viseme: { viseme: string; offset_ms: number; duration_ms: number }
  player_seek: Anchor
  note_diff_preview: Diff
  tutor_reply: { delta: string; final: boolean; error?: 'quota_exceeded' | 'ai_quota' | 'invalid_seconds' | 'upstream_failed' | 'duplicate_turn' }
  interrupted: { latency_ms: number }
}

export type UpType = keyof UpPayloads
export type DownType = keyof DownPayloads

export interface Envelope<T extends string = string, P = unknown> {
  v: 1
  session_id: string
  turn_id: string
  seq: number
  ts_ms: number
  type: T
  payload: P
}

export type DownEnvelope = {
  [K in DownType]: Envelope<K, DownPayloads[K]>
}[DownType]
