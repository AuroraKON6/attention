import { apiMode } from './index'
import { createTransport, type Query } from './http'

export type Mode = 'free' | 'gentle' | 'strict'
export interface Settings {
  mode: Mode
  minutes: number
  tz: string
  source_ids: string[]
  reminder: string | null
  recall: boolean
  next_tz?: string
  effective_at?: string
  /** V14-23 additive: daily new-card cap (0..500) and per-card seconds estimate (10..300). */
  daily_new_limit?: number
  review_seconds_estimate?: number
}
export interface Preferences { settings: Settings; rev: number }
export interface Task {
  item_id: string
  source_id: string
  node_id: string
  from: number
  to: number
  through: number
  unit: 'char' | 'ms' | 'page'
  budget_sec: number
}
export interface Entry { kind: 'record'; text: string; at: string }
export type ReflectionState = 'great' | 'steady' | 'calm' | 'tired' | 'stressed'
export interface Reflection { state: ReflectionState; text: string; updated_at: string }
export interface ReflectionDay extends Reflection { local_day: string }
export interface ReflectionHistory {
  tz: string
  today: string
  days: ReflectionDay[]
  stats: { current_streak: number; longest_streak: number; total_days: number }
}
export interface Day {
  local_day: string
  tz: string
  mode: Mode
  items: (Task | Entry)[]
  rev: number
  running: boolean
  focus_sec: number
  quiz_state: 'none' | 'ready' | 'pending' | 'grading' | 'expired' | 'passed' | 'failed'
  checked_at: string | null
  reflection?: Reflection | null
}
export interface Benefits {
  plan: 'free' | 'pro_month' | 'pro_year'
  plan_until: string | null
  storage_bytes: number
  storage_limit_bytes: number
  ai_used: number
  ai_limit: number
  ai_day: string
  ai_unlimited?: boolean
  features: { multiple_sources: boolean; deep_model: boolean }
}
export interface Ticket { challenge_id: string; question: string; expires_at: string; rev: number }
export interface Result { passed: boolean; rating: number; feedback: string; checked_at: string | null; rev: number }
export interface ActivityDay {
  date: string
  count: number
  level: 0 | 1 | 2 | 3 | 4
  focus_min: number
  reviews: number
  notes: number
  annotations: number
  checked_in: boolean
}
export interface StudyActivity {
  year: number
  today: string
  tz: string
  total: number
  active_days: number
  focus_minutes: number
  current_streak: number
  longest_streak: number
  days: ActivityDay[]
}

const base = import.meta.env.VITE_LUMINA_API_BASE ?? (import.meta.env.PROD ? '' : '/api')
const user = new URLSearchParams(location.search).get('user') ?? import.meta.env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)
async function call<T>(method: string, path: string, body?: unknown, query?: Query, signal?: AbortSignal) {
  if (apiMode !== 'live') throw new Error('需要连接学习服务')
  return transport.call<T>(method, '/v3/' + path, body, query, signal)
}
const revision = (d: Day) => ({ local_day: d.local_day, base_rev: d.rev })
export const study = {
  settings: () => call<Preferences>('GET', 'study/settings'),
  update: (base_rev: number, changes: Partial<Settings>) =>
    call<Preferences>('PATCH', 'study/settings', { base_rev, ...changes }),
  today: () => call<Day>('POST', 'study/today'),
  benefits: () => call<Benefits>('GET', 'entitlements'),
  focus: (d: Day) => call<Day>('POST', 'study/focus', { ...revision(d), action: d.running ? 'stop' : 'start' }),
  record: (d: Day, text: string) => call<Day>('POST', 'study/records', { ...revision(d), text }),
  progress: (d: Day, item_id: string, through: number) =>
    call<Day>('POST', 'study/progress', { ...revision(d), item_id, through }),
  challenge: (d: Day) => call<Ticket>('POST', 'study/challenge', revision(d)),
  checkin: (d: Day, q: Ticket, answer: string, seconds: number) =>
    call<Result>('POST', 'study/checkin', {
      local_day: d.local_day, base_rev: q.rev, challenge_id: q.challenge_id, answer,
      ...(seconds ? { input: 'voice', seconds } : { input: 'text' }),
    }),
  activity: (year?: number, tz?: string, signal?: AbortSignal) =>
    call<StudyActivity>('GET', 'study/activity', undefined, { year, tz }, signal),
}
export const reflectionApi = {
  list: (from: string, to: string, tz?: string, signal?: AbortSignal) =>
    call<ReflectionHistory>('GET', 'study/reflection', undefined, { from, to, tz }, signal),
  save: (d: Day, state: ReflectionState, text: string) =>
    call<Day>('POST', 'study/reflection', { local_day: d.local_day, base_rev: d.rev, state, text }),
}
