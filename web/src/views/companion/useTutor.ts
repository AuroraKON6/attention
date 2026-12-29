import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { apiMode } from '../../api'
import { openTutor, type ChannelStatus, type TutorChannel } from '../../api/tutor'
import type { DownEnvelope, Emotion } from '../../api/types'
import { speechSeconds, uid } from '../../lib/format'

export interface ChatMsg {
  id: string
  role: 'user' | 'tutor' | 'system'
  text: string
  turnId?: string
  streaming?: boolean
  interrupted?: boolean
  error?: 'quota_exceeded' | 'ai_quota' | 'invalid_seconds' | 'upstream_failed' | 'field_echo'
}

export interface Voice {
  /** 0..1 mouth-open energy, decays every frame on the stage. */
  level: number
  viseme: string
  at: number
}

export interface TutorState {
  status: ChannelStatus
  messages: ChatMsg[]
  emotion: Emotion
  speaking: boolean
  lastLatency: number | null
  voice: RefObject<Voice>
  say: (text: string, seconds?: number) => void
  bargeIn: () => void
  pausedAt: (sourceId: string, sec: number, label: string) => void
  tick: (sourceId: string, sec: number) => void
  reconnect: () => void
}

const VISEME_ENERGY: Record<string, number> = { aa: 1, oh: 0.85, ou: 0.6, ee: 0.7, ih: 0.55 }

