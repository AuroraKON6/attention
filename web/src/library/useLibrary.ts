import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError, docs } from '../api'
import type { Crumb, Doc, DocKind, DocMeta, TagCount } from '../api/v3types'

const ROOT = ''
const keyOf = (parent: string | null) => parent ?? ROOT
const expandedKey = (scope: string) => `lumina.tree.${scope}`

const ERRORS: Record<string, string> = {
  folder_not_empty: '文件夹里还有内容，请先移走或删除其中的笔记',
  duplicate_name: '同一位置已有同名项目',
  revision_conflict: '内容已在别处更新，已刷新目录，请重试',
  folder_cycle: '不能移动到它自己或它的子文件夹里',
  invalid_title: '名称不可用：不能为空，也不能包含 / \\ [ ] | # ^ 等符号',
  parent_not_folder: '只能放进文件夹',
  markdown_required: '只能导入 .md 文件',
  note_required: '只有笔记可以导出为 Markdown',
  document_not_found: '找不到这一项，可能已被删除',
}

export function describeError(e: unknown, fallback: string): string {
  if (!(e instanceof ApiError)) return fallback
  if (e.isNetwork) return '网络不可用，请稍后重试'
  if (ERRORS[e.code]) return ERRORS[e.code]
  if (e.status === 409) return ERRORS.revision_conflict
  if (e.status === 422) return ERRORS.invalid_title
  if (e.status === 404) return '找不到这一项，可能已被删除'
  return fallback
}

export interface Library {
  children: Record<string, DocMeta[] | undefined>
  expanded: Set<string>
  loadingRoot: boolean
  error: unknown
  tags: TagCount[]
  tagsError: boolean
  retryTags: () => void
  filterError: boolean
  retryFilter: () => void
  tag: string | null
  tagged: DocMeta[] | null
  setTag: (t: string | null) => void
  isEmpty: boolean
  toggle: (id: string, open?: boolean) => void
  reveal: (crumbs: Crumb[]) => void
  refresh: () => Promise<void>
  create: (kind: DocKind, parent: string | null, title?: string, markdown?: string) => Promise<Doc>
  rename: (item: DocMeta, title: string) => Promise<Doc>
  move: (item: DocMeta, parent: string | null) => Promise<Doc>
  /** V14-22: toggle the AI-invisibility lock; reading/editing/export stay unlocked, zero PIN. */
  setAiExcluded: (item: DocMeta, value: 0 | 1) => Promise<Doc>
  remove: (item: DocMeta) => Promise<void>
  importFile: (file: File, parent: string | null) => Promise<Doc>
  exportDoc: (item: { id: string; title: string }) => Promise<void>
  /** Folds a saved note's metadata (title, tags, rev) back into the tree. */
  upsert: (doc: DocMeta) => void
  find: (id: string) => DocMeta | undefined
}

function loadExpanded(scope: string): Set<string> {
  if (!scope) return new Set()
  try {
    return new Set(JSON.parse(localStorage.getItem(expandedKey(scope)) ?? '[]') as string[])
  } catch {
    return new Set()
  }
}

