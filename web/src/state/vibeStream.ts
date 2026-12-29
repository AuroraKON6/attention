import { useSyncExternalStore } from 'react'
import { ApiError } from '../api'
import { vibe, type VibeAnchor, type VibeCitation, type VibeQA } from '../api/v3_vibe'
import type { SearchScope } from '../api/v3types'
import { notifyMembershipError } from '../lib/paywall'
import { onUserSwitch } from './userSwitch'

export type VibeTopicMeta = { title?: string; scope?: string; starters?: string[]; preparing?: boolean }
export type VibeStreamState = {
  thread: string
  question: string
  raw: string
  status: string
  citations: VibeCitation[]
}
export type VibeAskResult = { qa: VibeQA; meta?: VibeTopicMeta }
export type VibeSession = { stream: VibeStreamState | null; error: string; results: VibeAskResult[] }

export type VibeAskInput = {
  topicId: string
  userId: string
  question: string
  thread: string
  anchor?: VibeAnchor | null
  retell?: { qa: string } | null
  card?: boolean
  model?: string
  scope?: SearchScope
  effort?: number
  source?: 'library' | 'upload' | 'folder'
  uploadIds?: string[]
  grantIds?: string[]
  webSearch?: boolean
  /** Number of QAs already present when asking, used to recover a committed partial answer. */
  knownBefore?: number
}

type Entry = {
  userId: string
  ctrl: AbortController | null
  stream: VibeStreamState | null
  error: string
  results: VibeAskResult[]
  snap: VibeSession
}

const EMPTY: VibeSession = { stream: null, error: '', results: [] }
const entries = new Map<string, Entry>()
const listeners = new Set<() => void>()
const keyOf = (userId: string, topicId: string) => userId + '\u0000' + topicId
const emit = () => { for (const listener of listeners) listener() }

export function vibeFailure(e: unknown): string {
  if (e instanceof ApiError && (e.status === 402 || e.code === 'membership_required')) return '此功能需要会员权益，请升级后继续使用。'
  if (e instanceof ApiError && e.isQuota) return '今日 AI 额度已达上限。'
  if (e instanceof ApiError && (e.status === 503 || e.code === 'agent_unavailable' || e.code === 'agent_unconfigured')) {
    return '未启用云端中转引擎，文件、目录和联网分析暂不可用。'
  }
  if (e instanceof ApiError && e.status === 404) return '这个学习主题不存在。'
  if (e instanceof ApiError && e.status === 422) return '这个问题暂时无法继续。'
  if (e instanceof ApiError && e.isNetwork) return '无法连接后端服务。'
  return '回答中断了，请再试一次。'
}

function publish(entry: Entry) {
  entry.snap = { stream: entry.stream, error: entry.error, results: entry.results }
  emit()
}

function pushResult(entry: Entry, result: VibeAskResult) {
  if (entry.results.some(item => item.qa.id === result.qa.id)) return
  entry.results = [...entry.results, result]
}

function finish(entry: Entry, ctrl: AbortController, apply: () => void) {
  if (entry.ctrl !== ctrl) return
  apply()
  entry.ctrl = null
  entry.stream = null
  publish(entry)
}

export function subscribeVibe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useVibeSession(userId: string, topicId: string): VibeSession {
  const key = keyOf(userId, topicId)
  return useSyncExternalStore(subscribeVibe, () => entries.get(key)?.snap ?? EMPTY, () => EMPTY)
}

export function drainVibeResults(userId: string, topicId: string): VibeAskResult[] {
  const entry = entries.get(keyOf(userId, topicId))
  if (!entry || !entry.results.length) return []
  const drained = entry.results
  entry.results = []
  publish(entry)
  return drained
}

async function recoverCommitted(entry: Entry, ctrl: AbortController, input: VibeAskInput) {
  const before = input.knownBefore ?? 0
  for (const ms of [0, 80, 240, 500]) {
    if (ms) await new Promise(resolve => setTimeout(resolve, ms))
    if (entry.ctrl !== ctrl) return
    const fresh = await vibe.get(input.topicId).catch(() => null)
    if (entry.ctrl !== ctrl) return
    const qa = fresh?.topic.qas.slice(before).find(item => item.thread === input.thread && item.q === input.question)
    if (qa) {
      pushResult(entry, { qa, meta: fresh?.topic })
      return
    }
  }
}

