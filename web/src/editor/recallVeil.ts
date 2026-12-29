import { StateEffect, StateField, type Range } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import { checkRecall, enroll, icapError, type Grade } from '../api/v3_icap'
import { glossField } from './glossField'
import { normalizeMath } from '../lib/richText'
import { RecallWidget, keep, quote, singleLine, type NoteTarget } from './icapWidgets'
import { extractOutline } from './outline'

export type Recall = {
  session: RecallSession
  anchor: number
  peek: boolean
  grade?: Grade
  busy?: 'check' | 'enroll'
  enrolled: boolean
  error?: string
}

const start = StateEffect.define<Recall>()
const change = StateEffect.define<Partial<Recall>>()
export const exitRecall = StateEffect.define<null>()
const veil = Decoration.line({ class: 'cm-recall-veiled' })

export const recallField = StateField.define<Recall | null>({
  create: () => null,
  update(value, tr) {
    if (value && tr.docChanged) {
      value = { ...value, anchor: tr.newDoc.lineAt(tr.changes.mapPos(value.anchor, -1)).to }
    }
    for (const e of tr.effects) {
      if (e.is(start)) value = e.value
      if (e.is(change) && value) value = { ...value, ...e.value }
      if (e.is(exitRecall)) value = null
    }
    return value
  },
  provide: field => [
    EditorView.decorations.compute([field, 'doc'], state => {
      const active = state.field(field)
      if (!active) return Decoration.none
      const lines: Range<Decoration>[] = []
      if (!active.peek) {
        const headings = new Set(extractOutline(state.doc).map(h => h.from))
        for (let i = 1; i <= state.doc.lines; i++) {
          const line = state.doc.line(i)
          if (line.length && !headings.has(line.from)) lines.push(veil.range(line.from))
        }
      }
      lines.push(Decoration.widget({ block: true, side: 1, widget: new RecallWidget(active) }).range(active.anchor))
      return Decoration.set(lines, true)
    }),
    EditorView.editorAttributes.from(field, value => ({ class: value && !value.peek ? 'is-recall-veiled' : '' })),
    EditorView.updateListener.of(update => {
      const before = update.startState.field(field)
      if (before && !update.state.field(field)) before.session.abort()
    }),
  ],
})

class RecallSession {
  draft = ''
  /** V14-10: the card back awaiting confirmation defaults to the original section_text,
   *  never to the (possibly wrong) attempt. Only the user's final confirmed text is enrolled. */
  cardBack: string
  attempted = false
  private request?: AbortController

  constructor(private view: EditorView, private target: NoteTarget, readonly topic: string, readonly reference: string,
              private onEnrolled: () => void) {
    this.cardBack = reference
  }

  private get active() {
    return this.view.state.field(recallField, false)
  }

  private update(changes: Partial<Recall>) {
    if (this.active?.session === this) this.view.dispatch({ effects: change.of(changes) })
  }

  abort() { this.request?.abort() }
  toggle() { this.update({ peek: !this.active?.peek }) }
  close() { this.view.dispatch({ effects: exitRecall.of(null) }) }

  edit(text: string) {
    if (text === this.draft) return
    this.draft = text
    const active = this.active
    if (active?.busy === 'check') this.abort()
    if (active?.grade || active?.busy === 'check' || active?.error) {
      this.update({ grade: undefined, busy: active.busy === 'enroll' ? 'enroll' : undefined, error: undefined })
    }
  }

  // Editing the card back is session-only: it must not write the editor, touch the undo
  // stack, or invalidate the grade. No re-render is dispatched so the caret stays put.
  editCard(text: string) { this.cardBack = text }

  async submit() {
    if (this.active?.busy) return
    if (!this.draft.trim() || Array.from(this.draft).length > 2500) {
      return this.update({ error: '请用自己的话写下 1–2500 字。' })
    }
    this.attempted = true
    const { signal } = this.request = new AbortController()
    this.update({ busy: 'check', grade: undefined, error: undefined })
    try {
      const grade = await checkRecall(this.target.id, this.topic, this.reference, this.draft, signal)
      if (!signal.aborted) this.update({ grade, busy: undefined })
    } catch (error) {
      if (!signal.aborted) this.update({ busy: undefined, error: icapError(error) })
    }
  }

  async enroll() {
    const active = this.active
    if (!active?.grade || active.busy || active.enrolled) return
    const summary = this.cardBack.trim()
    if (!summary) return this.update({ error: '卡背不能为空，请确认后再加入复习。' })
    const { signal } = this.request = new AbortController()
    this.update({ busy: 'enroll', error: undefined })
    try {
      await enroll(this.target.id, this.topic, summary, signal)
      if (signal.aborted) return
      this.update({ enrolled: true, busy: undefined })
      this.onEnrolled()
      this.target.toast('已加入复习')
    } catch (error) {
      if (!signal.aborted) this.update({ busy: undefined, error: icapError(error) })
    }
  }

  keep() {
    const active = this.active
    if (!active?.grade || active.busy) return
    const { glyph, feedback, follow_up } = active.grade
    const now = new Date()
    const date = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
    const title = '> [!feedback] ' + this.topic + ' · ' + date + ' · ' + glyph
    const body = quote(normalizeMath([feedback, follow_up].filter(Boolean).join('\n')))
    keep(this.view, active.anchor, this.draft + '\n\n' + title + '\n' + body, exitRecall.of(null))
  }
}

export function openRecall(view: EditorView, target: NoteTarget, title: string, selected: boolean, onEnrolled: () => void) {
  if (!view.state.facet(EditorView.editable) || view.composing) return
  const { doc, selection } = view.state
  const current = view.state.field(recallField)
  if (!current) {
    const range = selection.main
    const outline = extractOutline(doc)
    const heading = outline.filter(h => h.from <= range.from).at(-1)
    let from = range.from
    let to = range.to
    if (!selected || range.empty) {
      from = heading ? doc.lineAt(heading.from).to : 0
      to = outline.find(h => h.from > from && (!heading || h.level <= heading.level))?.from ?? doc.length
      if (!doc.sliceString(from, to).trim()) {
        from = 0
        to = doc.length
      }
    }
    const raw = doc.sliceString(from, to)
    if (!raw.trim()) return target.toast('先写下一段笔记，再试试遮罩复述。')
    const text = Array.from(raw.trim()).slice(0, 4000).join('')
    if (text.length < raw.trim().length) target.toast('本次使用所选内容的前 4,000 字。')
    const anchor = doc.lineAt(from + raw.length - raw.trimStart().length + text.length).to
    const topic = Array.from(singleLine(heading?.text || title) || '当前段落').slice(0, 120).join('')
    const session = new RecallSession(view, target, topic, text, onEnrolled)
    for (const g of view.state.field(glossField)) if (g.speaking) void g.actions.read()
    view.dispatch({ selection: { anchor: range.from }, effects: start.of({ session, anchor, peek: false, enrolled: false }) })
  }
  const anchor = view.state.field(recallField)!.anchor
  if (!view.dom.querySelector('.icap-recall')) view.dispatch({ effects: EditorView.scrollIntoView(anchor, { y: 'center' }) })
  requestAnimationFrame(() => {
    const widget = view.dom.querySelector<HTMLElement>('.icap-recall')
    widget?.scrollIntoView({ block: 'nearest' })
    widget?.querySelector('textarea')?.focus({ preventScroll: true })
  })
}
