import { createContext, useCallback, useContext, useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, apiMode } from '../api'
import { study, type Day } from '../api/v3_study'
import { useApp } from '../state/app'
import { useSettingValue } from '../lib/settingsFlags'
import { enableSound, signal } from './pomodoroAudio'

const defaults = { minutes: 25, rest: 5, sound: true, alerts: false }
export type Phase = 'ready' | 'focus' | 'paused' | 'done' | 'break' | 'breakPaused' | 'remote'
export interface Round {
  date: string
  rev: number
  phase: Phase
  base: number
  until: number
  left: number
  count: number
  goal: string
  task: string
  minutes: number
  rest: number
  sound: boolean
  alerts: boolean
}
export type Frame = { day: Day; round: Round; received: number }

function load(key: string): Round | null {
  try {
    const r = JSON.parse(localStorage.getItem(key) || 'null')
    return r && Number.isInteger(r.minutes) && r.minutes > 0 && r.minutes <= 99 &&
      Number.isInteger(r.rest) && r.rest > 0 && r.rest <= 60 ? r : null
  } catch {
    return null
  }
}

function align(day: Day, saved: Round | null): Round {
  const { minutes, rest, sound, alerts } = saved ?? defaults
  const r: Round = saved?.date === day.local_day ? { ...saved } : {
    date: day.local_day, rev: day.rev, minutes, rest, sound, alerts,
    phase: 'ready', base: 0, until: 0, left: 0, count: 0, goal: '', task: '',
  }
  // The API exposes a daily total, not the other device's session anchor or duration.
  // Never schedule an automatic stop for a session we cannot identify.
  if (day.running && (r.phase !== 'focus' || day.rev > r.rev + 1)) r.phase = 'remote'
  if (!day.running && (r.phase === 'focus' || r.phase === 'remote')) r.phase = 'ready'
  if (r.task && !day.items.some(i => 'item_id' in i && i.item_id === r.task)) r.task = ''
  r.rev = day.rev
  return r
}

export function values({ day, round: r, received }: Frame) {
  const elapsed = day.running ? Math.max(0, Math.floor((performance.now() - received) / 1000)) : 0
  const sum = day.focus_sec + elapsed
  const resting = r.phase === 'break' || r.phase === 'breakPaused'
  const long = (r.phase === 'done' || resting) && r.count > 0 && r.count % 4 === 0
  const rest = (long ? Math.max(15, r.rest * 2) : r.rest) * 60
  const total = resting ? rest : r.minutes * 60
  const seconds = r.phase === 'focus' ? total - (sum - r.base)
    : r.phase === 'break' ? Math.ceil((r.until - Date.now()) / 1000)
    : r.phase === 'paused' || r.phase === 'breakPaused' ? r.left
    : r.phase === 'done' ? 0 : r.phase === 'remote' ? sum : total
  return { seconds: Math.max(0, seconds), total, sum, resting, long, rest }
}

