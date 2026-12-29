import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { docs } from '../api'

export type PinKind = 'note' | 'source'
export type PinnedItem = { kind: PinKind; id: string }

const keyFor = (userId: string) => `lumina:pinned:${userId}`

function readPinned(userId: string): PinnedItem[] {
  if (!userId) return []
  try {
    const raw = JSON.parse(localStorage.getItem(keyFor(userId)) ?? '[]') as unknown
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const items: PinnedItem[] = []
    for (const value of raw) {
      if (!value || typeof value !== 'object') continue
      const { kind, id } = value as { kind?: unknown; id?: unknown }
      if ((kind !== 'note' && kind !== 'source') || typeof id !== 'string' || !id) continue
      const key = kind + ':' + id
      if (seen.has(key)) continue
      seen.add(key)
      items.push({ kind, id })
    }
    return items
  } catch {
    return []
  }
}

function writePinned(userId: string, items: PinnedItem[]) {
  if (!userId) return
  try {
    localStorage.setItem(keyFor(userId), JSON.stringify(items))
  } catch {
    /* storage can be unavailable in private windows */
  }
}

export interface PinnedApi {
  userId: string
  items: PinnedItem[]
  noteTitles: Record<string, string>
  isPinned: (kind: PinKind, id: string) => boolean
  toggle: (kind: PinKind, id: string) => void
  remove: (kind: PinKind, id: string) => void
}

/** Per-user pinned notes and sources, with stale entries pruned against the server library. */
export function usePinned(userId: string, revision?: unknown): PinnedApi {
  const [state, setState] = useState(() => ({ userId, items: readPinned(userId) }))
  const [noteTitles, setNoteTitles] = useState<Record<string, string>>({})
  const items = state.userId === userId ? state.items : []
  const itemsRef = useRef<PinnedItem[]>(items)
  itemsRef.current = items
  const noteTitlesRef = useRef<Record<string, string>>(noteTitles)
  noteTitlesRef.current = noteTitles

  useEffect(() => {
    setState((prev) => (prev.userId === userId ? prev : { userId, items: readPinned(userId) }))
  }, [userId])

  useEffect(() => {
    if (state.userId === userId) writePinned(userId, state.items)
  }, [state, userId])

  useEffect(() => {
    if (!userId) return
    const current = itemsRef.current
    if (!current.length) {
      if (Object.keys(noteTitlesRef.current).length) setNoteTitles({})
      return
    }
    let alive = true
    const hasNotes = current.some((item) => item.kind === 'note')
    const hasSources = current.some((item) => item.kind === 'source')
    void Promise.all([
      hasNotes
        ? docs.paths().then((list) => {
            const titles: Record<string, string> = {}
            for (const entry of list) titles[entry.id] = entry.title
            return titles
          }).catch(() => null)
        : Promise.resolve(null),
      hasSources
        ? docs.sources().then((list) => new Set(list.map((entry) => entry.source_id))).catch(() => null)
        : Promise.resolve(null),
    ]).then(([titles, sourceIds]) => {
      if (!alive) return
      if (titles) setNoteTitles(titles)
      setState((prev) => {
        if (prev.userId !== userId) return prev
        const next = prev.items.filter((item) => {
          if (item.kind === 'note') return !titles || item.id in titles
          return !sourceIds || sourceIds.has(item.id)
        })
        return next.length === prev.items.length ? prev : { userId, items: next }
      })
    })
    return () => {
      alive = false
    }
  }, [userId, state.userId, revision])

  const isPinned = useCallback(
    (kind: PinKind, id: string) => items.some((item) => item.kind === kind && item.id === id),
    [items],
  )

  const toggle = useCallback(
    (kind: PinKind, id: string) => {
      if (!userId) return
      setState((prev) => {
        const base = prev.userId === userId ? prev.items : readPinned(userId)
        const exists = base.some((item) => item.kind === kind && item.id === id)
        const next = exists
          ? base.filter((item) => !(item.kind === kind && item.id === id))
          : [...base, { kind, id }]
        return { userId, items: next }
      })
    },
    [userId],
  )

  const remove = useCallback(
    (kind: PinKind, id: string) => {
      if (!userId) return
      setState((prev) => {
        const base = prev.userId === userId ? prev.items : readPinned(userId)
        return { userId, items: base.filter((item) => !(item.kind === kind && item.id === id)) }
      })
    },
    [userId],
  )

  return useMemo(
    () => ({ userId, items, noteTitles, isPinned, toggle, remove }),
    [userId, items, noteTitles, isPinned, toggle, remove],
  )
}

export const PinnedContext = createContext<PinnedApi | null>(null)

export function usePinnedContext() {
  return useContext(PinnedContext)
}
