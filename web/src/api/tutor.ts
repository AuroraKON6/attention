import type { DownEnvelope, Emotion, Envelope, UpPayloads, UpType } from './types'
import type { Section, StudyAsk } from './v3_reader'

declare module './types' {
  interface UpPayloads {
    study_ask: StudyAsk
    section_end: Section
  }
}
import { uid } from '../lib/format'
import { api, apiMode, demoState } from './index'

export type ChannelStatus = 'connecting' | 'open' | 'reconnecting' | 'closed'

export interface TutorChannel {
  readonly sessionId: string
  readonly status: ChannelStatus
  send<T extends UpType>(type: T, payload: UpPayloads[T], turnId?: string): Envelope<T, UpPayloads[T]>
  onEvent(fn: (e: DownEnvelope) => void): () => void
  onStatus(fn: (s: ChannelStatus) => void): () => void
  reconnect(): void
  close(): void
}

abstract class BaseChannel implements TutorChannel {
  readonly sessionId: string
  status: ChannelStatus = 'connecting'
  protected seq = 0
  protected lastTurn = ''
  private events = new Set<(e: DownEnvelope) => void>()
  private statuses = new Set<(s: ChannelStatus) => void>()

  constructor(sessionId: string) {
    this.sessionId = sessionId
  }

  protected emit(e: DownEnvelope) {
    this.events.forEach((fn) => fn(e))
  }

  protected setStatus(s: ChannelStatus) {
    this.status = s
    this.statuses.forEach((fn) => fn(s))
  }

  send<T extends UpType>(type: T, payload: UpPayloads[T], turnId?: string): Envelope<T, UpPayloads[T]> {
    // barge_in points at the turn currently being spoken; everything else opens a new turn.
    const turn_id = turnId ?? (type === 'barge_in' || type === 'player_tick' ? this.lastTurn || uid('t') : uid('t'))
    if (type !== 'barge_in' && type !== 'player_tick') this.lastTurn = turn_id
    const env: Envelope<T, UpPayloads[T]> = {
      v: 1,
      session_id: this.sessionId,
      turn_id,
      seq: ++this.seq,
      ts_ms: Date.now(),
      type,
      payload,
    }
    this.transmit(env)
    return env
  }

  protected abstract transmit(env: Envelope): void
  abstract reconnect(): void
  abstract close(): void

  onEvent(fn: (e: DownEnvelope) => void) {
    this.events.add(fn)
    return () => void this.events.delete(fn)
  }

  onStatus(fn: (s: ChannelStatus) => void) {
    this.statuses.add(fn)
    return () => void this.statuses.delete(fn)
  }
}

export class LiveTutorChannel extends BaseChannel {
  private ws: WebSocket | null = null
  private attempts = 0
  private timer: number | undefined
  private closedByUser = false
  private readonly url: string

  constructor(sessionId: string, url: string) {
    super(sessionId)
    this.url = url
    this.open()
  }

  private open() {
    this.setStatus(this.attempts ? 'reconnecting' : 'connecting')
    const ws = new WebSocket(this.url)
    this.ws = ws
    ws.onopen = () => {
      this.attempts = 0
      this.setStatus('open')
    }
    ws.onmessage = (m) => {
      try {
        this.emit(JSON.parse(String(m.data)) as DownEnvelope)
      } catch {
        /* malformed frame: ignore */
      }
    }
    ws.onclose = (e) => {
      if (this.closedByUser || ws !== this.ws) return
      if (e.code === 1008) return this.setStatus('closed')
      if (this.attempts >= 4) return this.setStatus('closed')
      this.attempts++
      this.setStatus('reconnecting')
      this.timer = window.setTimeout(() => this.open(), 600 * 2 ** this.attempts)
    }
  }

  protected transmit(env: Envelope) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(env))
  }

  reconnect() {
    window.clearTimeout(this.timer)
    this.attempts = 0
    this.ws?.close()
    this.closedByUser = false
    this.open()
  }

  close() {
    this.closedByUser = true
    window.clearTimeout(this.timer)
    this.ws?.close()
    this.setStatus('closed')
  }
}

const VISEMES = ['aa', 'ih', 'ou', 'ee', 'oh']

