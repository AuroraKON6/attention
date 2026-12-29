import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { ApiError } from '../api/http'
import { reader, type InkStroke } from '../api/v3_reader'
import { MAX_UNDO, onRev, randomId, syncRev } from './ink'
import { onUserSwitch } from '../state/userSwitch'

export type InkStatus = 'loading' | 'idle' | 'saving' | 'saved' | 'error' | 'conflict'

type Entry = {
  strokes: InkStroke[]
  remote: InkStroke[]
  rev: number
  clientId: string | null
  dirty: boolean
  undo: InkStroke[][]
  loaded: boolean
  loading: boolean
  saving: boolean
  status: InkStatus
  error?: string
  conflictRev?: number
  saveClientId?: string
  failed?: string
  loadCtrl?: AbortController
  saveCtrl?: AbortController
}

const entries = new Map<string, Entry>()
const subscribers = new Map<string, Set<() => void>>()
const timers = new Map<string, number>()
function currentUser() {
  try {
    const identity = localStorage.getItem('lumina.identity')
    if (identity?.startsWith('jwt.')) return identity.slice(4)
  } catch { /* use the fixture identity below */ }
  return new URLSearchParams(location.search).get('user') ?? import.meta.env.VITE_LUMINA_USER ?? 'demo'
}
let activeUser = currentUser()
onUserSwitch((id) => {
  activeUser = id || currentUser()
  for (const entry of entries.values()) {
    entry.loadCtrl?.abort()
    entry.saveCtrl?.abort()
  }
  for (const timer of timers.values()) window.clearTimeout(timer)
  timers.clear()
  entries.clear()
})

function emit(key: string) {
  subscribers.get(key)?.forEach((fn) => fn())
}

function patch(key: string, changes: Partial<Entry>) {
  const current = entries.get(key)
  if (!current) return
  entries.set(key, { ...current, ...changes })
  emit(key)
}

function entryFor(key: string, initialRev?: number) {
  let entry = entries.get(key)
  if (!entry) {
    entry = {
      strokes: [], remote: [], rev: initialRev ?? 0, clientId: null, dirty: false, undo: [],
      loaded: false, loading: false, saving: false, status: 'loading',
    }
    entries.set(key, entry)
  }
  return entry
}

function clearTimer(key: string) {
  const timer = timers.get(key)
  if (timer !== undefined) {
    window.clearTimeout(timer)
    timers.delete(key)
  }
}

function scheduleSave(sourceId: string, page: number, key: string, delay = 550) {
  clearTimer(key)
  timers.set(key, window.setTimeout(() => {
    timers.delete(key)
    void savePage(sourceId, page, key)
  }, delay))
}

async function loadPage(sourceId: string, page: number, key: string, force = false) {
  const current = entries.get(key)
  if (!current || current.loading) return
  if (current.loaded && !force && !current.dirty) return
  const ctrl = new AbortController()
  patch(key, { loading: true, loadCtrl: ctrl, status: current.dirty ? current.status : 'loading', error: undefined })
  try {
    const result = await reader.ink(sourceId, page, ctrl.signal)
    const latest = entries.get(key)
    if (!latest || ctrl.signal.aborted) return
    syncRev(sourceId, result.reader_rev)
    if (latest.dirty && !force) {
      clearTimer(key)
      patch(key, {
        loading: false, loadCtrl: undefined, loaded: true, status: 'conflict', conflictRev: result.reader_rev,
        error: '云端笔迹已更新，本地修改尚未覆盖。',
      })
      return
    }
    patch(key, {
      loading: false, loadCtrl: undefined, loaded: true, strokes: result.strokes, remote: result.strokes,
      rev: result.reader_rev, clientId: result.client_id,
      dirty: false, undo: [], status: 'idle', error: undefined, conflictRev: undefined,
      saveClientId: undefined, failed: undefined,
    })
  } catch (error) {
    const latest = entries.get(key)
    if (!latest || ctrl.signal.aborted) return
    patch(key, {
      loading: false, loadCtrl: undefined, status: 'error',
      error: error instanceof ApiError && error.isNetwork ? '暂时离线，笔迹加载失败。' : '笔迹加载失败，请重试。',
    })
  }
}

