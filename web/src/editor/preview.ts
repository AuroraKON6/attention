import { CitationWidget, parseCitation } from './citation'
import { syntaxTree } from '@codemirror/language'
import { StateEffect, StateField, type EditorState, type Range, type StateEffectType, type Text, type Transaction } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { BulletWidget, CheckboxWidget, CopyWidget, MathWidget, mathLoaded } from './widgets'
import { linkKey, linkStatusField, setLinkStatus, WIKI_RE } from './wiki'

// Live Preview: Markdown marks are hidden everywhere except on the lines the caret or
// selection touches, so the text stays the single source of truth and is always editable.

type SyntaxNode = ReturnType<typeof syntaxTree>['topNode']

const hide = Decoration.replace({})
const lineDeco = (cls: string) => Decoration.line({ class: cls })
const markDeco = (cls: string) => Decoration.mark({ class: cls })
const BULLET = Decoration.replace({ widget: new BulletWidget() })
const INLINE_MATH = /(?<![\\$])\$(?=\S)((?:\\.|[^$\\\n])+?)(?<=\S)\$(?![$\d])/g
const DISPLAY_INLINE = /(?<![$\\])\$\$((?:\\.|[^$\n])+?)\$\$(?!\$)/g

/** Forces a rebuild without touching the document (e.g. after an IME composition ends). */
export const refreshPreview = StateEffect.define<null>()

// ---------- Block math ($$ … $$) lives in a StateField because it changes block height ----------

interface MathBlock {
  from: number
  to: number
  src: string
  editFrom: number
  editTo: number
}

function unwrapQuote(text: string) {
  const mark = text.match(/^(\s{0,3}>\s*)+(.*)$/)
  return mark ? mark[2] : text
}

function quoteSpan(doc: Text, lineNo: number) {
  if (!/^\s{0,3}>/.test(doc.line(lineNo).text)) return null
  let first = lineNo
  let last = lineNo
  while (first > 1 && /^\s{0,3}>/.test(doc.line(first - 1).text)) first--
  while (last < doc.lines && /^\s{0,3}>/.test(doc.line(last + 1).text)) last++
  return { from: doc.line(first).from, to: doc.line(last).to }
}

