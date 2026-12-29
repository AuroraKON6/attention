import { ApiError, createTransport, type Query } from './http'
import type { Page, SourceItem } from './v3types'

export type Rect = [number, number, number, number]
export type PdfLocator = { type: 'pdf'; page: number; rects?: Rect[]; from?: number; to?: number }
export type ArticleLocator = { type: 'article'; block_id: string; page?: number; from?: number; to?: number }
export type VideoLocator = { type: 'video'; start_ms: number; end_ms?: number; cue_index?: number; clock?: 'manual' | 'player' | 'cue' }
export type Locator = PdfLocator | ArticleLocator | VideoLocator
export type Place = { node_id: string; locator: Locator }
export type Source = SourceItem & {
  snapshot_hash: string
  video_hash?: string
  reader_rev: number
  resume: Place | null
  part?: number | null
  provider?: string | null
  has_timeline?: boolean
  capabilities: {
    text_layer: boolean; timeline: boolean; seek: boolean; attach_image: boolean
    /** V14-24 additive: scanned PDF imported as image pages (text_layer=false). */
    image_mode?: boolean
  }
}
export type Unit = Place & { ordinal: number; body: string; kind?: string; level?: number; number?: number; language?: string; cues?: Cue[]; page?: number; image_id?: string; alt?: string }
/** Paged unit collection: explicit cursor/around fetches plus ordinal -> unit lookup. */
export interface UnitFeed extends Array<Unit> {
  nextCursor: string | null
  readonly complete: boolean
  readonly byNode: Map<string, Unit>
  readonly byOrdinal: Map<number, Unit>
  loadNext(): Promise<Unit[]>
  loadAround(nodeId: string): Promise<Unit[]>
}
export type InkTool = 'pen' | 'highlighter'
export type InkStroke = { id: string; tool: InkTool; color: string; width: number; points: number[] }
export type InkPage = { reader_rev: number; page: number; client_id: string | null; strokes: InkStroke[] }
export type Cue = { node_id: string; cue_index: number; start_ms: number; end_ms: number | null; text: string; precision: string }
/** V14-19 selection intent; old plain-text annotations default to highlight server-side. */
export type SelectionIntent = 'highlight' | 'card' | 'ask' | 'insert'
export type Selection = {
  source_id: string
  node_id: string
  anchor: Locator & { v: 1; snapshot_hash: string }
  quote: string
  comment?: string
  intent?: SelectionIntent
}
export type Annotation = Selection & { id: string; image_url?: string; markdown: string }
export type Excerpt = Selection & { client_id: string; image?: Blob }
export type Input = { input: 'text' } | { input: 'voice'; seconds: number }
export type Section = { source_id: string; node_id: string }
export type NoteContext = {
  doc_id: string
  selection?: string
  history?: { role: 'user' | 'assistant'; content: string }[]
  /** V14-25: user's own exactly-3-sentence understanding, sent as a separate message segment. */
  attempt?: string
  /** V14-25: explicit consecutive follow-up count on the same topic; never inferred from mood. */
  follow_ups?: number
  /** V14-25: user asked for only the current minimal next step. */
  next_step_only?: boolean
}
export type StudyAsk = Input & { text: string; model?: string } & (Selection | { annotation_id: string } | NoteContext)
export type Recall = { rating: number; feedback: string; grader: string; next_review_at: string }

const env = import.meta.env
const base = env.PROD ? '' : '/api'
const user = new URLSearchParams(location.search).get('user') ?? env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)
const enc = encodeURIComponent
const sourcePath = (id: string) => '/v3/sources/' + enc(id)
const annotationPath = (id: string) => '/v3/annotations/' + enc(id)

function headers(): Record<string, string> {
  return transport.token ? { Authorization: 'Bearer ' + transport.token } : { 'X-User-Id': user }
}

async function multipart<T>(path: string, body: FormData): Promise<T> {
  const res = await fetch(base + path, { method: 'POST', body, headers: headers() })
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    throw new ApiError(res.status, data?.detail ?? res.statusText, data)
  }
  return res.json()
}

