import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'

export interface AsyncState<T> {
  data: T | undefined
  error: unknown
  loading: boolean
  reload: () => void
  setData: (fn: (prev: T | undefined) => T | undefined) => void
}

/** Runs `fn` whenever `deps` change; ignores responses from superseded runs. */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[], enabled = true): AsyncState<T> {
  const [data, setDataState] = useState<T>()
  const [error, setError] = useState<unknown>(null)
  const [loading, setLoading] = useState(enabled)
  const [tick, setTick] = useState(0)
  const run = useRef(0)

  useEffect(() => {
    if (!enabled) {
      setLoading(false)
      return
    }
    const id = ++run.current
    setLoading(true)
    setError(null)
    fn().then(
      (v) => id === run.current && (setDataState(v), setLoading(false)),
      (e) => id === run.current && (setError(e), setLoading(false)),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, enabled])

  const reload = useCallback(() => setTick((t) => t + 1), [])
  const setData = useCallback((f: (prev: T | undefined) => T | undefined) => setDataState(f), [])
  return { data, error, loading, reload, setData }
}

export type Space = 'learn' | 'studio' | 'index' | 'graph' | 'review' | 'today'

export interface Route {
  space: Space
  params: URLSearchParams
}

function parse(): Route {
  const [path, query = ''] = window.location.hash.replace(/^#\/?/, '').split('?')
  const space = (['learn', 'studio', 'index', 'graph', 'review', 'today'] as const).find((s) => s === path) ?? 'learn'
  return { space, params: new URLSearchParams(query) }
}

let cached = parse()
const subscribe = (cb: () => void) => {
  const on = () => {
    cached = parse()
    cb()
  }
  window.addEventListener('hashchange', on)
  return () => window.removeEventListener('hashchange', on)
}

export function useRoute(): Route {
  return useSyncExternalStore(subscribe, () => cached)
}

export function navigate(space: Space, params?: Record<string, string | number | null | undefined>) {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params ?? {})) if (v != null && v !== '') qs.set(k, String(v))
  const s = qs.toString()
  window.location.hash = `/${space}${s ? `?${s}` : ''}`
}

export type Device = 'desktop' | 'tablet' | 'phone'

/** >1280 desktop three-pane, 768–1280 tablet split (Android first), <768 single column. */
export function useDevice(): Device {
  const phone = useMedia('(max-width: 767px)')
  const desktop = useMedia('(min-width: 1281px)')
  return phone ? 'phone' : desktop ? 'desktop' : 'tablet'
}

export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(query)
      m.addEventListener('change', cb)
      return () => m.removeEventListener('change', cb)
    },
    () => window.matchMedia(query).matches,
  )
}