async function revalidateRemote(sourceId: string, page: number, key: string, expected: InkStroke[]) {
  const current = entries.get(key)
  if (!current) return
  clearTimer(key)
  const ctrl = new AbortController()
  patch(key, { loading: true, loadCtrl: ctrl, status: 'loading', error: undefined })
  try {
    const result = await reader.ink(sourceId, page, ctrl.signal)
    const latest = entries.get(key)
    if (!latest || ctrl.signal.aborted) return
    syncRev(sourceId, result.reader_rev)
    if (JSON.stringify(result.strokes) !== JSON.stringify(expected)) {
      patch(key, {
        loading: false, loadCtrl: undefined, loaded: true, status: 'conflict', conflictRev: result.reader_rev,
        error: '云端笔迹已更新，本地修改尚未覆盖。',
      })
      return
    }
    patch(key, {
      loading: false, loadCtrl: undefined, loaded: true, rev: result.reader_rev, clientId: result.client_id,
      remote: result.strokes, status: 'idle', error: undefined, conflictRev: undefined,
    })
    scheduleSave(sourceId, page, key)
  } catch (error) {
    if (!entries.get(key) || ctrl.signal.aborted) return
    patch(key, {
      loading: false, loadCtrl: undefined, status: 'error',
      error: error instanceof ApiError && error.isNetwork ? '暂时离线，笔迹加载失败。' : '笔迹加载失败，请重试。',
    })
  }
}

async function savePage(sourceId: string, page: number, key: string) {
  const current = entries.get(key)
  if (!current || !current.loaded || current.loading || !current.dirty || current.saving || current.status === 'conflict') return
  const strokes = current.strokes
  const signature = JSON.stringify(strokes)
  const clientId = current.saveClientId && current.failed === signature ? current.saveClientId : randomId('ink_')
  const baseRev = current.rev
  const ctrl = new AbortController()
  patch(key, { saving: true, saveCtrl: ctrl, status: 'saving', error: undefined, saveClientId: clientId, failed: signature })
  try {
    const result = await reader.saveInk(sourceId, page, baseRev, clientId, strokes, ctrl.signal)
    const latest = entries.get(key)
    if (!latest || ctrl.signal.aborted) return
    syncRev(sourceId, result.reader_rev)
    const unchanged = JSON.stringify(latest.strokes) === signature
    patch(key, {
      saving: false, saveCtrl: undefined, rev: result.reader_rev, clientId: result.client_id,
      remote: strokes, dirty: unchanged ? false : latest.dirty,
      status: unchanged ? 'saved' : 'idle',
      error: undefined, conflictRev: unchanged ? undefined : latest.conflictRev,
      saveClientId: unchanged ? undefined : clientId,
      failed: unchanged ? undefined : signature,
    })
    if (!unchanged && latest.dirty) scheduleSave(sourceId, page, key)
  } catch (error) {
    const latest = entries.get(key)
    if (!latest) return
    if (error instanceof ApiError && error.isConflict) {
      patch(key, {
        saving: false, saveCtrl: undefined, status: 'conflict', conflictRev: error.currentRev ?? latest.rev,
        error: '云端笔迹已更新，未自动覆盖。', saveClientId: undefined, failed: undefined,
      })
    } else {
      patch(key, {
        saving: false, saveCtrl: undefined, status: 'error',
        error: error instanceof ApiError && error.isNetwork ? '暂时离线，笔迹尚未保存。' : '笔迹保存失败，请重试。',
      })
    }
  }
}

function edit(sourceId: string, page: number, key: string, strokes: InkStroke[], pushUndo = true) {
  const current = entries.get(key)
  if (!current?.loaded || current.loading) return
  const undo = pushUndo ? [...current.undo, current.strokes].slice(-MAX_UNDO) : current.undo
  const keepConflict = current.status === 'conflict'
  patch(key, {
    strokes, undo, dirty: true,
    status: keepConflict ? 'conflict' : 'idle',
    error: keepConflict ? current.error : undefined,
    conflictRev: keepConflict ? current.conflictRev : undefined,
  })
  if (!keepConflict) scheduleSave(sourceId, page, key)
}