/** Offline duplex: streams templated replies with visemes and honours barge_in like the server. */
export class MockTutorChannel extends BaseChannel {
  private down = 0
  private timers: number[] = []
  private speaking: string | null = null
  private readonly offline: boolean
  private readonly persona: () => string
  private readonly quotaLeft: () => number

  constructor(sessionId: string, opts: { offline?: boolean; persona: () => string; quotaLeft: () => number }) {
    super(sessionId)
    this.offline = Boolean(opts.offline)
    this.persona = opts.persona
    this.quotaLeft = opts.quotaLeft
    window.setTimeout(() => this.setStatus(this.offline ? 'closed' : 'open'), this.offline ? 900 : 420)
  }

  private out<K extends DownEnvelope['type']>(turn: string, type: K, payload: Extract<DownEnvelope, { type: K }>['payload']) {
    this.emit({ v: 1, session_id: this.sessionId, turn_id: turn, seq: ++this.down, ts_ms: Date.now(), type, payload } as DownEnvelope)
  }

  private stream(turn: string, text: string, emotion: Emotion = 'happy') {
    this.cancel()
    this.speaking = turn
    this.out(turn, 'avatar_emotion', { emotion: 'thinking' })
    const chunks = text.match(/.{1,6}/gsu) ?? [text]
    chunks.forEach((delta, i) => {
      this.timers.push(
        window.setTimeout(() => {
          if (this.speaking !== turn) return
          if (i === 0) this.out(turn, 'avatar_emotion', { emotion })
          this.out(turn, 'avatar_viseme', { viseme: VISEMES[i % VISEMES.length], offset_ms: 0, duration_ms: 110 })
          const final = i === chunks.length - 1
          this.out(turn, 'tutor_reply', { delta, final })
          if (final) {
            this.speaking = null
            this.out(turn, 'avatar_emotion', { emotion: 'neutral' })
          }
        }, 380 + i * 70),
      )
    })
  }

  private cancel() {
    this.timers.forEach((t) => window.clearTimeout(t))
    this.timers = []
  }

  protected transmit(env: Envelope) {
    if (this.status !== 'open') return
    const p = env.payload as Record<string, unknown>
    const name = this.persona()
    switch (env.type) {
      case 'study_ask': {
        this.stream(env.turn_id, '示例模式下，请试着用自己的话解释笔记中的观点，再举一个例子。连接学习服务后可以获取针对原文的讲解。')
        return
      }
      case 'barge_in': {
        const t0 = performance.now()
        const turn = this.speaking ?? env.turn_id
        this.cancel()
        this.speaking = null
        window.setTimeout(() => {
          this.out(turn, 'interrupted', { latency_ms: Math.max(1, Math.round(performance.now() - t0 + 18 + Math.random() * 20)) })
          this.out(turn, 'avatar_emotion', { emotion: 'neutral' })
        }, 24)
        return
      }
      case 'user_utterance': {
        if (Number(p.seconds) > this.quotaLeft()) {
          this.out(env.turn_id, 'tutor_reply', { delta: '', final: true, error: 'quota_exceeded' })
          return
        }
        this.stream(
          env.turn_id,
          `${name}：我听到你说「${String(p.text).slice(0, 24)}」。我们按三步来理解：先抓住定义里的关键词，再用一个具体例子验证，最后用你自己的话复述一遍。卡住的话，就回到对应的视频锚点重看那一段。`,
        )
        return
      }
      case 'player_paused':
        this.stream(
          env.turn_id,
          `${name}：你暂停在这一秒。这里的关键是先看清楚这一步在做什么，再问自己它为什么成立。需要的话我可以把这段整理进你的笔记。`,
          'thinking',
        )
        return
      default:
        return
    }
  }

  reconnect() {
    this.setStatus('reconnecting')
    window.setTimeout(() => this.setStatus(this.offline ? 'closed' : 'open'), 900)
  }

  close() {
    this.cancel()
    this.setStatus('closed')
  }
}

/** Opened by an explicit study action or optional companion mode. */
export function openTutor(sessionId: string, ctx: { persona: () => string; quotaLeft: () => number }): TutorChannel {
  if (apiMode === 'live') return new LiveTutorChannel(sessionId, api.tutorUrl(sessionId))
  return new MockTutorChannel(sessionId, { ...ctx, offline: demoState === 'offline' })
}