// Match protocol labels and quoted keys, without blocking an ordinary English lesson about a concept.
const FIELD_ECHO = /\b(?:study_data|barge_in|(?:note|source)_(?:title|content))\b|["'“‘「\x60](?:concept|excerpt)\b|\b(?:concept|excerpt)\s*(?:字段|[:：])/i

function recentHistory(messages: ChatMsg[]) {
  const questions = new Map<string, string>()
  const history: { role: 'user' | 'assistant'; content: string }[] = []
  for (const m of messages) {
    if (!m.turnId || m.error || m.interrupted || m.streaming || !m.text.trim()) continue
    if (m.role === 'user') questions.set(m.turnId, m.text)
    if (m.role !== 'tutor') continue
    const question = questions.get(m.turnId)
    if (!question) continue
    history.push({ role: 'user', content: question }, { role: 'assistant', content: m.text })
  }
  // Clip by Unicode code point so a boundary cannot split an emoji into a lone surrogate.
  return history.slice(-12).map(({ role, content }) => ({ role, content: Array.from(content.trim()).slice(0, 1200).join('') }))
}

export function useTutor(opts: {
  docId: string | null
  sourceId: string | null
  persona: string
  quotaLeft: number
  onSeconds: (s: number) => void
  /** Re-read GET /me so the local quota follows the server's authoritative counter. */
  refreshMe: () => void
}): TutorState {
  const [status, setStatus] = useState<ChannelStatus>('connecting')
  const [messages, setMessages] = useState<ChatMsg[]>([])
  const [emotion, setEmotion] = useState<Emotion>('neutral')
  const [speaking, setSpeaking] = useState(false)
  const [lastLatency, setLastLatency] = useState<number | null>(null)
  const voice = useRef<Voice>({ level: 0, viseme: 'sil', at: 0 })
  const ch = useRef<TutorChannel | null>(null)
  const silenced = useRef(new Set<string>())
  const speakingTurn = useRef<string | null>(null)
  // Seconds optimistically added per turn; rolled back when the server rejects it.
  const pending = useRef(new Map<string, number>())
  const live = useRef(opts)
  live.current = opts

  useEffect(() => {
    const channel = openTutor(uid('s'), {
      persona: () => live.current.persona,
      quotaLeft: () => live.current.quotaLeft,
    })
    ch.current = channel
    const offStatus = channel.onStatus((s) => {
      setStatus(s)
      // A permanently dead socket will never answer the turns it swallowed:
      // undo their optimistic seconds and let /me be authoritative again.
      if (s === 'closed' && pending.current.size) {
        for (const sec of pending.current.values()) live.current.onSeconds(-sec)
        pending.current.clear()
        live.current.refreshMe()
      }
    })
    const offEvent = channel.onEvent((e: DownEnvelope) => {
      if (silenced.current.has(e.turn_id) && e.type !== 'interrupted') return
      switch (e.type) {
        case 'avatar_emotion':
          setEmotion(e.payload.emotion)
          return
        case 'avatar_viseme':
          voice.current = { level: VISEME_ENERGY[e.payload.viseme] ?? 0.5, viseme: e.payload.viseme, at: performance.now() }
          return
        case 'tutor_reply': {
          const { delta, final, error } = e.payload
          if (error === 'duplicate_turn') return
          speakingTurn.current = final ? null : e.turn_id
          setSpeaking(!final)
          setMessages((list) => {
            const i = list.findIndex((m) => m.role === 'tutor' && m.turnId === e.turn_id)
            const prev = list[i]
            const text = (prev?.text ?? '') + delta
            // Check the assembled text before rendering, including keys split across SSE chunks.
            const echo = prev?.error === 'field_echo' || FIELD_ECHO.test(text)
            const reply: ChatMsg = {
              id: prev?.id ?? uid('m'), role: 'tutor', turnId: e.turn_id, streaming: !final,
              text: echo ? '' : text, error: error ?? (echo ? 'field_echo' : undefined),
            }
            if (i < 0) return [...list, reply]
            const next = list.slice()
            next[i] = reply
            return next
          })
          if (final) {
            setEmotion('neutral')
            // Nothing was billed when the server rejected the turn (quota / bad
            // seconds / upstream). Undo the optimistic charge, then let /me win.
            const charged = pending.current.get(e.turn_id)
            pending.current.delete(e.turn_id)
            if (error && charged != null) live.current.onSeconds(-charged)
            // The live server bills a turn when it accepts it, so /me is the
            // authority; the mock has no server-side meter, keep its optimism.
            if (error || apiMode === 'live') live.current.refreshMe()
          }
          return
        }
        case 'interrupted':
          pending.current.delete(e.turn_id)
          if (e.turn_id !== speakingTurn.current) return
          speakingTurn.current = null
          setLastLatency(e.payload.latency_ms)
          setSpeaking(false)
          setEmotion('neutral')
          setMessages((list) =>
            list.map((m) => (m.turnId === e.turn_id && m.role === 'tutor' ? { ...m, streaming: false, interrupted: true } : m)),
          )
          return
        default:
          return
      }
    })
    return () => {
      offStatus()
      offEvent()
      channel.close()
    }
  }, [])

  useEffect(() => {
    // Leaving a video without opening another source also clears the legacy player position.
    if (!opts.sourceId && ch.current?.status === 'open') {
      ch.current.send('player_tick', { source_id: '', position_sec: 0 })
    }
  }, [opts.sourceId])

  const say = useCallback((text: string, seconds = speechSeconds(text)) => {
    const c = ch.current
    if (!c || !text.trim()) return
    const { docId, sourceId } = live.current
    const payload = {
      text, seconds,
      ...(docId && { doc_id: docId }),
      ...(sourceId && { source_id: sourceId }),
      history: recentHistory(messages),
    }
    const env = c.send('user_utterance', payload)
    setMessages((l) => [...l, { id: uid('m'), role: 'user', text, turnId: env.turn_id }])
    // A closed / connecting socket silently drops the frame; never bill for a
    // message the server never received.
    if (c.status !== 'open') {
      live.current.refreshMe()
      return
    }
    pending.current.set(env.turn_id, seconds)
    live.current.onSeconds(seconds)
  }, [messages])

  const bargeIn = useCallback(() => {
    const c = ch.current
    if (!c) return
    const turn = speakingTurn.current
    if (!turn) return
    silenced.current.add(turn)
    c.send('barge_in', {}, turn)
    voice.current = { level: 0, viseme: 'sil', at: performance.now() }
    setSpeaking(false)
    setEmotion('neutral')
    setMessages((list) => list.map((m) => (m.turnId === turn && m.role === 'tutor' ? { ...m, streaming: false, interrupted: true } : m)))
  }, [])

  const pausedAt = useCallback((sourceId: string, sec: number, label: string) => {
    const c = ch.current
    if (!c) return
    c.send('player_paused', { source_id: sourceId, position_sec: Math.floor(sec) })
    setMessages((l) => [...l, { id: uid('m'), role: 'system', text: label }])
  }, [])

  const tick = useCallback((sourceId: string, sec: number) => {
    ch.current?.send('player_tick', { source_id: sourceId, position_sec: Math.floor(sec) })
  }, [])

  const reconnect = useCallback(() => ch.current?.reconnect(), [])

  return { status, messages, emotion, speaking, lastLatency, voice, say, bargeIn, pausedAt, tick, reconnect }
}