export function scanMathBlocks(doc: Text): MathBlock[] {
  const out: MathBlock[] = []
  let fence: string | null = null
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    const trimmed = line.text.trimStart()
    const f = trimmed.match(/^(`{3,}|~{3,})/)
    if (f) {
      if (!fence) fence = f[1]
      else if (f[1].startsWith(fence) && trimmed.trimEnd() === f[1]) fence = null
      continue
    }
    const quoted = /^\s{0,3}>/.test(line.text)
    const text = (quoted ? unwrapQuote(line.text) : line.text).trimStart()
    if (fence || !text.startsWith('$$')) continue
    const region = quoteSpan(doc, n)
    const push = (to: number, src: string) => {
      const body = src.trim()
      if (!body) return
      out.push({ from: line.from, to, src: body, editFrom: region?.from ?? line.from, editTo: Math.max(region?.to ?? to, to) })
    }
    const single = text.match(/^\$\$(.+)\$\$\s*$/)
    if (single) {
      push(line.to, single[1])
      continue
    }
    const body: string[] = [text.slice(2)]
    for (let m = n + 1; m <= doc.lines; m++) {
      const inner = doc.line(m)
      const raw = quoted ? unwrapQuote(inner.text) : inner.text
      const end = raw.trimEnd()
      if (end.endsWith('$$')) {
        body.push(end.slice(0, -2))
        push(inner.to, body.join('\n'))
        n = m
        break
      }
      body.push(raw)
    }
  }
  return out
}

function blockDecos(state: EditorState, blocks: MathBlock[]): DecorationSet {
  const ranges: Range<Decoration>[] = []
  const sel = state.selection.ranges
  for (const b of blocks) {
    if (!b.src || sel.some((r) => r.from <= b.editTo && r.to >= b.editFrom)) continue
    const marker = state.doc.lineAt(b.from).text.indexOf('$$')
    const caret = marker >= 0 ? b.from + marker : b.from
    ranges.push(Decoration.replace({ widget: new MathWidget(b.src, true, caret), block: true }).range(b.from, b.to))
  }
  return Decoration.set(ranges)
}

const hasEffect = (tr: Transaction, type: StateEffectType<null>) => tr.effects.some((e) => e.is(type))

export const blockMathField = StateField.define<{ blocks: MathBlock[]; decos: DecorationSet }>({
  create(state) {
    const blocks = scanMathBlocks(state.doc)
    return { blocks, decos: blockDecos(state, blocks) }
  },
  update(value, tr) {
    const blocks = tr.docChanged ? scanMathBlocks(tr.state.doc) : value.blocks
    if (!tr.docChanged && !tr.selection && !hasEffect(tr, mathLoaded)) return value
    return { blocks, decos: blockDecos(tr.state, blocks) }
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
})

// ---------- Inline and line-level preview ----------

function activeLines(view: EditorView): Set<number> {
  const out = new Set<number>()
  if (!view.hasFocus) return out
  const { doc, selection } = view.state
  for (const r of selection.ranges) {
    const a = doc.lineAt(r.from).number
    const b = doc.lineAt(r.to).number
    for (let n = a; n <= b; n++) out.add(n)
  }
  return out
}

function build(view: EditorView): DecorationSet {
  const { state } = view
  const { doc } = state
  const active = activeLines(view)
  const lineOf = (pos: number) => doc.lineAt(pos).number
  const isActive = (pos: number) => active.has(lineOf(pos))
  const out: Range<Decoration>[] = []
  const code: [number, number][] = []
  const mathBlocks = state.field(blockMathField).blocks
  const statuses = state.field(linkStatusField)

  const hideMark = (from: number, to: number, eatSpace = false) => {
    let end = to
    if (eatSpace) while (end < doc.length && doc.sliceString(end, end + 1) === ' ') end++
    if (end > from) out.push(hide.range(from, end))
  }
  const eachLine = (from: number, to: number, fn: (lineFrom: number, n: number) => void) => {
    for (let n = lineOf(from), last = lineOf(to); n <= last; n++) fn(doc.line(n).from, n)
  }

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (ref) => {
        const node = ref.node
        const name = ref.name
        if (/^ATXHeading[1-6]$/.test(name)) {
          out.push(lineDeco(`cm-h cm-h${name.slice(-1)}`).range(doc.lineAt(ref.from).from))
          return
        }
        if (/^SetextHeading[12]$/.test(name)) {
          out.push(lineDeco(`cm-h cm-h${name.slice(-1)}`).range(doc.lineAt(ref.from).from))
          return
        }
        switch (name) {
          case 'HeaderMark':
            if (node.parent?.name.startsWith('ATXHeading') && !isActive(ref.from)) hideMark(ref.from, ref.to, true)
            return
          case 'Emphasis':
          case 'StrongEmphasis':
          case 'Strikethrough':
            out.push(markDeco(name === 'Emphasis' ? 'cm-em' : name === 'StrongEmphasis' ? 'cm-strong' : 'cm-strike').range(ref.from, ref.to))
            return
          case 'EmphasisMark':
          case 'StrikethroughMark':
            if (!isActive(ref.from)) hideMark(ref.from, ref.to)
            return
          case 'InlineCode':
            code.push([ref.from, ref.to])
            out.push(markDeco('cm-inline-code').range(ref.from, ref.to))
            return
          case 'CodeMark':
            if (node.parent?.name === 'InlineCode' && !isActive(ref.from)) hideMark(ref.from, ref.to)
            return
          case 'CodeBlock':
            code.push([ref.from, ref.to])
            return false
          case 'FencedCode':
            fenced(node)
            return false
          case 'Blockquote':
            blockquote(node)
            return
          case 'QuoteMark':
            if (!isActive(ref.from)) hideMark(ref.from, ref.to, true)
            return
          case 'ListMark':
            listMark(node)
            return
          case 'Image':
          case 'Link':
            link(node)
            return false
          case 'HorizontalRule':
            out.push(lineDeco('cm-hr').range(doc.lineAt(ref.from).from))
            if (!isActive(ref.from)) hideMark(ref.from, ref.to)
            return
        }
      },
    })
  }

  function blockquote(node: SyntaxNode) {
    const first = doc.lineAt(node.from)
    const callout = first.text.match(/^ {0,3}>\s*(\[!(gloss|feedback)\])(?:\s|$)/i)
    if (!callout) {
      eachLine(node.from, node.to, lf => out.push(lineDeco('cm-quote').range(lf)))
      return
    }
    const last = lineOf(node.to)
    // Reveal all quote marks, emphasis and inline syntax together on any line of this block.
    if ([...active].some(n => n >= first.number && n <= last)) {
      for (let n = first.number; n <= last; n++) active.add(n)
      return
    }
    const marker = first.from + first.text.indexOf(callout[1])
    hideMark(marker, marker + callout[1].length, true)
    eachLine(node.from, node.to, (lf, n) => {
      const title = n === first.number ? ' cm-callout-' + callout[2].toLowerCase() : ''
      out.push(lineDeco('cm-callout' + title).range(lf))
    })
  }

  function fenced(node: SyntaxNode) {
    const first = lineOf(node.from)
    const last = lineOf(node.to)
    let touched = false
    for (let n = first; n <= last; n++) if (active.has(n)) touched = true
    for (let n = first; n <= last; n++) {
      const cls = ['cm-codeblock', n === first && 'cm-codeblock-begin', n === last && 'cm-codeblock-end', !touched && (n === first || n === last) && 'cm-fence-quiet']
      out.push(lineDeco(cls.filter(Boolean).join(' ')).range(doc.line(n).from))
    }
    code.push([node.from, node.to])
    const text = node.getChild('CodeText')
    const info = node.getChild('CodeInfo')
    if (text && !touched) {
      const lang = info ? doc.sliceString(info.from, info.to) : ''
      out.push(Decoration.widget({ widget: new CopyWidget(text.from, text.to, lang), side: 1 }).range(doc.line(first).to))
    }
  }

  function listMark(node: SyntaxNode) {
    const task = node.nextSibling?.name === 'Task' ? node.nextSibling.getChild('TaskMarker') : null
    const inBullets = node.parent?.parent?.name === 'BulletList'
    if (task) {
      const checked = /x/i.test(doc.sliceString(task.from, task.to))
      if (checked) out.push(markDeco('cm-task-done').range(task.to, doc.lineAt(task.to).to))
      if (!isActive(node.from)) {
        out.push(Decoration.replace({ widget: new CheckboxWidget(checked, task.from + 1) }).range(node.from, task.to))
      }
      return
    }
    if (inBullets) {
      if (!isActive(node.from)) out.push(BULLET.range(node.from, node.to))
    } else out.push(markDeco('cm-list-num').range(node.from, node.to))
  }

  function link(node: SyntaxNode) {
    const marks = node.getChildren('LinkMark')
    const url = node.getChild('URL')
    if (marks.length < 2) return
    const textFrom = marks[0].to
    const textTo = marks[1].from
    const href = url ? doc.sliceString(url.from, url.to) : ''
    const citation = parseCitation(href)
    if (citation && !isActive(node.from)) {
      const label = doc.sliceString(textFrom, textTo)
      const widget = new CitationWidget(citation.id, citation.image, label)
      out.push(Decoration.replace({ widget }).range(node.from, node.to))
      return
    }
    if (node.name === 'Image') return
    const safe = /^https?:\/\//i.test(href)
    const cite = href.startsWith('lumina://')
    if (textTo > textFrom) {
      out.push(Decoration.mark({ class: cite ? 'cm-cite' : 'cm-link', attributes: safe ? { 'data-href': href } : {} }).range(textFrom, textTo))
    }
    if (isActive(node.from)) return
    hideMark(node.from, textFrom)
    hideMark(textTo, node.to)
  }

  const inCode = (from: number, to: number) => code.some(([a, b]) => from < b && to > a)
  const inMathBlock = (pos: number) => mathBlocks.some((b) => pos >= b.from && pos <= b.to)

  for (const { from, to } of view.visibleRanges) {
    for (let n = lineOf(from), last = lineOf(to); n <= last; n++) {
      const line = doc.line(n)
      if (!line.text.includes('[[') && !line.text.includes('$')) continue
      if (inMathBlock(line.from)) continue
      const lineActive = active.has(n)
      for (const m of line.text.matchAll(WIKI_RE)) {
        const start = line.from + (m.index ?? 0)
        const end = start + m[0].length
        if (inCode(start, end)) continue
        const token = m[1].trim()
        const info = statuses.get(linkKey(token))
        const cls = `cm-wikilink${info ? ` is-${info.status}` : ''}`
        if (lineActive) {
          out.push(markDeco(`${cls} is-source`).range(start, end))
          continue
        }
        const textFrom = m[2] != null ? start + 2 + m[1].length + 1 : start + 2
        const textTo = end - 2
        hideMark(start, textFrom)
        if (textTo > textFrom) out.push(Decoration.mark({ class: cls, attributes: { 'data-wiki': token } }).range(textFrom, textTo))
        hideMark(textTo, end)
      }
      const displays: [number, number][] = []
      for (const m of line.text.matchAll(DISPLAY_INLINE)) {
        const start = line.from + (m.index ?? 0)
        const end = start + m[0].length
        if (inCode(start, end) || out.some(r => start < r.to && end > r.from)) continue
        displays.push([start, end])
        const src = m[1].trim()
        if (!src) continue
        if (lineActive) out.push(markDeco('cm-math-src').range(start, end))
        else out.push(Decoration.replace({ widget: new MathWidget(src, true, start) }).range(start, end))
      }
      for (const m of line.text.matchAll(INLINE_MATH)) {
        const start = line.from + (m.index ?? 0)
        const end = start + m[0].length
        if (inCode(start, end) || displays.some(([a, b]) => start < b && end > a)) continue
        if (lineActive) out.push(markDeco('cm-math-src').range(start, end))
        else out.push(Decoration.replace({ widget: new MathWidget(m[1], false, start) }).range(start, end))
      }
    }
  }
  return Decoration.set(out, true)
}

export const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = build(view)
    }
    update(u: ViewUpdate) {
      const forced = u.transactions.some((tr) => hasEffect(tr, mathLoaded) || hasEffect(tr, refreshPreview) || tr.effects.some((e) => e.is(setLinkStatus)))
      // Never re-render around an IME composition: the composing line keeps its DOM untouched.
      if (u.view.composing && !forced) {
        this.decorations = this.decorations.map(u.changes)
        return
      }
      if (forced || u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
        this.decorations = build(u.view)
      }
    }
  },
  { decorations: (v) => v.decorations },
)

/** Rebuild once the IME has committed, so the finished line gets its preview back. */
export const compositionRefresh = EditorView.domEventHandlers({
  compositionend: (_e, view) => {
    window.setTimeout(() => {
      if (!view.composing) view.dispatch({ effects: refreshPreview.of(null) })
    }, 20)
    return false
  },
})
