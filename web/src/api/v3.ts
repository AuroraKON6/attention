import type { Transport } from './http'
import type {
  BackLink,
  Doc,
  DocCreate,
  DocImport,
  DocMeta,
  DocPatch,
  OutLink,
  Page,
  SearchHitV3,
  SearchScope,
  SourceItem,
  Suggestion,
  TagCount,
} from './v3types'

/** The v3 notebook, library and search surface (contract §3.1, §3.3). */
export interface DocsApi {
  list(parentId: string | null, opts?: { tag?: string }): Promise<DocMeta[]>
  get(id: string): Promise<Doc>
  create(body: DocCreate): Promise<Doc>
  patch(id: string, body: DocPatch): Promise<Doc>
  remove(id: string, baseRev: number): Promise<void>
  links(id: string): Promise<OutLink[]>
  backlinks(id: string): Promise<BackLink[]>
  suggest(q: string): Promise<Suggestion[]>
  /** Every note's id, title and library path (suggest with an empty query, all pages). */
  paths(): Promise<Suggestion[]>
  importMarkdown(body: DocImport): Promise<Doc>
  exportMarkdown(id: string): Promise<{ filename: string; text: string }>
  tags(): Promise<TagCount[]>
  search(q: string, scope?: SearchScope, limit?: number): Promise<SearchHitV3[]>
  sources(): Promise<SourceItem[]>
}

type Listed<T> = T[] | { items: T[] } | { hits: T[] }

export function listOf<T>(data: Listed<T> | null | undefined): T[] {
  if (!data) return []
  if (Array.isArray(data)) return data
  return 'items' in data ? data.items : data.hits
}

const MAX_PAGES = 40

export function createLiveDocs(t: Transport): DocsApi {
  const enc = encodeURIComponent
  const v3 = <T>(method: string, path: string, body?: unknown, query?: Record<string, string | number | null | undefined>) =>
    t.call<T>(method, `/v3${path}`, body, query)

  async function pages<T>(path: string, query: Record<string, string | number | null | undefined>): Promise<T[]> {
    const out: T[] = []
    let cursor: string | null = null
    for (let i = 0; i < MAX_PAGES; i++) {
      const page: Page<T> | T[] = await v3('GET', path, undefined, { ...query, limit: 100, cursor })
      if (Array.isArray(page)) return page
      out.push(...page.items)
      cursor = page.next_cursor
      if (!cursor) break
    }
    return out
  }

  return {
    list: (parentId, opts) => pages<DocMeta>('/documents', { parent_id: parentId, tag: opts?.tag }),
    get: (id) => v3('GET', `/documents/${enc(id)}`),
    create: (body) => v3('POST', '/documents', body),
    patch: (id, body) => v3('PATCH', `/documents/${enc(id)}`, body),
    remove: (id, baseRev) => v3('DELETE', `/documents/${enc(id)}`, undefined, { base_rev: baseRev }),
    links: (id) => pages<OutLink>(`/documents/${enc(id)}/links`, {}),
    backlinks: (id) => pages<BackLink>(`/documents/${enc(id)}/backlinks`, {}),
    suggest: async (q) => listOf(await v3<Listed<Suggestion>>('GET', '/documents/suggest', undefined, { q, limit: 20 })),
    paths: () => pages<Suggestion>('/documents/suggest', { q: '' }),
    importMarkdown: (body) => v3('POST', '/documents/import', body),
    exportMarkdown: async (id) => {
      const res = await t.request('GET', `/v3/documents/${enc(id)}/markdown`)
      const disposition = res.headers.get('Content-Disposition') ?? ''
      const star = disposition.match(/filename\*=UTF-8''([^;]+)/i)
      const plain = disposition.match(/filename="?([^";]+)"?/i)
      const filename = star ? decodeURIComponent(star[1]) : plain ? plain[1] : 'note.md'
      return { filename, text: await res.text() }
    },
    tags: () => pages<TagCount>('/tags', {}),
    search: async (q, scope = 'all', limit = 30) => listOf(await v3<Listed<SearchHitV3>>('GET', '/search', undefined, { q, scope, limit })),
    sources: () => pages<SourceItem>('/sources', {}),
  }
}
