import { ApiError, createTransport } from './http'
import { apiMode } from './index'
import { notifyMembershipError } from '../lib/paywall'

export type GlossMode = 'explain' | 'simpler' | 'deeper' | 'example' | 'compare'
export type Grade = {
  verdict: 'holds' | 'partly' | 'reconsider'
  mode: 'local' | 'model'
  label: string
  glyph: string
  feedback: string
  follow_up: string | null
  enrolled_source_id: string | null
}

const base = import.meta.env.VITE_LUMINA_API_BASE ?? (import.meta.env.PROD ? '' : '/api')
const user = new URLSearchParams(location.search).get('user') ?? import.meta.env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)
const note = (id: string) => '/v3/documents/' + encodeURIComponent(id)

// The shared JSON transport has no AbortSignal or incremental reader.
async function request(path: string, body: unknown, signal: AbortSignal) {
  if (apiMode !== 'live') throw new ApiError(503, 'live_required')
  const identity: Record<string, string> = transport.token
    ? { Authorization: 'Bearer ' + transport.token } : { 'X-User-Id': transport.userId }
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST', signal,
    headers: { ...identity, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    if (response.status === 402) notifyMembershipError(response.status, error, '划词 AI 解释')
    throw new ApiError(response.status, error?.detail)
  }
  return response
}

export function icapError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.message.includes('AI 需要联网')) return error.message
    if (error.code === 'live_required') return '请连接学习服务后再试。'
    if (error.code === 'ai_quota') return '今日 AI 次数已用完。'
    if (error.status === 429) return '复习空间不足，暂时无法加入。'
    if (error.status === 404) return '笔记已不可用，请重新打开。'
  }
  return '暂时无法完成，请稍后重试。'
}

type Query = { selection: string; passage: string; mode: GlossMode; previous: string }
export async function explain(id: string, data: Query, signal: AbortSignal, delta: (text: string) => void, stream = true) {
  if (!stream) {
    const response = await request(note(id) + '/gloss', { ...data, stream: false }, signal)
    const payload = await response.json() as { text?: unknown }
    const text = typeof payload?.text === 'string' ? payload.text : ''
    if (!text.trim()) throw new ApiError(502, 'empty_gloss')
    delta(text)
    return text
  }
  const response = await request(note(id) + '/gloss', { ...data, stream: true }, signal)
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error('incomplete')
      pending += chunk.value
      const events = pending.split(/\r?\n\r?\n/)
      pending = events.pop()!
      for (const event of events) {
        const [name, line] = event.split(/\r?\n/)
        const payload = JSON.parse(line.slice(5))
        if (name === 'event: error') throw new Error('upstream_failed')
        if (name === 'event: delta') delta(payload.text)
        if (name === 'event: done' && payload.text?.trim()) return payload.text as string
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export async function checkRecall(id: string, topic: string, section_text: string, answer: string, signal: AbortSignal): Promise<Grade> {
  return (await request(note(id) + '/recall-check', { topic, section_text, answer }, signal)).json()
}

export async function enroll(id: string, topic: string, summary: string, signal: AbortSignal) {
  return (await request(note(id) + '/recall-enroll', { topic, summary }, signal)).json()
}

export async function speech(text: string, signal: AbortSignal) {
  if (Array.from(text).length > 1500) return
  const caps = await (await request('/v3/ai/capabilities', undefined, signal)).json()
  if (caps.tts_enabled) return (await request('/v3/ai/tts', { text }, signal)).blob()
}