function useController(scope: string, onToday: boolean) {
  const { toast, me, authUser } = useApp()
  const settingsUserId = authUser?.user_id ?? me?.user_id ?? scope
  const pomodoroAlert = useSettingValue(settingsUserId, 'pomodoroNotify', true)
  const key = 'lumina.pomodoro.v1.' + encodeURIComponent(scope)
  // Keep a single confirmed day for task writes, countdown and cross-route settlement.
  const [frame, setFrame] = useState<Frame>()
  const latest = useRef<Frame>(undefined)
  const [pending, setPending] = useState(false)
  const writing = useRef(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(false)

  const commit = useCallback((next: Frame) => {
    if (api.userId !== scope) return
    latest.current = next
    setFrame(next)
    try {
      const serialized = JSON.stringify(next.round)
      if (localStorage.getItem(key) !== serialized) localStorage.setItem(key, serialized)
    } catch {
      setError('本机无法保存本轮设置，专注时长仍由服务端记录。')
    }
  }, [key, scope])

  const accept = useCallback((day: Day, fromStorage = false) => {
    const current = latest.current
    const prev = current?.day
    if (prev && (prev.local_day > day.local_day || (prev.local_day === day.local_day &&
      (prev.rev > day.rev || prev.focus_sec > day.focus_sec)))) return
    const stored = fromStorage || !current ? load(key) : current.round
    const obsolete = stored?.date === day.local_day && stored.rev > day.rev
    commit({ day, received: performance.now(), round: align(day, obsolete ? null : stored) })
  }, [commit, key])

  function change(patch: Partial<Round>) {
    const f = latest.current
    if (f && !writing.current) commit({ ...f, round: { ...f.round, ...patch } })
  }

  const sync = useCallback(async (stored = false) => {
    if (writing.current) return
    try {
      const day = await study.today()
      if (writing.current) return
      accept(day, stored)
      setError('')
    } catch {
      if (latest.current?.day.running) setError('暂时无法核对专注时长，将在联网后重新同步。')
    }
  }, [accept])

  // No study requests on a cold notebook unless an active timer needs restoring.
  useEffect(() => {
    if (!scope) return
    const restore = () => {
      const saved = load(key)
      if (onToday || latest.current?.day.running || saved?.phase === 'focus' || saved?.phase === 'break') void sync(true)
    }
    if (!onToday && !latest.current) restore()
    const storage = (e: StorageEvent) => {
      if (e.key !== key || writing.current) return
      const current = latest.current
      const saved = load(key)
      // Goal edits and rest changes do not alter the server revision.
      if (current && saved?.date === current.day.local_day && saved.rev === current.day.rev) {
        commit({ ...current, round: saved })
      } else restore()
    }
    window.addEventListener('storage', storage)
    window.addEventListener('online', restore)
    return () => {
      window.removeEventListener('storage', storage)
      window.removeEventListener('online', restore)
    }
  }, [scope, key, sync, onToday, commit])

  const running = frame?.day.running
  useEffect(() => {
    if (!scope || (!running && !onToday)) return
    const refresh = () => { if (!document.hidden) void sync() }
    const timer = window.setInterval(refresh, running ? 15000 : 30000)
    if (!onToday) {
      window.addEventListener('focus', refresh)
      document.addEventListener('visibilitychange', refresh)
    }
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [running, onToday, scope, sync])

  function announce(r: Round, title: string) {
    toast(title)
    void signal(title, r.sound, r.alerts && pomodoroAlert)
  }

  async function action(intent: 'start' | 'pause' | 'finish' | 'reset' | 'rest' | 'expire') {
    if (writing.current) return
    let f = latest.current
    if (!f) {
      if (!scope) return
      writing.current = true
      setPending(true)
      try {
        const loaded = await study.today()
        if (api.userId !== scope) return
        accept(loaded)
        f = latest.current
      } catch {
        setError('未能读取今日计划，请检查网络后重试。')
        setRetry(true)
        return
      } finally {
        writing.current = false
        setPending(false)
      }
    }
    if (!f) return
    const { day, round: r } = f
    const { seconds, total, resting, rest } = values(f)
    if (intent === 'expire' && r.phase !== 'focus' && r.phase !== 'break') return
    if (r.sound && intent !== 'expire') enableSound()
    setError('')
    if (!day.running && (resting || intent !== 'start')) {
      if (intent === 'rest' || intent === 'start') {
        change({ phase: 'break', until: Date.now() + 1000 * (resting ? seconds : rest) })
      } else if (intent === 'pause') change({ phase: 'breakPaused', left: seconds })
      else {
        change({ phase: 'ready' })
        if (intent === 'expire') announce(r, '休息结束，可以开始下一轮了')
        if (intent === 'finish' && r.phase === 'paused') toast('本轮已结束，时长已计入今日专注')
      }
      return
    }

    writing.current = true
    setPending(true)
    try {
      const next = await study.focus(day)
      const round = { ...r, rev: next.rev }
      if (next.running) {
        round.phase = 'focus'
        round.base = next.focus_sec - (r.phase === 'paused' ? total - r.left : 0)
      } else {
        const left = total - (next.focus_sec - r.base)
        if (r.phase === 'focus' && left <= 0 && intent !== 'reset') {
          round.phase = 'done'
          round.count++
          announce(round, '专注完成，起来休息一下吧')
        } else if (intent === 'pause') {
          round.phase = 'paused'
          round.left = left
        } else if (intent === 'rest') {
          round.phase = 'break'
          round.until = Date.now() + rest * 1000
        } else {
          round.phase = 'ready'
          if (intent === 'finish') toast('本轮已结束，时长已计入今日专注')
        }
      }
      commit({ day: next, round, received: performance.now() })
      return next
    } catch (e) {
      const conflict = e instanceof ApiError && e.isConflict
      setError(conflict ? '其他操作已更新今日进度，已重新读取。' : '未能确认计时状态，请检查网络后重试。')
      setRetry(true)
      try { accept(await study.today(), true) } catch { /* Preserve the last confirmed state. */ }
    } finally {
      writing.current = false
      setPending(false)
    }
  }

  const expire = useEffectEvent(() => { void action('expire') })
  useEffect(() => {
    if (!retry) return
    const id = window.setTimeout(() => setRetry(false), 5000)
    return () => clearTimeout(id)
  }, [retry])
  useEffect(() => {
    if (!frame || pending || retry) return
    const { day, round: r, received } = frame
    if (r.phase !== 'focus' && r.phase !== 'break') return
    if (r.phase === 'focus' && (day.quiz_state === 'pending' || day.quiz_state === 'grading')) return
    const delay = r.phase === 'break' ? r.until - Date.now()
      : (r.minutes * 60 + r.base - day.focus_sec) * 1000 - (performance.now() - received)
    const timer = window.setTimeout(expire, Math.max(0, delay))
    return () => clearTimeout(timer)
  }, [frame, pending, retry])

  return { frame, accept, pending, error, change, action }
}

const FocusContext = createContext<ReturnType<typeof useController> | null>(null)

export function FocusProvider({ children, today }: { children: ReactNode; today: boolean }) {
  const { me } = useApp()
  const state = useController(me && apiMode === 'live' ? api.userId : '', today)
  return <FocusContext.Provider value={state}>{children}</FocusContext.Provider>
}

export function useFocus() {
  return useContext(FocusContext)!
}

export function useClock(frame?: Frame) {
  const [, update] = useState(0)
  const ticking = frame?.day.running || frame?.round.phase === 'break'
  useEffect(() => {
    if (!ticking) return
    const timer = window.setInterval(() => update(n => n + 1), 250)
    return () => clearInterval(timer)
  }, [ticking])
  return frame && values(frame)
}

function clockText(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
}

export function FocusIndicator() {
  const { frame } = useFocus()
  const time = useClock(frame)
  if (!time || (!frame?.day.running && frame?.round.phase !== 'break')) return null
  return <span className="focus-indicator">{clockText(time.seconds)}</span>
}
export { duration, PomodoroRing } from './PomodoroRing'
