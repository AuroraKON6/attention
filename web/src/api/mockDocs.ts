import { ApiError } from './http'
import type { LuminaApi } from './client'
import type { DemoState } from './mock'
import type { DocsApi } from './v3'
import type { BackLink, Doc, DocCreate, DocMeta, OutLink, SearchHitV3, SourceItem, Suggestion, TagCount } from './v3types'

// In-memory stand-in for /v3/documents*, /v3/tags, /v3/search and /v3/sources so the
// dev server and screenshots work without a backend. Never bundled in production.

const WIKI = /(?<![!\\])\[\[([^[\]|\r\n]+)(?:\|([^[\]\r\n]*))?\]\]/g
const key = (s: string) => s.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim()
const sleep = <T>(v: T, ms = 90 + Math.random() * 160) => new Promise<T>((r) => setTimeout(() => r(v), ms))

/** Blank out code and math so link offsets stay aligned with the original text. */
function maskCode(md: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, ' ')
  return md.replace(/```[\s\S]*?(```|$)/g, blank).replace(/\$\$[\s\S]*?\$\$/g, blank).replace(/`[^`\n]*`/g, blank)
}

const SEED: { path: string[]; title: string; markdown?: string; tags?: string[] }[] = [
  { path: [], title: '读书笔记' },
  {
    path: ['读书笔记'],
    title: '如何做阅读笔记',
    tags: ['方法'],
    markdown: [
      '# 如何做阅读笔记',
      '',
      '> 读一遍不如写一遍，写一遍不如讲一遍。',
      '',
      '## 三步法',
      '',
      '1. **先通读**：只划重点，不急着记。',
      '2. *再复述*：合上书，用自己的话写下来。',
      '3. 最后把要点拆成卡片，链接到 [[卡片写作]]。',
      '',
      '- [x] 读完第一章',
      '- [ ] 整理第二章的卡片',
      '',
      '```python',
      'def recall(note):',
      '    return note.strip()',
      '```',
    ].join('\n'),
  },
  {
    path: [],
    title: '卡片写作',
    tags: ['方法', '写作'],
    markdown: [
      '# 卡片写作',
      '',
      '每张卡片只讲一件事，并写清它和 [[读书笔记/如何做阅读笔记|阅读笔记方法]] 的关系。',
      '',
      '行内公式 $a^2 + b^2 = c^2$ 会在离开这一行后排版。',
      '',
      '$$',
      '\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}',
      '$$',
      '',
      '还没写的主题也可以先链上：[[间隔重复]]。',
    ].join('\n'),
  },
]

