import type { Text } from '@codemirror/state'
import { EditorSelection } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

export interface Heading {
  level: number
  text: string
  /** Document offset of the heading line. */
  from: number
}

/** ATX headings outside fenced code, in document order. A plain scan stays complete for long notes. */
export function extractOutline(doc: Text): Heading[] {
  const out: Heading[] = []
  let fence: string | null = null
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    const f = line.text.match(/^\s{0,3}(`{3,}|~{3,})/)
    if (f) {
      if (!fence) fence = f[1][0]
      else if (f[1][0] === fence) fence = null
      continue
    }
    if (fence) continue
    const m = line.text.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (m) out.push({ level: m[1].length, text: m[2].replace(/[*_`~]|\[\[|\]\]/g, ''), from: line.from })
  }
  return out
}

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p)
    if ((overflowY === 'auto' || overflowY === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return null
}

/** Places the caret on a heading (or any offset) and smoothly scrolls it near the top. */
export function revealOffset(view: EditorView, offset: number, focus = true) {
  const pos = Math.max(0, Math.min(offset, view.state.doc.length))
  const scroller = scrollParent(view.dom)
  if (scroller) {
    const top = view.documentTop + view.lineBlockAt(pos).top
    scroller.scrollBy({ top: top - scroller.getBoundingClientRect().top - 56, behavior: 'smooth' })
    view.dispatch({ selection: EditorSelection.cursor(pos) })
  } else {
    view.dispatch({ selection: EditorSelection.cursor(pos), effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: 56 }) })
  }
  if (focus) view.focus()
}
