import { useEffect, useRef } from 'react'
import { useApp } from '../state/app'
import { useFocus, values } from '../study/FocusTimer'

export interface MiniTimerSnapshot {
  phase: 'ready' | 'focus' | 'paused' | 'break' | 'breakPaused' | 'done' | 'remote'
  remainingSec: number
  endAt: number | null
  running: boolean
  label: string
  theme: 'light' | 'dark'
}

interface MiniBridge {
  miniTimerUpdate?: (snapshot: MiniTimerSnapshot) => unknown
  onMiniTimerControl?: (listener: (action: 'toggle' | 'reset') => void) => (() => void) | void
}

export function miniTimerBridge(): MiniBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { attentionDesktop?: MiniBridge }).attentionDesktop
}

export function buildMiniSnapshot(
  frame: ReturnType<typeof useFocus>['frame'],
  theme: 'light' | 'dark',
): MiniTimerSnapshot {
  if (!frame) {
    return { phase: 'ready', remainingSec: 25 * 60, endAt: null, running: false, label: '专注', theme }
  }
  const time = values(frame)
  const round = frame.round
  const phase = round.phase
  const running = phase === 'focus' ? frame.day.running : phase === 'break'
  const endAt = phase === 'focus' && frame.day.running
    ? Date.now() + Math.max(0, time.seconds) * 1000
    : phase === 'break' ? round.until : null
  const raw = (round.goal || round.task || '专注').replace(/\s+/g, ' ').trim() || '专注'
  const label = Array.from(raw).slice(0, 40).join('')
  return {
    phase,
    remainingSec: Math.max(0, Math.min(86400, Math.ceil(time.seconds))),
    endAt, running, label, theme,
  }
}

/** Maps a mini-window toggle to the exact FocusTimer intent for every phase. */
export function miniTimerToggleIntent(phase: string | undefined, running: boolean): 'start' | 'pause' {
  if (phase === 'break') return 'pause'
  if (phase === 'breakPaused') return 'start'
  if (phase === 'paused') return 'start'
  if (phase === 'focus' || phase === 'remote' || running) return 'pause'
  return 'start'
}

export const MINI_TIMER_SYNC_EVENT = 'attention:mini-timer-sync'

/** Desktop-only bridge: pushes the single-source pomodoro snapshot and maps mini controls back. */
export default function MiniTimerBridge() {
  const { theme } = useApp()
  const { frame, action } = useFocus()
  const live = useRef({ frame, action, theme })
  live.current = { frame, action, theme }

  const pushNow = () => {
    const bridge = miniTimerBridge()
    if (!bridge?.miniTimerUpdate) return
    const { frame: latest, theme: latestTheme } = live.current
    const snapshot = buildMiniSnapshot(latest, latestTheme)
    try { void Promise.resolve(bridge.miniTimerUpdate(snapshot)).catch(() => { /* mini window closed */ }) } catch { /* optional bridge */ }
  }

  useEffect(() => {
    const bridge = miniTimerBridge()
    if (!bridge?.onMiniTimerControl) return
    const stop = bridge.onMiniTimerControl((command) => {
      const { frame: latest, action: act } = live.current
      if (command === 'reset') { void Promise.resolve(act('reset')); return }
      if (command !== 'toggle') return
      const intent = miniTimerToggleIntent(latest?.round.phase, Boolean(latest?.day.running))
      void Promise.resolve(act(intent))
    })
    return () => { if (typeof stop === 'function') stop() }
  }, [])

  useEffect(() => {
    pushNow()
    const onSync = () => pushNow()
    window.addEventListener(MINI_TIMER_SYNC_EVENT, onSync)
    return () => window.removeEventListener(MINI_TIMER_SYNC_EVENT, onSync)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frame, theme])

  return null
}
