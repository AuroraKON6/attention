import { ApiError, docs } from '../api'
import type { Doc, DocPatch } from '../api/v3types'

export type SaveStatus = 'saved' | 'dirty' | 'saving' | 'offline' | 'conflict' | 'busy' | 'error'

export interface Draft {
  base_rev: number
  markdown: string
  title: string
  tags?: string[]
  at: string
  rejection?: number
}

export interface SaverEvents {
  status: (s: SaveStatus) => void
  saved: (doc: Doc) => void
  /** The server moved past our base revision; the local text is kept as a draft. */
  conflict: (serverRev: number | null) => void
  /** A sibling already uses the new title; the title was reverted, the body keeps saving. */
  nameTaken: () => void
}

const DEBOUNCE_MS = 600
const RETRY_MS = 15_000
const draftKey = (scope: string, id: string) => `lumina.draft.${scope}.${id}`

/** Drafts are keyed by the verified identity and document id; another account never sees them. */
export function readDraft(scope: string, id: string): Draft | null {
  if (!scope) return null
  try {
    const raw = localStorage.getItem(draftKey(scope, id))
    return raw ? (JSON.parse(raw) as Draft) : null
  } catch {
    return null
  }
}

export function clearDraft(scope: string, id: string) {
  if (scope) localStorage.removeItem(draftKey(scope, id))
}

/**
 * One saver per open note. Edits coalesce for 600 ms, at most one PATCH is in flight,
 * each response only advances `base_rev`, and a 409 never retries over the server copy.
 */
export class DocSaver {
  status: SaveStatus = 'saved'
  rejection?: number
  private base: Doc
  private title: string
  private tags: string[]
  private parent: string | null
  private dirty = false
  private timer = 0
  private inFlight: Promise<void> | null = null
  private closed = false
  private readText: () => string
  private readonly scope: string
  private readonly ev: SaverEvents

  constructor(doc: Doc, readText: () => string, scope: string, ev: SaverEvents) {
    this.base = doc
    this.title = doc.title
    this.tags = doc.tags
    this.parent = doc.parent_id
    this.readText = readText
    this.scope = scope
    this.ev = ev
    window.addEventListener('online', this.onOnline)
  }

  get server(): Doc {
    return this.base
  }

  get currentTitle(): string {
    return this.title
  }

  get currentTags(): string[] {
    return this.tags
  }

  /** Marks the note changed. Call after every editor change, title or tag edit. */
  edit(meta: { title?: string; tags?: string[]; parent?: string | null; readText?: () => string } = {}) {
    if (meta.readText) this.readText = meta.readText
    if (meta.title !== undefined) this.title = meta.title
    if (meta.tags !== undefined) this.tags = meta.tags
    if (meta.parent !== undefined) this.parent = meta.parent
    this.dirty = true
    if (this.status === 'saved' || this.status === 'error') {
      this.rejection = undefined
      this.set('dirty')
    }
    this.schedule(DEBOUNCE_MS)
  }

  /** Sends now (Mod+S, switching notes, leaving the page). Resolves when nothing is pending. */
  async flush(manual = false): Promise<void> {
    window.clearTimeout(this.timer)
    while (this.inFlight) await this.inFlight
    if (!this.dirty) return
    if (this.status === 'conflict' || (this.status === 'error' && !manual)) {
      this.persist()
      return
    }
    this.rejection = undefined
    this.inFlight = this.send().finally(() => {
      this.inFlight = null
    })
    await this.inFlight
  }

  /** Writes the unsent text locally right away (page hide, tab switch). */
  persistIfDirty() {
    if (this.dirty || this.inFlight) this.persist()
  }

  /** A client rejection needs a change or an explicit retry, including after a reload. */
  reject(code: number) {
    window.clearTimeout(this.timer)
    this.rejection = code
    this.set('error')
    this.persist()
  }

  /** A restored draft was written against an older revision: hold it, never auto-send. */
  markConflict() {
    this.dirty = true
    this.set('conflict')
    this.persist()
  }

  /** Adopts the server copy, dropping local edits. Caller replaces the editor text. */
  adopt(doc: Doc) {
    window.clearTimeout(this.timer)
    this.base = doc
    this.readText = () => doc.markdown
    this.title = doc.title
    this.tags = doc.tags
    this.parent = doc.parent_id
    this.dirty = false
    clearDraft(this.scope, doc.id)
    this.set('saved')
  }

  async close(): Promise<void> {
    this.persistIfDirty()
    await this.flush().catch(() => {})
    this.closed = true
    window.clearTimeout(this.timer)
    window.removeEventListener('online', this.onOnline)
  }

  private onOnline = () => {
    if (this.status === 'offline') void this.flush()
  }

  private set(s: SaveStatus) {
    if (this.status === s) return
    this.status = s
    this.ev.status(s)
  }

  private schedule(ms: number) {
    if (this.closed) return
    window.clearTimeout(this.timer)
    this.timer = window.setTimeout(() => void this.flush(), ms)
  }

  private persist() {
    if (!this.scope) return
    const markdown = this.readText()
    const draft: Draft = { rejection: this.rejection, base_rev: this.base.rev, markdown, title: this.title, tags: this.tags, at: new Date().toISOString() }
    try {
      localStorage.setItem(draftKey(this.scope, this.base.id), JSON.stringify(draft))
    } catch {
      /* storage full: the editor still holds the text */
    }
  }

  private async send() {
    const markdown = this.readText()
    const body: DocPatch = { base_rev: this.base.rev }
    if (markdown !== this.base.markdown) body.markdown = markdown
    const title = this.title.trim()
    if (title && title !== this.base.title) body.title = title
    if (this.tags.join('\u0000') !== this.base.tags.join('\u0000')) body.tags = this.tags
    if (this.parent !== this.base.parent_id) body.parent_id = this.parent
    this.dirty = false
    if (body.markdown === undefined && body.title === undefined && body.tags === undefined && body.parent_id === undefined) {
      clearDraft(this.scope, this.base.id)
      this.set('saved')
      return
    }
    this.set('saving')
    try {
      const doc = await docs.patch(this.base.id, body)
      this.base = doc
      this.ev.saved(doc)
      if (this.dirty) {
        this.persist()
        this.set('dirty')
        this.schedule(DEBOUNCE_MS)
      } else {
        clearDraft(this.scope, doc.id)
        this.set('saved')
      }
    } catch (e) {
      this.dirty = true
      if (e instanceof ApiError && (e.isNetwork || (e.status >= 500 && e.status < 600))) {
        this.persist()
        this.set(e.isNetwork ? 'offline' : 'busy')
        this.schedule(RETRY_MS)
      } else if (e instanceof ApiError && e.isConflict) {
        this.persist()
        // duplicate_name also carries a rev, but it belongs to the sibling that owns the name.
        const stale = e.code !== 'duplicate_name' && e.code !== 'folder_cycle'
        if (stale || (body.title === undefined && body.parent_id === undefined)) {
          this.set('conflict')
          this.ev.conflict(e.currentRev)
        } else {
          this.title = this.base.title
          this.parent = this.base.parent_id
          this.ev.nameTaken()
          this.set('dirty')
          this.schedule(0)
        }
      } else {
        this.reject(e instanceof ApiError ? e.status : -1)
      }
    }
  }
}
