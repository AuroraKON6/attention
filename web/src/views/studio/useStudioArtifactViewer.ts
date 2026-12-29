import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ApiError } from '../../api/http'
import { studio, type StudioArtifact, type Work, type WorkProgress } from '../../api/v3_studio'
import { useApp } from '../../state/app'
import { failText } from './read'

export async function fetchViewerArtifact(id: string, signal?: AbortSignal): Promise<StudioArtifact> {
  try { return await studio.work(id, signal) }
  catch (err) {
    if (err instanceof ApiError && err.status === 404) return studio.artifact(id, signal)
    throw err
  }
}

/** Shared work -> 404 -> artifact loader with abort/seq and identity guards for StudioDock. */
export function useStudioArtifactViewer(artifactId?: string | null) {
  const { toast, me, authUser } = useApp()
  const userKey = authUser?.user_id ?? me?.user_id ?? ''
  const [artifact, setArtifact] = useState<StudioArtifact | null>(null)
  const [revision, setRevision] = useState(0)
  const seq = useRef(0), abort = useRef<AbortController | null>(null)
  const userNow = useRef(userKey), previousUser = useRef(userKey), lastId = useRef<string | null>(null)
  userNow.current = userKey
  const cancel = useCallback(() => { seq.current += 1; abort.current?.abort(); abort.current = null }, [])
  useEffect(() => () => { cancel() }, [cancel])
  useEffect(() => {
    if (previousUser.current === userKey) return
    previousUser.current = userKey; cancel(); lastId.current = null; setArtifact(null)
  }, [userKey, cancel])
  useEffect(() => {
    const bump = () => setRevision((n) => n + 1)
    window.addEventListener('studio-artifact', bump)
    return () => window.removeEventListener('studio-artifact', bump)
  }, [])
  const openArtifact = useCallback(async (id: string) => {
    const run = ++seq.current
    abort.current?.abort()
    const ac = new AbortController(); abort.current = ac
    const user = userNow.current; lastId.current = id
    try {
      const art = await fetchViewerArtifact(id, ac.signal)
      if (run !== seq.current || user !== userNow.current || ac.signal.aborted) return null
      setArtifact(art); return art
    } catch (e) {
      if (run !== seq.current || user !== userNow.current || ac.signal.aborted) return null
      const text = failText(e); if (text) toast(text); return null
    }
  }, [toast])
  useEffect(() => { if (artifactId) void openArtifact(artifactId) }, [artifactId, revision, openArtifact])
  const close = useCallback(() => { cancel(); lastId.current = null; setArtifact(null) }, [cancel])
  const refresh = useCallback(() => {
    const id = lastId.current ?? artifactId
    return id ? openArtifact(id) : Promise.resolve(null)
  }, [artifactId, openArtifact])
  return { artifact, openArtifact, close, refresh }
}

