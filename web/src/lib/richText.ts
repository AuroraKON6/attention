import { katexReady, loadKatex, renderMath } from '../editor/math.ts'

// Inline AI text only. Nodes are created with textContent; KaTeX loads after a real delimiter is found.
export type Segment =
  | { type: 'text'; text: string; start: number; end: number }
  | { type: 'code'; text: string; start: number; end: number }
  | { type: 'math'; src: string; display: boolean; kind: 'dollar' | 'dollars' | 'paren' | 'bracket'; start: number; end: number }
  | { type: 'bold' | 'italic'; children: Segment[]; start: number; end: number }

const isSpace = (ch: string | undefined) => ch != null && /\s/.test(ch)

function findCloser(source: string, from: number, to: number, closer: string) {
  for (let j = from; j + closer.length <= to; j++) {
    if (source.startsWith(closer, j)) return j
    if (source[j] === '\\' && j + 1 < to) j++
  }
  return -1
}

/** Same boundaries as the editor preview: no currency, no empty pair, no trailing digit. */
function closeDollar(source: string, i: number, to: number) {
  if (i > 0 && (source[i - 1] === '\\' || source[i - 1] === '$')) return -1
  if (i + 1 >= to || isSpace(source[i + 1])) return -1
  for (let j = i + 1; j < to; j++) {
    if (source[j] === '\\') {
      if (j + 1 >= to) return -1
      j++
      continue
    }
    if (source[j] === '\n') return -1
    if (source[j] !== '$') continue
    if (j === i + 1 || isSpace(source[j - 1])) return -1
    const next = source[j + 1]
    if (next === '$' || (next != null && next >= '0' && next <= '9')) return -1
    return j
  }
  return -1
}

function closeWrap(source: string, from: number, to: number, mark: string) {
  const end = source.indexOf(mark, from)
  if (end < 0 || end === from || end + mark.length > to || source.slice(from, end).includes('\n')) return -1
  return end
}

function closeItalic(source: string, i: number, to: number) {
  for (let j = i + 1; j < to; j++) {
    if (source[j] === '\n') return -1
    if (source[j] === '\\' && j + 1 < to) { j++; continue }
    if (source[j] !== '*') continue
    if (j === i + 1 || isSpace(source[j - 1]) || source[j + 1] === '*') return -1
    return j
  }
  return -1
}

function matchAt(source: string, i: number, to: number): { seg: Segment; next: number } | null {
  if (source[i] === '`') {
    const end = source.indexOf('`', i + 1)
    if (end >= 0 && end < to && !source.slice(i + 1, end).includes('\n')) {
      return { next: end + 1, seg: { type: 'code', text: source.slice(i + 1, end), start: i, end: end + 1 } }
    }
  }
  if (source[i] === '\\' && (source[i + 1] === '(' || source[i + 1] === '[')) {
    const display = source[i + 1] === '['
    const closer = display ? '\\]' : '\\)'
    const end = findCloser(source, i + 2, to, closer)
    const src = end < 0 ? '' : source.slice(i + 2, end).trim()
    if (end >= 0 && src) {
      const kind = display ? 'bracket' : 'paren'
      return { next: end + 2, seg: { type: 'math', src, display, kind, start: i, end: end + 2 } }
    }
  }
  if (source.startsWith('$$', i)) {
    const end = source.indexOf('$$', i + 2)
    if (end >= 0 && end + 2 <= to) {
      const src = source.slice(i + 2, end).trim()
      if (src) return { next: end + 2, seg: { type: 'math', src, display: true, kind: 'dollars', start: i, end: end + 2 } }
    }
  }
  if (source[i] === '$') {
    const end = closeDollar(source, i, to)
    if (end >= 0) {
      return { next: end + 1, seg: { type: 'math', src: source.slice(i + 1, end), display: false, kind: 'dollar', start: i, end: end + 1 } }
    }
  }
  if (source.startsWith('**', i)) {
    const end = closeWrap(source, i + 2, to, '**')
    if (end >= 0) {
      return { next: end + 2, seg: { type: 'bold', children: parseRange(source, i + 2, end), start: i, end: end + 2 } }
    }
  }
  if (source[i] === '*' && source[i + 1] !== '*' && !isSpace(source[i + 1])) {
    const end = closeItalic(source, i, to)
    if (end >= 0) {
      return { next: end + 1, seg: { type: 'italic', children: parseRange(source, i + 1, end), start: i, end: end + 1 } }
    }
  }
  return null
}

