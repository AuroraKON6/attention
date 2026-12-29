import { useEffect, useRef, type RefObject } from 'react'
import { reader, type Annotation, type Excerpt, type Locator, type Place, type Source, type Unit } from '../api/v3_reader'
import { navigate } from '../lib/hooks'
import { escapeMarkdown } from '../views/learn/textUtils'

export type ReaderProps = {
  source: Source
  units: Unit[]
  annotations: Annotation[]
  target?: Place
  select: (parts: Excerpt[], hint?: string) => void
  progress: (place: Place) => void
  insert: (parts: Excerpt[]) => void
  onBlank?: () => void
}

export function selection(source: Source, node_id: string, locator: Locator, quote = '', image?: Blob): Excerpt {
  const point = locator.type === 'video' && locator.cue_index == null
  const snapshot_hash = point ? source.video_hash ?? source.snapshot_hash : source.snapshot_hash
  const client_id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
  return { source_id: source.source_id, client_id, node_id, quote, anchor: { ...locator, v: 1, snapshot_hash }, image }
}

export const annotate = (parts: Excerpt[]) => Promise.all(parts.map(part => reader.annotate(part)))

export { escapeMarkdown }

export function insert(items: Annotation[], explanation?: string) {
  const markdown = items.map(item => item.markdown).join('\n\n')
  // Keep model text readable without turning generated URLs into editor actions.
  return explanation ? markdown + '\n\n**AI 讲解**\n' + escapeMarkdown(explanation).replace(/^/gm, '> ') : markdown
}

export async function openLocator(id: string, doc?: string | null, active = () => true) {
  const a = await reader.annotation(id)
  if (!active()) return
  const before = location.hash
  navigate('learn', { source: a.source_id, node: a.node_id, annotation: a.id, doc })
  if (location.hash === before) window.dispatchEvent(new HashChangeEvent('hashchange'))
}

/** Native selection handles keep working while the action bar is open. */
export function useSelection(root: RefObject<HTMLElement | null>, read: (range: Range) => void) {
  const latest = useRef(read)
  latest.current = read
  useEffect(() => {
    const changed = () => {
      const sel = window.getSelection()
      if (!sel?.rangeCount || sel.isCollapsed || !root.current) return
      const range = sel.getRangeAt(0)
      if (root.current.contains(range.startContainer) && root.current.contains(range.endContainer)) latest.current(range)
    }
    document.addEventListener('selectionchange', changed)
    return () => document.removeEventListener('selectionchange', changed)
  }, [root])
}
