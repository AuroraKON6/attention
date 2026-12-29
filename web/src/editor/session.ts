import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { api, ApiError, docs } from '../api'
import type { Doc, OutLink } from '../api/v3types'
import type { EditorHandle } from './NoteEditor'
import { clearDraft, DocSaver, readDraft, type SaveStatus } from './save'

export interface NoteSession {
  doc: Doc | null
  loading: boolean
  error: unknown
  /** Text the editor should show for the current epoch (server copy or restored draft). */
  text: string
  epoch: number
  title: string
  tags: string[]
  status: SaveStatus
  rejection?: number
  /** Set while a 409 holds local edits back; `serverRev` is the newer revision. */
  conflict: { serverRev: number | null } | null
  links: OutLink[]
  linksError: boolean
  retryLinks: () => void
  handle: RefObject<EditorHandle | null>
  onDocChange: (readText: () => string) => void
  setTitle: (t: string) => void
  setTags: (t: string[]) => void
  /** Moves the open note through its own save queue, so it never races its pending edits. */
  moveTo: (parent: string | null) => Promise<Doc | null>
  /** Sends pending edits and returns the latest server revision (before deleting, exporting). */
  settle: () => Promise<Doc | null>
  saveNow: () => Promise<void>
  statusNow: () => SaveStatus
  saveDocument: (id: string, markdown: string) => Promise<SaveStatus>
  refresh: () => void
  reloadFromServer: () => Promise<void>
  /** Keeps both versions: the local text becomes a new sibling note. */
  saveAsNew: () => Promise<Doc | null>
  compare: () => Promise<{ local: string; server: string; serverRev: number }>
  retry: () => void
}

const FOCUS_REFRESH_MS = 5000

