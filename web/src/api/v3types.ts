// Mirrors docs/V3_BLUEPRINT_CONTRACT.md §3.1 and §3.3. Field names match the wire format.

export type DocKind = 'folder' | 'note'

export interface Page<T> {
  items: T[]
  next_cursor: string | null
}

/** `GET /v3/documents` list item. */
export interface DocMeta {
  id: string
  parent_id: string | null
  kind: DocKind
  title: string
  tags: string[]
  rev: number
  updated_at: string
  /** V14-22 additive: own AI-invisibility lock (0/1); old rows default to 0. */
  ai_excluded?: 0 | 1
  /** V14-22 additive: max(self, ancestors) inheritance projection. */
  effective_ai_excluded?: 0 | 1
}

export interface Crumb {
  id: string
  title: string
}

/** `GET/PATCH/POST /v3/documents/{id}` full record. */
export interface Doc extends DocMeta {
  markdown: string
  breadcrumbs?: Crumb[]
}

export interface DocCreate {
  kind: DocKind
  title: string
  parent_id?: string | null
  markdown?: string
  tags?: string[]
  ai_excluded?: 0 | 1
}

export interface DocPatch {
  base_rev: number
  title?: string
  parent_id?: string | null
  markdown?: string
  tags?: string[]
  ai_excluded?: 0 | 1
}

export type LinkStatus = 'resolved' | 'ambiguous' | 'unresolved'

/** Outgoing `[[…]]` link as resolved by the server. */
export interface OutLink {
  token: string
  target_id: string | null
  status: LinkStatus
  /** Library path of the resolved target; a leading `/` disambiguates same-named root notes. */
  path: string | null
  alias: string | null
  /** UTF-16 offset of the token inside this document. */
  offset: number
}

export interface BackLink {
  doc_id: string
  title: string
  /** UTF-16 offset of the link inside the referring document. */
  offset: number
  snippet: string
}

export interface Suggestion {
  id: string
  title: string
  /** Library-root path, e.g. `课程/线性代数/特征值`. */
  path: string
}

export interface TagCount {
  tag: string
  count: number
}

export interface DocImport {
  parent_id?: string | null
  filename: string
  text: string
}

export type SearchScope = 'all' | 'source' | 'node' | 'document' | 'annotation'
export type SearchChannel = Exclude<SearchScope, 'all'>

export type SearchTarget =
  | { doc_id: string; offset: number }
  | { annotation_id: string; source_id: string; node_id: string; locator?: unknown }
  | { source_id: string; node_id: string; start_sec: number | null; locator?: unknown }

export interface SearchHitV3 {
  channel: SearchChannel
  score: number
  snippet: string
  target: SearchTarget
  /** Display label when the server provides one (document title, concept key). */
  title?: string
}

export type SourceKindV3 = 'course' | 'markdown' | 'text' | 'pdf' | 'article' | 'video'

/** `GET /v3/sources` item, deduplicated by this user's nodes. */
export type SourceOwnership = 'private' | 'shared'

export interface SourceItem {
  source_id: string
  kind: SourceKindV3
  title: string
  url: string | null
  origin?: string
  compiled?: boolean
  unit_count?: number
  resume?: unknown
  reader_rev?: number
  ownership?: SourceOwnership
}