function parseRange(source: string, from: number, to: number): Segment[] {
  const out: Segment[] = []
  let textAt = from
  const flush = (at: number) => {
    if (at > textAt) out.push({ type: 'text', text: source.slice(textAt, at), start: textAt, end: at })
    textAt = at
  }
  for (let i = from; i < to;) {
    const hit = matchAt(source, i, to)
    if (!hit) { i++; continue }
    flush(i)
    out.push(hit.seg)
    i = hit.next
    textAt = i
  }
  flush(to)
  return out
}

export function parseRich(source: string): Segment[] {
  return parseRange(source, 0, source.length)
}

function write(segs: Segment[], source: string): string {
  return segs.map(seg => {
    if (seg.type === 'math' && seg.kind === 'paren') return `$${seg.src}$`
    if (seg.type === 'math' && seg.kind === 'bracket') return `$$${seg.src}$$`
    if (seg.type === 'bold') return `**${write(seg.children, source)}**`
    if (seg.type === 'italic') return `*${write(seg.children, source)}*`
    return source.slice(seg.start, seg.end)
  }).join('')
}

/** Turns `\(...\)` / `\[...\]` into Markdown dollars so a saved callout can use the editor preview. */
export function normalizeMath(source: string) {
  return write(parseRich(source), source)
}

const mathOf = new WeakMap<HTMLElement, { src: string; display: boolean }>()
const sigOf = new WeakMap<HTMLElement, string[]>()

function signature(seg: Segment): string {
  if (seg.type === 'text' || seg.type === 'code') return seg.type + '\0' + seg.text
  if (seg.type === 'math') return seg.display + '\0' + seg.src
  return seg.type + '\0' + seg.children.map(signature).join('\u0001')
}

function renderSegment(seg: Segment): Node {
  if (seg.type === 'text') return document.createTextNode(seg.text)
  if (seg.type === 'code') {
    const code = document.createElement('code')
    code.className = 'rich-code'
    code.textContent = seg.text
    return code
  }
  if (seg.type === 'math') {
    const el = document.createElement('span')
    el.className = seg.display ? 'rich-math rich-math-display' : 'rich-math rich-math-inline'
    mathOf.set(el, { src: seg.src, display: seg.display })
    renderMath(el, seg.src, seg.display)
    return el
  }
  const el = document.createElement(seg.type === 'bold' ? 'strong' : 'em')
  el.className = seg.type === 'bold' ? 'rich-strong' : 'rich-em'
  for (const child of seg.children) el.append(renderSegment(child))
  return el
}

function reconcile(host: HTMLElement, segs: Segment[]) {
  const next = segs.map(signature)
  const prev = sigOf.get(host) ?? []
  let same = 0
  while (same < next.length && next[same] === prev[same]) same++
  while (host.childNodes.length > same) host.lastChild?.remove()
  for (let i = same; i < segs.length; i++) host.append(renderSegment(segs[i]))
  sigOf.set(host, next)
}

function paintMath(root: HTMLElement, done: () => void) {
  const pending = [...root.querySelectorAll<HTMLElement>('.rich-math')].filter(el => el.dataset.painted !== '1')
  if (!pending.length) return
  const run = () => {
    if (!katexReady() || !pending.some(el => el.isConnected)) return
    for (const el of pending) {
      if (!el.isConnected) continue
      const info = mathOf.get(el)
      if (!info) continue
      const error = renderMath(el, info.src, info.display)
      el.dataset.painted = '1'
      if (error) el.title = error
    }
    done()
  }
  if (katexReady()) run()
  else void loadKatex().then(run, () => {})
}

export type RichMount = { update: (source: string) => void; destroy: () => void }

export function mountRich(host: HTMLElement, source: string, opts?: { onMeasure?: () => void }): RichMount {
  let dead = false
  const update = (next: string) => {
    if (dead) return
    reconcile(host, parseRich(next))
    paintMath(host, () => { if (!dead && host.isConnected) opts?.onMeasure?.() })
    if (host.isConnected) opts?.onMeasure?.()
  }
  update(source)
  return { update, destroy() { dead = true; host.replaceChildren() } }
}

const mounts = new WeakMap<HTMLElement, RichMount>()

export function syncRich(host: HTMLElement, source: string, onMeasure?: () => void) {
  const existing = mounts.get(host)
  if (existing) return existing.update(source)
  const created = mountRich(host, source, { onMeasure })
  mounts.set(host, created)
}