/** Debounced full progress snapshot saver: one request in flight, strictly serial drain, 409 keeps local draft. */
export type FlushResult = { ok: boolean; conflict?: boolean }
export type ProgressConflict = { draft: WorkProgress; serverRev: number }
export function useWorkProgress(opts: {
  workId: string; contentKey: string; rev: number; initialProgress: WorkProgress
  onUpdated: (work: Work) => void; toast: (msg: ReactNode) => void
}) {
  const { workId, contentKey, rev } = opts
  const [state, setState] = useState(() => ({ key: contentKey, value: opts.initialProgress }))
  const [progressConflict, setProgressConflict] = useState<ProgressConflict | null>(null)
  const initialRef = useRef(opts.initialProgress); initialRef.current = opts.initialProgress
  const updatedRef = useRef(opts.onUpdated); updatedRef.current = opts.onUpdated
  const toastRef = useRef(opts.toast); toastRef.current = opts.toast
  const workIdRef = useRef(workId); workIdRef.current = workId
  const valueRef = useRef(opts.initialProgress), conflictRef = useRef<ProgressConflict | null>(null)
  const latestRevRef = useRef(rev), pending = useRef<WorkProgress | null>(null)
  const draining = useRef<Promise<FlushResult> | null>(null)
  const timer = useRef<number | undefined>(undefined), mounted = useRef(true)
  const markConflict = (next: ProgressConflict | null) => {
    if (next && timer.current) { window.clearTimeout(timer.current); timer.current = undefined }
    conflictRef.current = next
    if (mounted.current) setProgressConflict(next)
  }
  useEffect(() => { latestRevRef.current = rev }, [rev])
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; if (timer.current) window.clearTimeout(timer.current) } }, [])
  const startDrain = useCallback((): Promise<FlushResult> => {
    if (draining.current) return draining.current
    if (conflictRef.current) return Promise.resolve({ ok: false, conflict: true })
    const task = (async (): Promise<FlushResult> => {
      let ok = true, conflict = false
      while (pending.current && !conflictRef.current) {
        const snapshot = pending.current; pending.current = null
        try {
          const updated = await studio.updateProgress(workIdRef.current, latestRevRef.current, snapshot)
          latestRevRef.current = updated.rev
          if (mounted.current) updatedRef.current(updated)
          if (conflictRef.current) markConflict(null)
        } catch (e) {
          ok = false
          if (e instanceof ApiError && e.status === 409) {
            conflict = true
            const body = e.body as { current_rev?: unknown } | null
            if (typeof body?.current_rev === 'number') latestRevRef.current = body.current_rev
            const draft = pending.current ?? valueRef.current ?? snapshot
            pending.current = draft
            markConflict({ draft, serverRev: latestRevRef.current })
            if (mounted.current) toastRef.current('作品已在别处更新，本地修改已保留，请核对后继续')
            try {
              const fresh = await studio.work(workIdRef.current)
              latestRevRef.current = fresh.rev
              if (mounted.current) updatedRef.current(fresh)
              const held = conflictRef.current as ProgressConflict | null
              if (held) markConflict({ draft: held.draft, serverRev: fresh.rev })
            } catch { /* the 409 revision remains available for an explicit retry */ }
          } else if (mounted.current) { const text = failText(e); if (text) toastRef.current(text) }
          break
        }
      }
      return conflict || conflictRef.current ? { ok: false, conflict: true } : { ok }
    })()
    draining.current = task
    task.then(() => { if (draining.current === task) draining.current = null })
    return task
  }, [])
  const queue = useCallback((next: WorkProgress) => {
    setState({ key: contentKey, value: next }); valueRef.current = next; pending.current = next
    if (conflictRef.current) { markConflict({ draft: next, serverRev: conflictRef.current.serverRev }); return }
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => { timer.current = undefined; void startDrain() }, 500)
  }, [contentKey, startDrain])
  const flush = useCallback(async (): Promise<FlushResult> => {
    if (timer.current) { window.clearTimeout(timer.current); timer.current = undefined }
    if (draining.current) await draining.current
    if (conflictRef.current) return { ok: false, conflict: true }
    if (pending.current) return startDrain()
    return { ok: true }
  }, [startDrain])
  const retryConflictSave = useCallback(async (): Promise<FlushResult> => {
    if (!conflictRef.current) return flush()
    if (draining.current) await draining.current
    const held = conflictRef.current
    if (!held) return { ok: true }
    pending.current = valueRef.current ?? held.draft
    latestRevRef.current = held.serverRev
    markConflict(null)
    const result = await startDrain()
    return conflictRef.current ? { ok: false, conflict: true } : result
  }, [flush, startDrain])
  const discardConflict = useCallback(() => {
    pending.current = null
    if (timer.current) { window.clearTimeout(timer.current); timer.current = undefined }
    markConflict(null)
  }, [])
  useEffect(() => {
    const onHide = () => { void flush() }
    window.addEventListener('pagehide', onHide)
    return () => { window.removeEventListener('pagehide', onHide); void flush() }
  }, [flush])
  useEffect(() => {
    if (state.key === contentKey) return
    if (timer.current) { window.clearTimeout(timer.current); timer.current = undefined }
    pending.current = null; markConflict(null); valueRef.current = initialRef.current
    setState({ key: contentKey, value: initialRef.current })
  }, [contentKey, state.key])
  const value = state.key === contentKey ? state.value : opts.initialProgress
  valueRef.current = value
  return { progress: value, queue, flush, progressConflict, retryConflictSave, discardConflict }
}