function addStroke(sourceId: string, page: number, key: string, stroke: InkStroke) {
  const current = entries.get(key)
  if (!current || current.strokes.length >= 200) return
  edit(sourceId, page, key, [...current.strokes, stroke])
}

function eraseStrokes(sourceId: string, page: number, key: string, indexes: number[]) {
  const current = entries.get(key)
  if (!current || !indexes.length) return
  const remove = new Set(indexes)
  edit(sourceId, page, key, current.strokes.filter((_, index) => !remove.has(index)))
}

function clearPage(sourceId: string, page: number, key: string) {
  const current = entries.get(key)
  if (!current || !current.strokes.length) return
  edit(sourceId, page, key, [])
}

function undoPage(sourceId: string, page: number, key: string) {
  const current = entries.get(key)
  if (!current?.loaded || current.loading || !current.undo.length) return
  const previous = current.undo[current.undo.length - 1]
  const keepConflict = current.status === 'conflict'
  patch(key, {
    strokes: previous, undo: current.undo.slice(0, -1), dirty: true,
    status: keepConflict ? 'conflict' : 'idle',
    error: keepConflict ? current.error : undefined,
  })
  if (!keepConflict) scheduleSave(sourceId, page, key)
}

function overwritePage(sourceId: string, page: number, key: string) {
  const current = entries.get(key)
  if (!current) return
  patch(key, {
    rev: current.conflictRev ?? current.rev, status: 'idle', conflictRev: undefined,
    saveClientId: undefined, failed: undefined, error: undefined,
  })
  void savePage(sourceId, page, key)
}

export function useInkPage(sourceId: string, page: number, initialRev?: number) {
  const [owner, setOwner] = useState(activeUser)
  const key = `${owner}\0${sourceId}:${page}`
  useEffect(() => onUserSwitch(() => setOwner(activeUser)), [])
  const subscribe = useCallback((callback: () => void) => {
    let set = subscribers.get(key)
    if (!set) {
      set = new Set()
      subscribers.set(key, set)
    }
    set.add(callback)
    return () => {
      set!.delete(callback)
      if (!set!.size) subscribers.delete(key)
    }
  }, [key])
  const snapshot = useCallback(() => entryFor(key, initialRev), [key, initialRev])
  const entry = useSyncExternalStore(subscribe, snapshot, snapshot)

  useEffect(() => {
    if (!entry.loaded && !entry.loading && entry.status !== 'error') void loadPage(sourceId, page, key)
  }, [sourceId, page, key, entry.loaded, entry.loading])

  useEffect(() => onRev(sourceId, (next) => {
    const current = entries.get(key)
    if (!current || next <= current.rev || current.saving || current.loading) return
    if (current.dirty) {
      void revalidateRemote(sourceId, page, key, current.remote)
      return
    }
    patch(key, { loaded: false, status: 'loading' })
    void loadPage(sourceId, page, key)
  }), [sourceId, page, key])

  useEffect(() => {
    const flush = () => {
      clearTimer(key)
      const current = entries.get(key)
      if (current?.dirty && !current.saving && current.status !== 'conflict') void savePage(sourceId, page, key)
    }
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [sourceId, page, key])

  return {
    ...entry,
    canUndo: entry.undo.length > 0,
    addStroke: (stroke: InkStroke) => addStroke(sourceId, page, key, stroke),
    eraseStrokes: (indexes: number[]) => eraseStrokes(sourceId, page, key, indexes),
    clearPage: () => clearPage(sourceId, page, key),
    undo: () => undoPage(sourceId, page, key),
    retry: () => {
      if (entry.dirty && entry.status !== 'conflict') void savePage(sourceId, page, key)
      else void loadPage(sourceId, page, key, true)
    },
    reload: () => {
      patch(key, { dirty: false, saveClientId: undefined, failed: undefined, error: undefined, conflictRev: undefined })
      void loadPage(sourceId, page, key, true)
    },
    overwrite: () => overwritePage(sourceId, page, key),
  }
}