async function collect<T>(path: string, query?: Query) {
  const items: T[] = []
  let page: Page<T> = await transport.call('GET', path, undefined, { ...query, limit: 100 })
  while (true) {
    items.push(...page.items)
    if (!page.next_cursor) break
    page = await transport.call('GET', path, undefined, { ...query, limit: 100, cursor: page.next_cursor })
  }
  return items
}

class PagedUnits extends Array<Unit> implements UnitFeed {
  nextCursor: string | null
  readonly byNode = new Map<string, Unit>()
  readonly byOrdinal = new Map<number, Unit>()
  private readonly sourceId: string

  constructor(sourceId: string, first: Page<Unit>) {
    super()
    this.sourceId = sourceId
    this.nextCursor = first.next_cursor
    this.add(first.items)
  }

  get complete() {
    return this.nextCursor === null
  }

  private add(items: Unit[]): Unit[] {
    const added: Unit[] = []
    for (const unit of items) {
      if (this.byNode.has(unit.node_id)) continue
      this.byNode.set(unit.node_id, unit)
      this.byOrdinal.set(unit.ordinal, unit)
      this.push(unit)
      added.push(unit)
    }
    return added
  }

  async loadNext(): Promise<Unit[]> {
    if (!this.nextCursor) return []
    const cursor = this.nextCursor
    const page = await transport.call<Page<Unit>>('GET', sourcePath(this.sourceId) + '/units', undefined, { limit: 100, cursor })
    this.nextCursor = page.next_cursor
    return this.add(page.items)
  }

  async loadAround(nodeId: string): Promise<Unit[]> {
    const page = await transport.call<Page<Unit>>('GET', sourcePath(this.sourceId) + '/units', undefined, { around: nodeId, limit: 100 })
    return this.add(page.items)
  }
}

const INITIAL_UNITS = 200

export type ArticlePageRow = { page: number; top: number; height: number }

export type ArticlePageSpec = {
  page: number
  top: number
  height: number
  units: Unit[]
  loaded: boolean
  expected: number
}

export function articlePageOf(unit: Unit, physical: boolean, chunk: number): number {
  return physical ? (unit.page ?? 1) : Math.floor(unit.ordinal / chunk) + 1
}

export function layoutArticlePages(pageMap: Map<number, Unit[]>, totalUnits: number, physical: boolean,
  chunk: number, measured: Map<number, number>): ArticlePageSpec[] {
  let maxPage = 1
  for (const page of pageMap.keys()) maxPage = Math.max(maxPage, page)
  const totalPages = physical ? maxPage : Math.max(1, Math.ceil(totalUnits / chunk))
  const values = [...measured.values()]
  const avg = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0
  const rows: ArticlePageSpec[] = []
  let top = 0
  for (let page = 1; page <= totalPages; page++) {
    const pageUnits = pageMap.get(page) ?? []
    const expected = physical ? 0 : Math.min(chunk, Math.max(0, totalUnits - (page - 1) * chunk))
    const loaded = physical ? pageUnits.length > 0 : pageUnits.length >= expected
    const count = physical ? (pageUnits.length || Math.max(1, Math.round(avg / 100))) : Math.max(1, expected)
    const height = measured.get(page) ?? (avg && physical && !pageUnits.length ? avg : count * 96 + 48 + (physical ? 36 : 0))
    rows.push({ page, top, height, units: pageUnits, loaded, expected })
    top += height + 16
  }
  return rows
}

export function anchorArticleScroll(prev: ArticlePageSpec[], next: ArticlePageSpec[], scrollTop: number): number | null {
  if (!prev.length || prev === next) return null
  const anchor = prev.find((row) => row.top + row.height > scrollTop) ?? prev[prev.length - 1]
  const row = next.find((item) => item.page === anchor.page)
  if (!row || row.top === anchor.top) return null
  return row.top + Math.max(0, Math.min(scrollTop - anchor.top, row.height - 1))
}

export function articleHashNode(): string | null {
  try {
    const query = (window.location.hash.split('?')[1] ?? '').split('#')[0]
    return new URLSearchParams(query).get('node')
  } catch { return null }
}

