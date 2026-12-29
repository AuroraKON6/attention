/** UTF-16 offsets are native to both DOM Range and JS strings. Expand split surrogate boundaries. */
export function utf16Span(text: string, start: number, end: number) {
  const between = (pos: number) => /[\uD800-\uDBFF]/.test(text.charAt(pos - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(pos))
  const from = between(start) ? start - 1 : start
  const to = between(end) ? end + 1 : end
  return { from, to, quote: text.slice(from, to) }
}

/** Clip a cross-block selection to the text in one block, including previously marked runs. */
export function blockSpan(range: Range, block: HTMLElement, text: string) {
  if (!range.intersectsNode(block)) return
  const offset = (node: Node, at: number, fallback: number) => {
    if (!block.contains(node)) return fallback
    const prefix = document.createRange()
    prefix.selectNodeContents(block)
    prefix.setEnd(node, at)
    return prefix.toString().length
  }
  const from = offset(range.startContainer, range.startOffset, 0)
  const to = offset(range.endContainer, range.endOffset, text.length)
  if (to > from) return utf16Span(text, from, to)
}

export type Span = { from: number; to: number; active?: boolean }

export function runs(text: string, marks: Span[]) {
  const stops = [...new Set([0, ...marks.flatMap(m => [m.from, m.to]), text.length])].sort((a, b) => a - b)
  return stops.slice(1).map((to, index) => {
    const from = stops[index]
    const hits = marks.filter(m => m.from <= from && m.to >= to)
    return { from, text: text.slice(from, to), marked: hits.length > 0, active: hits.some(m => m.active) }
  })
}