export function useLibrary(): Library {
  const [children, setChildren] = useState<Record<string, DocMeta[] | undefined>>({})
  const [scope, setScope] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [loadingRoot, setLoadingRoot] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [tags, setTags] = useState<TagCount[]>([])
  const [tag, setTag] = useState<string | null>(null)
  const [tagged, setTagged] = useState<DocMeta[] | null>(null)
  const [tagsError, setTagsError] = useState(false)
  const [filterError, setFilterError] = useState(false)
  const [filterRun, setFilterRun] = useState(0)
  const childrenRef = useRef(children)
  childrenRef.current = children

  const load = useCallback(async (parent: string | null) => {
    const items = await docs.list(parent)
    setChildren((c) => ({ ...c, [keyOf(parent)]: items }))
    return items
  }, [])

  const loadTags = useCallback(() => {
    setTagsError(false)
    docs.tags().then(setTags, () => setTagsError(true))
  }, [])

  const refresh = useCallback(async () => {
    setError(null)
    try {
      if (!api.userId) await api.me()
      const stored = loadExpanded(api.userId)
      setScope(api.userId)
      setExpanded(stored)
      await Promise.all([load(null), ...[...stored].map((id) => load(id).catch(() => [] as DocMeta[]))])
      loadTags()
    } catch (e) {
      setError(e)
    } finally {
      setLoadingRoot(false)
    }
  }, [load, loadTags])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (scope && scope === api.userId) localStorage.setItem(expandedKey(scope), JSON.stringify([...expanded]))
  }, [scope, expanded])

  useEffect(() => {
    setFilterError(false)
    setTagged(tag ? [] : null)
    if (!tag) return
    let alive = true
    docs.list(null, { tag }).then(
      (items) => alive && setTagged(items),
      () => alive && setFilterError(true),
    )
    return () => {
      alive = false
    }
  }, [tag, filterRun])

  const toggle = useCallback(
    (id: string, open?: boolean) => {
      setExpanded((s) => {
        const next = new Set(s)
        const want = open ?? !s.has(id)
        if (want) next.add(id)
        else next.delete(id)
        return next
      })
      if (open !== false) void load(id).catch(() => {})
    },
    [load],
  )

  const reveal = useCallback(
    (crumbs: Crumb[]) => {
      if (!crumbs.length) return
      setExpanded((s) => new Set([...s, ...crumbs.map((c) => c.id)]))
      for (const c of crumbs) void load(c.id).catch(() => {})
    },
    [load],
  )

  const afterChange = useCallback(
    async (...parents: (string | null)[]) => {
      await Promise.all([...new Set(parents)].map((p) => load(p).catch(() => [])))
      loadTags()
    },
    [load, loadTags],
  )

  const create = useCallback(
    async (kind: DocKind, parent: string | null, title?: string, markdown?: string) => {
      const base = title?.trim() || (kind === 'folder' ? '新建文件夹' : '未命名笔记')
      for (let n = 1; ; n++) {
        try {
          const doc = await docs.create({ kind, title: n === 1 ? base : `${base} ${n}`, parent_id: parent, ...(kind === 'note' ? { markdown: markdown ?? '' } : {}) })
          if (parent) toggle(parent, true)
          await afterChange(parent)
          return doc
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 409) || n >= 30) throw e
        }
      }
    },
    [afterChange, toggle],
  )

  const rename = useCallback(
    async (item: DocMeta, title: string) => {
      const doc = await docs.patch(item.id, { base_rev: item.rev, title: title.trim() })
      await afterChange(item.parent_id)
      return doc
    },
    [afterChange],
  )

  const move = useCallback(
    async (item: DocMeta, parent: string | null) => {
      const doc = await docs.patch(item.id, { base_rev: item.rev, parent_id: parent })
      if (parent) toggle(parent, true)
      await afterChange(item.parent_id, parent)
      return doc
    },
    [afterChange, toggle],
  )

  const setAiExcluded = useCallback(
    async (item: DocMeta, value: 0 | 1) => {
      const doc = await docs.patch(item.id, { base_rev: item.rev, ai_excluded: value })
      await afterChange(item.parent_id)
      return doc
    },
    [afterChange],
  )

  const remove = useCallback(
    async (item: DocMeta) => {
      try {
        await docs.remove(item.id, item.rev)
      } finally {
        await afterChange(item.parent_id)
      }
    },
    [afterChange],
  )

  const importFile = useCallback(
    async (file: File, parent: string | null) => {
      const text = await file.text()
      const doc = await docs.importMarkdown({ parent_id: parent, filename: file.name, text })
      await afterChange(parent)
      return doc
    },
    [afterChange],
  )

  const exportDoc = useCallback(async (item: { id: string; title: string }) => {
    const { filename, text } = await docs.exportMarkdown(item.id)
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = filename || `${item.title}.md`
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }, [])

  const upsert = useCallback(
    (doc: DocMeta) => {
      const meta: DocMeta = { id: doc.id, parent_id: doc.parent_id, kind: doc.kind, title: doc.title, tags: doc.tags, rev: doc.rev, updated_at: doc.updated_at, ai_excluded: doc.ai_excluded, effective_ai_excluded: doc.effective_ai_excluded }
      let prev: DocMeta | undefined
      for (const list of Object.values(childrenRef.current)) prev ??= list?.find((x) => x.id === doc.id)
      if (prev && prev.parent_id !== doc.parent_id) {
        void afterChange(prev.parent_id, doc.parent_id)
        return
      }
      if (prev && prev.tags.join('\u0000') !== doc.tags.join('\u0000')) loadTags()
      setChildren((c) => {
        const k = keyOf(doc.parent_id)
        const list = c[k]
        const at = list?.findIndex((x) => x.id === doc.id) ?? -1
        if (!list || at < 0) return c
        const next = list.slice()
        next[at] = meta
        return { ...c, [k]: next }
      })
      setTagged((t) => t?.map((x) => (x.id === doc.id ? meta : x)) ?? t)
    },
    [afterChange, loadTags],
  )

  const find = useCallback(
    (id: string) => {
      for (const list of Object.values(children)) {
        const hit = list?.find((x) => x.id === id)
        if (hit) return hit
      }
      return tagged?.find((x) => x.id === id)
    },
    [children, tagged],
  )

  const isEmpty = useMemo(() => !loadingRoot && !error && (children[ROOT]?.length ?? 0) === 0, [loadingRoot, error, children])

  return {
    children, expanded, loadingRoot, error, tags, tagsError, retryTags: loadTags, filterError,
    retryFilter: () => setFilterRun((n) => n + 1), tag, tagged, setTag, isEmpty, toggle, reveal,
    refresh, create, rename, move, setAiExcluded, remove, importFile, exportDoc, upsert, find,
  }
}