/** Viewport page window with one (or transiently two) overscan pages and a hard mount cap. */
export function visibleArticlePages(rows: ArticlePageRow[], scrollTop: number, height: number, over: number, forced: number[]) {
  if (!rows.length) return { pages: [] as number[], active: 1 }
  let first = rows.findIndex((row) => row.top + row.height > scrollTop)
  if (first < 0) first = rows.length - 1
  let last = first
  for (let i = first; i < rows.length; i++) {
    if (rows[i].top >= scrollTop + height) break
    last = i
  }
  let start = Math.max(0, first - over)
  let end = Math.min(rows.length - 1, last + over)
  const include = (index: number) => {
    if (index < 0) return
    start = Math.min(start, Math.max(0, index - 1))
    end = Math.max(end, Math.min(rows.length - 1, index + 1))
  }
  for (const page of forced) include(rows.findIndex((row) => row.page === page))
  const cap = over > 1 ? 7 : 5
  if (end - start + 1 > cap) {
    const center = Math.round((first + last) / 2)
    start = Math.max(0, Math.min(start, center - Math.floor(cap / 2)))
    end = Math.min(rows.length - 1, start + cap - 1)
    start = Math.max(0, end - cap + 1)
    for (const page of forced) {
      const index = rows.findIndex((row) => row.page === page)
      if (index < 0) continue
      if (index < start) { start = index; end = Math.min(rows.length - 1, start + cap - 1) }
      if (index > end) { end = index; start = Math.max(0, end - cap + 1) }
    }
  }
  return { pages: rows.slice(start, end + 1).map((row) => row.page), active: rows[first].page }
}

/** Normalize a plain unit list into a loaded feed (used when a caller already holds every unit). */
export function articleFeed(units: Unit[]): UnitFeed {
  if (Array.isArray(units) && typeof (units as UnitFeed).loadAround === 'function') return units as UnitFeed
  const byNode = new Map<string, Unit>()
  const byOrdinal = new Map<number, Unit>()
  for (const unit of units) { byNode.set(unit.node_id, unit); byOrdinal.set(unit.ordinal, unit) }
  const feed = [...units] as unknown as UnitFeed
  Object.assign(feed, { byNode, byOrdinal, nextCursor: null, loadNext: async () => [], loadAround: async () => [] })
  Object.defineProperty(feed, 'complete', { value: true })
  return feed
}

/** Fetch around or forward until one article page's units are available. */
export async function loadArticlePage(feed: UnitFeed, page: number, physical: boolean, chunk: number, totalUnits: number): Promise<boolean> {
  const before = feed.length
  const start = (page - 1) * chunk
  const expected = Math.min(chunk, Math.max(0, totalUnits - start))
  for (let attempt = 0; attempt < 6; attempt++) {
    const units = [...feed.byOrdinal.values()]
    if (physical) {
      const hits = units.filter((unit) => (unit.page ?? 1) === page)
      if (hits.length) {
        const maxPage = units.reduce((max, unit) => Math.max(max, unit.page ?? 1), 1)
        if (page === maxPage && !feed.complete) { await feed.loadNext().catch(() => []); continue }
        break
      }
    } else {
      let have = 0
      for (let i = start; i < start + expected; i++) if (feed.byOrdinal.has(i)) have++
      if (have >= expected) break
    }
    if (!units.length) { await feed.loadNext().catch(() => []); continue }
    const center = physical
      ? units.reduce((best, unit) => Math.abs((unit.page ?? 1) - page) < Math.abs((best.page ?? 1) - page) ? unit : best, units[0])
      : units.reduce((best, unit) => Math.abs(unit.ordinal - (start + chunk / 2)) < Math.abs(best.ordinal - (start + chunk / 2)) ? unit : best, units[0])
    let anchor = center
    if (physical) {
      const lower = units.filter((unit) => (unit.page ?? 1) < page).sort((a, b) => a.ordinal - b.ordinal).at(-1)
      const upper = units.filter((unit) => (unit.page ?? 1) > page).sort((a, b) => a.ordinal - b.ordinal)[0]
      anchor = lower ?? upper ?? center
    }
    const added = await feed.loadAround(anchor.node_id).catch(() => [])
    if (!added.length) {
      if (feed.complete) break
      await feed.loadNext().catch(() => [])
    }
  }
  return feed.length > before
}

