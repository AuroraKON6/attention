import { useCallback, useEffect, useRef, useState } from 'react'
import { readPomodoroPrefs, writePomodoroPrefs } from '../theme/prefsBridge'
import { normalizePomodoroPrefs, type PomodoroPrefs } from './pomodoroPresets'

export type PomodoroUpdate = PomodoroPrefs | ((previous: PomodoroPrefs) => PomodoroPrefs)

/** Per-user uiPrefs.pomodoro binding; the active round stays owned by FocusTimer/localStorage. */
export function usePomodoroPrefs(userId?: string | null) {
  const scope = userId || 'guest'
  const [prefs, setPrefs] = useState<PomodoroPrefs>(() => readPomodoroPrefs(scope))
  const latest = useRef(prefs)
  latest.current = prefs

  useEffect(() => {
    const sync = () => {
      const next = readPomodoroPrefs(scope)
      latest.current = next
      setPrefs(next)
    }
    sync()
    window.addEventListener('attention:pomodoro-changed', sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener('attention:pomodoro-changed', sync)
      window.removeEventListener('storage', sync)
    }
  }, [scope])

  const save = useCallback((update: PomodoroUpdate) => {
    const next = normalizePomodoroPrefs(typeof update === 'function' ? update(latest.current) : update)
    latest.current = next
    writePomodoroPrefs(scope, next)
    setPrefs(next)
    return next
  }, [scope])

  return [prefs, save] as const
}