export function useNoteSession(docId: string | null, opts: { onSaved: (doc: Doc) => void; toast: (m: string) => void }): NoteSession {
  const [doc, setDoc] = useState<Doc | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [text, setText] = useState('')
  const [epoch, setEpoch] = useState(0)
  const [title, setTitleState] = useState('')
  const [tags, setTagsState] = useState<string[]>([])
  const [status, setStatus] = useState<SaveStatus>('saved')
  const [conflict, setConflict] = useState<NoteSession['conflict']>(null)
  const [linksError, setLinksError] = useState(false)
  const [links, setLinks] = useState<OutLink[]>([])
  const [tick, setTick] = useState(0)
  const handle = useRef<EditorHandle | null>(null)
  const saver = useRef<DocSaver | null>(null)
  const savers = useRef(new Map<string, DocSaver>())
  const flowFlush = useRef<Promise<void> | null>(null)
  const live = useRef(opts)
  live.current = opts
  const linksTimer = useRef(0)
  const lastFocus = useRef(0)

  const loadLinks = useCallback((id: string) => {
    window.clearTimeout(linksTimer.current)
    setLinksError(false)
    const timer = window.setTimeout(() => {
      docs.links(id).then(
        (l) => linksTimer.current === timer && setLinks(l),
        () => linksTimer.current === timer && setLinksError(true),
      )
    }, 300)
    linksTimer.current = timer
  }, [])

  useEffect(() => {
    setDoc(null)
    setLinks([])
    setLinksError(false)
    setConflict(null)
    setError(null)
    setStatus('saved')
    if (!docId) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    const start = () => {
      if (!alive) return
      docs.get(docId).then(
      (d) => {
        if (!alive) return
        const readText = () => d.markdown
        const s = new DocSaver(d, readText, api.userId, {
          status: (next) => { if (saver.current === s) setStatus(next) },
          saved: (next) => {
            if (saver.current !== s) return
            setDoc(next)
            live.current.onSaved(next)
            loadLinks(next.id)
          },
          conflict: (serverRev) => { if (saver.current === s) setConflict({ serverRev }) },
          nameTaken: () => {
            if (saver.current !== s) return
            setTitleState(s.currentTitle)
            live.current.toast('同一文件夹下已有同名笔记，标题已还原')
          },
        })
        saver.current = s
        savers.current.set(d.id, s)
        const draft = readDraft(api.userId, d.id)
        const differs = draft && (draft.markdown !== d.markdown || draft.title !== d.title ||
          (draft.tags && JSON.stringify(draft.tags) !== JSON.stringify(d.tags)))
        setDoc(d)
        setText(differs ? draft.markdown : d.markdown)
        setTitleState(differs ? draft.title : d.title)
        setTagsState(differs && draft.tags ? draft.tags : d.tags)
        setEpoch((e) => e + 1)
        setLoading(false)
        loadLinks(d.id)
        if (!differs) {
          if (draft) clearDraft(api.userId, d.id)
          return
        }
        s.edit({ title: draft.title, tags: draft.tags, readText: () => draft.markdown })
        if (draft.base_rev === d.rev) {
          if (draft.rejection != null) s.reject(draft.rejection)
          else live.current.toast('已恢复本地草稿')
        } else {
          s.markConflict()
          setConflict({ serverRev: d.rev })
        }
      },
      (e) => {
        if (!alive) return
        setError(e)
        setLoading(false)
      },
    )
    }
    const pending = flowFlush.current
    flowFlush.current = null
    if (pending) void pending.then(start, start)
    else start()
    return () => {
      alive = false
      const previous = saver.current
      saver.current = null
      window.clearTimeout(linksTimer.current)
      linksTimer.current = 0
      const flush = handle.current?.flushFlow?.()
      const task = (async () => {
        if (flush) { try { await flush } catch { /* flow flush is best-effort */ } }
        if (previous) await previous.close().catch(() => {})
      })()
      flowFlush.current = task
    }
  }, [docId, tick, loadLinks])

  // An ancestor move can change breadcrumbs without changing this note's rev.
  const refresh = useCallback(() => {
    const s = saver.current
    if (!s || s.status !== 'saved') return
    docs.get(s.server.id).then((d) => {
      if (saver.current !== s || s.status !== 'saved' || d.rev < s.server.rev) return
      if (d.rev > s.server.rev) {
        s.adopt(d)
        setText(d.markdown)
        setTitleState(d.title)
        setTagsState(d.tags)
        setEpoch((e) => e + 1)
        live.current.onSaved(d)
      }
      setDoc(d)
      loadLinks(d.id)
    }, () => {})
  }, [loadLinks])

  useEffect(() => {
    const hide = () => {
      saver.current?.persistIfDirty()
      void saver.current?.flush()
    }
    const onVisibility = () => document.visibilityState === 'hidden' && hide()
    // Returning to the tab picks up edits made on another device when nothing is pending here.
    const onFocus = () => {
      if (Date.now() - lastFocus.current < FOCUS_REFRESH_MS) return
      lastFocus.current = Date.now()
      refresh()
    }
    window.addEventListener('pagehide', hide)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('pagehide', hide)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', onFocus)
    }
  }, [refresh])

  const reloadFromServer = useCallback(async () => {
    const s = saver.current
    if (!s) return
    const d = await docs.get(s.server.id)
    s.adopt(d)
    setDoc(d)
    setText(d.markdown)
    setTitleState(d.title)
    setTagsState(d.tags)
    setConflict(null)
    setEpoch((e) => e + 1)
    loadLinks(d.id)
  }, [loadLinks])

  return {
    doc,
    loading,
    error,
    text,
    epoch,
    title,
    tags,
    status,
    rejection: saver.current?.rejection,
    conflict,
    links,
    linksError,
    retryLinks: () => docId && loadLinks(docId),
    handle,
    onDocChange: useCallback((readText: () => string) => saver.current?.edit({ readText }), []),
    setTitle: useCallback((t: string) => {
      setTitleState(t)
      saver.current?.edit({ title: t })
    }, []),
    setTags: useCallback((t: string[]) => {
      setTagsState(t)
      saver.current?.edit({ tags: t })
    }, []),
    saveNow: useCallback(async () => {
      await saver.current?.flush(true)
    }, []),
    statusNow: useCallback(() => saver.current?.status ?? 'saved', []),
    saveDocument: useCallback(async (id: string, markdown: string) => {
      const s = savers.current.get(id)
      if (!s) return 'error' as SaveStatus
      s.edit({ readText: () => markdown })
      await s.flush(true)
      return s.status
    }, []),
    moveTo: useCallback(async (parent: string | null) => {
      const s = saver.current
      if (!s) return null
      s.edit({ parent })
      await s.flush()
      return s.server.parent_id === parent ? s.server : null
    }, []),
    settle: useCallback(async () => {
      const s = saver.current
      if (!s) return null
      await s.flush()
      return s.status === 'saved' ? s.server : null
    }, []),
    refresh,
    reloadFromServer,
    saveAsNew: useCallback(async () => {
      const s = saver.current
      if (!s) return null
      const base = s.currentTitle.trim() || s.server.title
      for (let n = 1; n <= 5; n++) {
        try {
          const created = await docs.create({
            kind: 'note',
            title: `${base}（本地副本${n > 1 ? ` ${n}` : ''}）`,
            parent_id: s.server.parent_id,
            markdown: handle.current?.getText() ?? '',
            tags: s.currentTags,
          })
          await reloadFromServer()
          return created
        } catch (e) {
          if (!(e instanceof ApiError && e.isConflict)) throw e
        }
      }
      return null
    }, [reloadFromServer]),
    compare: useCallback(async () => {
      const s = saver.current!
      const d = await docs.get(s.server.id)
      return { local: handle.current?.getText() ?? '', server: d.markdown, serverRev: d.rev }
    }, []),
    retry: useCallback(() => setTick((t) => t + 1), []),
  }
}