/** Article sources resolve after a bounded first window; PDF/video keep their full ordered list. */
async function unitPage(id: string, around?: string): Promise<Unit[]> {
  const path = sourcePath(id) + '/units'
  if (around) return collect<Unit>(path, { around })
  const first = await transport.call<Page<Unit>>('GET', path, undefined, { limit: 100 })
  if (!first.items.length || first.items[0].locator?.type !== 'article') {
    const items = [...first.items]
    let cursor = first.next_cursor
    while (cursor) {
      const page = await transport.call<Page<Unit>>('GET', path, undefined, { limit: 100, cursor })
      items.push(...page.items)
      cursor = page.next_cursor
    }
    return items
  }
  const feed = new PagedUnits(id, first)
  while (feed.nextCursor && feed.length < INITIAL_UNITS) await feed.loadNext()
  return feed
}

export const reader = {
  sources: () => collect<Source>('/v3/sources'),
  create: (data: { title?: string } & ({ kind: 'article'; url: string } | { kind: 'article'; text: string }
    | { kind: 'video'; url: string; text?: string })) =>
    transport.call<Source>('POST', '/v3/sources', data),
  pdf(file: File, pages: { page: number; text: string }[], title?: string) {
    const body = new FormData()
    body.append('kind', 'pdf')
    body.append('file', file)
    if (title) body.append('title', title)
    body.append('pages', JSON.stringify(pages))
    return multipart<Source>('/v3/sources', body)
  },
  office(file: File, kind: 'docx' | 'pptx' | 'image', title?: string) {
    const body = new FormData()
    body.append('kind', kind)
    body.append('file', file)
    if (title) body.append('title', title)
    return multipart<Source>('/v3/sources', body)
  },
  ink: (id: string, page: number, signal?: AbortSignal) => transport.call<InkPage>('GET', sourcePath(id) + '/ink/' + page, undefined, undefined, signal),
  saveInk: (id: string, page: number, base_rev: number, client_id: string, strokes: InkStroke[], signal?: AbortSignal) =>
    transport.call<InkPage>('PUT', sourcePath(id) + '/ink/' + page, { base_rev, client_id, strokes }, undefined, signal),
  sourceImage: async (id: string, imageId: string) =>
    (await transport.request('GET', sourcePath(id) + '/images/' + enc(imageId))).blob(),
  detail: (id: string) => transport.call<Source>('GET', sourcePath(id)),
  units: (id: string, around?: string) => unitPage(id, around),
  allUnits: async (units: Unit[]) => {
    const feed = articleFeed(units)
    if (Array.isArray(units) && typeof (units as UnitFeed).loadNext === 'function') {
      while (feed.nextCursor) await feed.loadNext()
    }
    const byOrdinal = new Map<number, Unit>()
    for (const unit of feed) byOrdinal.set(unit.ordinal, unit)
    return [...byOrdinal.values()].sort((a, b) => a.ordinal - b.ordinal)
  },
  timeline: (id: string, q?: string) => collect<Cue>(sourcePath(id) + '/timeline', { q }),
  file: (id: string) => ({
    url: new URL(base + sourcePath(id) + '/file', location.origin).href,
    httpHeaders: headers(), disableRange: false, disableStream: true, disableAutoFetch: true, rangeChunkSize: 65536,
  }),
  resume: (id: string, base_rev: number, place: Place) =>
    transport.call<{ reader_rev: number; resume: Place }>('PATCH', sourcePath(id) + '/resume', { base_rev, ...place }),
  annotations: (source_id: string, node_id?: string) => collect<Annotation>('/v3/annotations', { source_id, node_id }),
  annotation: (id: string) => transport.call<Annotation>('GET', annotationPath(id)),
  image: async (id: string) => (await transport.request('GET', annotationPath(id) + '/image')).blob(),
  annotate({ image, ...meta }: Excerpt) {
    if (!image) return transport.call<Annotation>('POST', '/v3/annotations', meta)
    const body = new FormData()
    body.append('meta', JSON.stringify(meta))
    body.append('image', image, 'clip.' + image.type.split('/')[1])
    return multipart<Annotation>('/v3/annotations', body)
  },
  recall: (node_id: string, answer: string, input: Input) =>
    transport.call<Recall>('POST', '/v3/recalls', { node_id, answer, ...input }),
  enroll: (node_id: string) => transport.call('POST', '/v3/reviews/enroll', { node_id }),
}

export { readerError } from '../views/learn/readerErrors'