async function runAsk(entry: Entry, ctrl: AbortController, input: VibeAskInput) {
  const update = (patch: Partial<VibeStreamState>) => {
    if (entry.ctrl !== ctrl || !entry.stream) return
    entry.stream = { ...entry.stream, ...patch }
    publish(entry)
  }
  try {
    await vibe.ask(input.topicId, {
      question: input.question,
      thread: input.thread,
      anchor: input.anchor ?? null,
      retell: input.retell ?? null,
      card: input.card ?? false,
      model: input.model ?? null,
      scope: input.scope ?? 'all',
      effort: input.effort ?? 1,
      source: input.source ?? 'library',
      upload_ids: input.uploadIds ?? [],
      grant_ids: input.grantIds ?? [],
      web_search: input.webSearch ?? false,
    }, {
      onMeta: meta => update({ citations: meta.citations ?? [] }),
      onStatus: status => update({ status }),
      onDelta: chunk => update({ raw: (entry.stream?.raw ?? '') + chunk }),
      onDone: payload => finish(entry, ctrl, () => pushResult(entry, { qa: payload.qa, meta: payload.topic_meta })),
      onError: payload => finish(entry, ctrl, () => {
        if (payload.qa) pushResult(entry, { qa: payload.qa })
        else if (payload.detail === 'membership_required') {
          notifyMembershipError(402, { detail: 'membership_required' }, 'Vibe 图解学习')
          entry.error = '此功能需要会员权益，请升级后继续使用。'
        } else if (payload.detail === 'agent_unavailable' || payload.detail === 'agent_unconfigured') {
          entry.error = '未启用云端中转引擎，文件、目录和联网分析暂不可用。'
        } else entry.error = payload.detail === 'topic_limit' ? '主题已达容量上限。' : '回答中断了，请再试一次。'
      }),
    }, ctrl.signal)
  } catch (e) {
    if (ctrl.signal.aborted && entry.ctrl === ctrl) {
      // A disconnect can reach the server just before its partial answer commits.
      await recoverCommitted(entry, ctrl, input)
      finish(entry, ctrl, () => {})
    } else if (entry.ctrl === ctrl) {
      finish(entry, ctrl, () => { entry.error = vibeFailure(e) })
    }
  }
}

/** Starts a stream owned by the module store, so unmounting a view never cancels it. */
export function startVibeAsk(input: VibeAskInput): boolean {
  if (input.userId) bindVibeUser(input.userId)
  const key = keyOf(input.userId, input.topicId)
  let entry = entries.get(key)
  if (!entry) {
    entry = { userId: input.userId, ctrl: null, stream: null, error: '', results: [], snap: EMPTY }
    entries.set(key, entry)
  }
  if (entry.ctrl) return false
  const ctrl = new AbortController()
  entry.ctrl = ctrl
  entry.error = ''
  entry.stream = { thread: input.thread, question: input.question, raw: '', status: '正在构思图解…', citations: [] }
  publish(entry)
  void runAsk(entry, ctrl, input)
  return true
}

export function stopVibeAsk(userId: string, topicId: string) {
  entries.get(keyOf(userId, topicId))?.ctrl?.abort()
}

export function clearVibeStreams() {
  for (const entry of entries.values()) {
    entry.ctrl?.abort()
    entry.ctrl = null
  }
  entries.clear()
  emit()
}

let boundUser: string | null = null

/** Aborts in-flight SSE for every entry not owned by `keepUserId` and drops it from the store. */
function bindVibeUser(id: string) {
  const next = id || ''
  if (next && next === boundUser) return
  boundUser = next
  let changed = false
  for (const [key, entry] of entries) {
    if (next && entry.userId === next) continue
    entry.ctrl?.abort()
    entry.ctrl = null
    entries.delete(key)
    changed = true
  }
  if (changed || !next) emit()
}

onUserSwitch(bindVibeUser)