export function createMockDocs(legacy: LuminaApi, demo: DemoState): DocsApi {
  const docs = new Map<string, Doc>()
  let counter = 0
  const now = () => new Date().toISOString()
  const newId = () => `d${(++counter).toString(36)}_${Math.random().toString(36).slice(2, 7)}`

  function gate<T>(fn: () => T): Promise<T> {
    if (demo === 'loading') return new Promise(() => {})
    if (demo === 'error') return sleep(null).then(() => Promise.reject(new ApiError(502, 'upstream_failed')))
    if (demo === 'offline') return sleep(null).then(() => Promise.reject(new ApiError(0, 'network_error')))
    try {
      return sleep(fn())
    } catch (e) {
      return sleep(null).then(() => Promise.reject(e))
    }
  }

  const meta = (d: Doc): DocMeta => ({ id: d.id, parent_id: d.parent_id, kind: d.kind, title: d.title, tags: d.tags, rev: d.rev, updated_at: d.updated_at })
  const get = (id: string) => {
    const d = docs.get(id)
    if (!d) throw new ApiError(404, 'document_not_found')
    return d
  }
  const pathOf = (d: Doc): string => {
    const parts = [d.title]
    let p = d.parent_id ? docs.get(d.parent_id) : undefined
    while (p) {
      parts.unshift(p.title)
      p = p.parent_id ? docs.get(p.parent_id) : undefined
    }
    return parts.join('/')
  }
  const crumbs = (d: Doc) => {
    const out: { id: string; title: string }[] = []
    let p = d.parent_id ? docs.get(d.parent_id) : undefined
    while (p) {
      out.unshift({ id: p.id, title: p.title })
      p = p.parent_id ? docs.get(p.parent_id) : undefined
    }
    return out
  }
  const full = (d: Doc): Doc => ({ ...d, breadcrumbs: crumbs(d) })

  function checkName(parent: string | null, title: string, self?: string) {
    const t = title.trim()
    if (!t || /[/\\[\]|#^]/.test(t) || t === '.' || t === '..') throw new ApiError(422, 'invalid_title')
    if (parent) {
      const p = docs.get(parent)
      if (!p) throw new ApiError(404, 'document_not_found')
      if (p.kind !== 'folder') throw new ApiError(422, 'parent_not_folder')
    }
    for (const d of docs.values()) {
      if (d.id !== self && d.parent_id === parent && key(d.title) === key(t)) throw new ApiError(409, 'duplicate_name', { detail: 'duplicate_name', rev: d.rev })
    }
  }

  function resolve(token: string): Pick<OutLink, 'target_id' | 'status' | 'path'> {
    const notes = [...docs.values()].filter((d) => d.kind === 'note')
    const hits = token.includes('/') ? notes.filter((d) => key(pathOf(d)) === key(token)) : notes.filter((d) => key(d.title) === key(token))
    if (hits.length === 1) return { target_id: hits[0].id, status: 'resolved', path: pathOf(hits[0]) }
    return { target_id: null, status: hits.length ? 'ambiguous' : 'unresolved', path: null }
  }

  function linksOf(d: Doc): OutLink[] {
    return [...maskCode(d.markdown).matchAll(WIKI)].map((m) => ({
      token: m[1].trim(),
      alias: m[2]?.trim() || null,
      offset: m.index ?? 0,
      ...resolve(m[1].trim()),
    }))
  }

  function create(body: DocCreate): Doc {
    const parent = body.parent_id ?? null
    checkName(parent, body.title)
    const d: Doc = {
      id: newId(),
      parent_id: parent,
      kind: body.kind,
      title: body.title.trim(),
      tags: body.kind === 'note' ? [...new Set(body.tags ?? [])] : [],
      rev: 1,
      updated_at: now(),
      markdown: body.kind === 'note' ? body.markdown ?? '' : '',
    }
    docs.set(d.id, d)
    return full(d)
  }

  if (demo !== 'empty') {
    for (const s of SEED) {
      let parent: string | null = null
      for (const part of s.path) parent = [...docs.values()].find((d) => d.parent_id === parent && d.title === part)!.id
      create({ kind: s.markdown == null ? 'folder' : 'note', title: s.title, parent_id: parent, markdown: s.markdown, tags: s.tags })
    }
  }

  const sortKey = (a: DocMeta, b: DocMeta) => (a.kind === b.kind ? 0 : a.kind === 'folder' ? -1 : 1) || key(a.title).localeCompare(key(b.title)) || a.id.localeCompare(b.id)

  return {
    list: (parentId, opts) =>
      gate(() =>
        [...docs.values()]
          .filter((d) => (opts?.tag ? d.tags.some((t) => key(t) === key(opts.tag!)) : d.parent_id === parentId))
          .map(meta)
          .sort(sortKey),
      ),
    get: (id) => gate(() => full(get(id))),
    create: (body) => gate(() => create(body)),
    patch: (id, body) =>
      gate(() => {
        const d = get(id)
        if (body.base_rev !== d.rev) throw new ApiError(409, 'revision_conflict', { detail: 'revision_conflict', rev: d.rev })
        const parent = body.parent_id !== undefined ? body.parent_id : d.parent_id
        if (body.title !== undefined || body.parent_id !== undefined) checkName(parent, body.title ?? d.title, d.id)
        for (let p = parent; p; p = docs.get(p)?.parent_id ?? null) if (p === d.id) throw new ApiError(409, 'folder_cycle', { detail: 'folder_cycle', rev: d.rev })
        const next: Doc = {
          ...d,
          title: body.title?.trim() ?? d.title,
          parent_id: parent,
          markdown: d.kind === 'note' ? body.markdown ?? d.markdown : '',
          tags: d.kind === 'note' && body.tags ? [...new Set(body.tags)] : d.tags,
          rev: d.rev + 1,
          updated_at: now(),
        }
        docs.set(id, next)
        return full(next)
      }),
    remove: (id, baseRev) =>
      gate(() => {
        const d = get(id)
        if (baseRev !== d.rev) throw new ApiError(409, 'revision_conflict', { detail: 'revision_conflict', rev: d.rev })
        if ([...docs.values()].some((x) => x.parent_id === id)) throw new ApiError(409, 'folder_not_empty', { detail: 'folder_not_empty', rev: d.rev })
        docs.delete(id)
      }),
    links: (id) => gate(() => linksOf(get(id))),
    backlinks: (id) =>
      gate(() => {
        const out: BackLink[] = []
        for (const d of docs.values()) {
          if (d.kind !== 'note') continue
          for (const l of linksOf(d)) {
            if (l.target_id !== id) continue
            const line = d.markdown.slice(Math.max(0, d.markdown.lastIndexOf('\n', l.offset) + 1)).split('\n')[0]
            out.push({ doc_id: d.id, title: d.title, offset: l.offset, snippet: line.slice(0, 140) })
          }
        }
        return out
      }),
    suggest: (q) =>
      gate((): Suggestion[] =>
        [...docs.values()]
          .filter((d) => d.kind === 'note' && key(pathOf(d)).includes(key(q)))
          .slice(0, 20)
          .map((d) => ({ id: d.id, title: d.title, path: pathOf(d) })),
      ),
    paths: () =>
      gate((): Suggestion[] =>
        [...docs.values()].filter((d) => d.kind === 'note').map((d) => ({ id: d.id, title: d.title, path: pathOf(d) })),
      ),
    importMarkdown: (body) =>
      gate(() => {
        const title = body.filename.replace(/\.(md|markdown|txt)$/i, '').trim() || '导入的笔记'
        return create({ kind: 'note', title, parent_id: body.parent_id ?? null, markdown: body.text })
      }),
    exportMarkdown: (id) =>
      gate(() => {
        const d = get(id)
        return { filename: `${d.title.replace(/[\\/:*?"<>|]/g, '_')}.md`, text: d.markdown }
      }),
    tags: () =>
      gate((): TagCount[] => {
        const counts = new Map<string, number>()
        for (const d of docs.values()) for (const t of d.tags) counts.set(t, (counts.get(t) ?? 0) + 1)
        return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
      }),
    search: async (q, scope = 'all', limit = 30) => {
      const terms = key(q).split(' ').filter(Boolean)
      const docHits = await gate((): SearchHitV3[] =>
        scope !== 'all' && scope !== 'document'
          ? []
          : [...docs.values()].flatMap((d) => {
              if (d.kind !== 'note') return []
              const hay = key(`${d.title}\n${d.markdown}`)
              if (!terms.every((t) => hay.includes(t))) return []
              const at = Math.max(0, key(d.markdown).indexOf(terms[0]))
              const start = Math.max(0, at - 30)
              return [{ channel: 'document' as const, score: 0.6 + Math.min(0.4, terms.length * 0.1), snippet: d.markdown.slice(start, start + 120) || d.title, target: { doc_id: d.id, offset: at }, title: d.title }]
            }),
      )
      const legacyHits =
        scope === 'all' || scope === 'node' || scope === 'source'
          ? (await legacy.search(q, limit)).hits
              .filter((h) => scope === 'all' || h.channel === scope)
              .map((h): SearchHitV3 => ({ channel: h.channel, score: h.score, snippet: h.snippet, target: { source_id: h.source_id, node_id: h.node_id, start_sec: h.start_sec } }))
          : []
      return [...docHits, ...legacyHits].sort((a, b) => b.score - a.score).slice(0, limit)
    },
    sources: () => gate((): SourceItem[] => legacy.knownSources().map((s) => ({ source_id: s.id, kind: s.kind === 'course' ? 'video' : s.kind, title: s.title, url: s.url }))),
  }
}
