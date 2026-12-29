import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { StateEffect, StateField } from '@codemirror/state'
import type { OutLink, Suggestion } from '../api/v3types'
import { linkKey, type LinkInfo } from './keys'

export { WIKI_RE, linkKey, type LinkInfo } from './keys'

/** Server-resolved state of each `[[token]]` in the open note (`GET /v3/documents/{id}/links`). */
export const setLinkStatus = StateEffect.define<OutLink[]>()

export const linkStatusField = StateField.define<Map<string, LinkInfo>>({
  create: () => new Map(),
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setLinkStatus)) {
        value = new Map(e.value.map((l) => [linkKey(l.token), { status: l.status, target_id: l.target_id, path: l.path }]))
      }
    }
    return value
  },
})

export interface WikiTarget {
  token: string
  info: LinkInfo | undefined
}

/** Autocompletes after `[[`, against `GET /v3/documents/suggest`. */
export function wikiCompletion(suggest: (q: string) => Promise<Suggestion[]>) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const before = ctx.matchBefore(/\[\[[^[\]|\n]*$/)
    if (!before) return null
    const query = before.text.slice(2)
    let items: Suggestion[]
    try {
      items = await suggest(query)
    } catch {
      return null
    }
    if (ctx.aborted) return null
    const after = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2)
    const close = after === ']]' ? '' : ']]'
    // Root notes insert their bare title; nested ones keep the path so later duplicates stay unambiguous.
    const options: Completion[] = items.map((s) => ({
      label: s.title,
      detail: s.path !== s.title ? s.path : undefined,
      apply: `${s.path || s.title}${close}`,
      type: 'text',
    }))
    if (query.trim() && !items.some((s) => linkKey(s.title) === linkKey(query))) {
      options.push({ label: query.trim(), detail: '尚未创建 · 先建链接', apply: `${query.trim()}${close}`, type: 'text', boost: -50 })
    }
    return { from: before.from + 2, options, filter: false }
  }
}
