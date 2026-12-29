import { StateEffect, StateField, type Range } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import { explain, icapError, speech, type GlossMode } from '../api/v3_icap'
import { uid } from '../lib/format'
import { normalizeMath } from '../lib/richText'
import { GlossWidget, keep, quote, singleLine, type NoteTarget } from './icapWidgets'

const labels = { explain: '', simpler: '更通俗', deeper: '更深一层', example: '例子', compare: '对比' }
type Layer = { mode: GlossMode; label: string; text: string }
export type Gloss = {
  id: string
  from: number
  to: number
  anchor: number
  term: string
  passage: string
  layers: Layer[]
  loading: boolean
  loadingMode?: GlossMode
  partial?: string
  error?: string
  speaking?: boolean
  actions: GlossActions
}

const add = StateEffect.define<Gloss>()
const patch = StateEffect.define<{ id: string; changes: Partial<Gloss> }>()
const remove = StateEffect.define<string>()
export const clearGlosses = StateEffect.define<null>()
const termMark = Decoration.mark({ class: 'cm-icap-term' })

export const glossField = StateField.define<readonly Gloss[]>({
  create: () => [],
  update(value, tr) {
    if (tr.docChanged) {
      value = value.map(g => {
        const from = tr.changes.mapPos(g.from, 1)
        const to = tr.changes.mapPos(g.to, -1)
        const anchor = tr.newDoc.lineAt(tr.changes.mapPos(g.anchor, -1)).to
        return { ...g, from, to, anchor }
      }).filter(g => g.to > g.from)
    }
    for (const e of tr.effects) {
      if (e.is(add)) value = [...value, e.value]
      if (e.is(remove)) value = value.filter(g => g.id !== e.value)
      if (e.is(clearGlosses)) value = []
      if (e.is(patch)) value = value.map(g => g.id === e.value.id ? { ...g, ...e.value.changes } : g)
    }
    return value
  },
  provide: field => [
    EditorView.decorations.from(field, entries => {
      const marks: Range<Decoration>[] = []
      for (const entry of entries) {
        marks.push(termMark.range(entry.from, entry.to),
          Decoration.widget({ block: true, side: 1, widget: new GlossWidget(entry) }).range(entry.anchor))
      }
      return Decoration.set(marks, true)
    }),
    EditorView.updateListener.of(update => {
      const before = update.startState.field(field)
      const after = update.state.field(field)
      if (after.length < before.length) {
        for (const g of before) if (!after.some(item => item.id === g.id)) g.actions.dispose()
      }
    }),
  ],
})

class GlossActions {
  readonly id = uid('gloss')
  private request?: AbortController
  private playback?: AbortController

  constructor(private view: EditorView, private target: NoteTarget, private stream = true, readonly ttsEnabled = true) {}

  private get current() {
    return this.view.state.field(glossField, false)?.find(g => g.id === this.id)
  }

  private update(changes: Partial<Gloss>) {
    if (this.current) this.view.dispatch({ effects: patch.of({ id: this.id, changes }) })
  }

  async ask(mode: GlossMode) {
    const gloss = this.current
    if (!gloss || gloss.loading) return
    this.playback?.abort()
    const { signal } = this.request = new AbortController()
    const previous = Array.from(gloss.layers.map(l => l.text).join('\n')).slice(-4000).join('')
    const query = { mode, selection: gloss.term, passage: gloss.passage, previous }
    this.update({ loading: true, loadingMode: mode, partial: '', error: undefined })
    let partial = ''
    try {
      const text = await explain(this.target.id, query, signal, piece => {
        partial += piece
        if (!signal.aborted) this.update({ partial })
      }, this.stream)
      if (signal.aborted) return
      const layers = [...gloss.layers, { mode, label: labels[mode], text }]
      this.update({ layers, partial: '', loading: false, loadingMode: undefined })
    } catch (err) {
      if (!signal.aborted) this.update({ loading: false, error: icapError(err), partial: '' })
    }
  }

  async read() {
    if (!this.ttsEnabled) {
      this.target.toast('TTS 语音朗读已在「设置 → 聊天与语音」中关闭')
      return
    }
    if (this.playback) return this.playback.abort()
    const text = this.current?.layers.map(l => l.text).join('\n')
    if (!text) return
    const run = this.playback = new AbortController()
    let player: HTMLAudioElement | undefined
    let url: string | undefined
    let utterance: SpeechSynthesisUtterance | undefined
    const stop = () => run.abort()
    run.signal.onabort = () => {
      this.playback = undefined
      if (player) {
        player.onended = player.onerror = null
        player.pause()
        player.removeAttribute('src')
        player.load()
      }
      if (url) URL.revokeObjectURL(url)
      if (utterance) {
        utterance.onend = utterance.onerror = null
        window.speechSynthesis.cancel()
      }
      this.update({ speaking: false })
    }
    this.update({ speaking: true })
    const fallback = () => {
      if (run.signal.aborted || utterance) return
      const fail = () => {
        this.target.toast('当前无法朗读，请检查语音设置。')
        stop()
      }
      if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return fail()
      utterance = new SpeechSynthesisUtterance(text)
      utterance.lang = 'zh-CN'
      utterance.onend = stop
      utterance.onerror = fail
      window.speechSynthesis.speak(utterance)
    }
    try {
      const clip = await speech(text, run.signal)
      if (run.signal.aborted) return
      if (!clip) return fallback()
      url = URL.createObjectURL(clip)
      player = new Audio(url)
      player.onended = stop
      player.onerror = fallback
      await player.play()
    } catch {
      fallback()
    }
  }

  dispose() {
    this.request?.abort()
    this.playback?.abort()
  }

  close() {
    this.view.dispatch({ effects: remove.of(this.id) })
  }

  keep() {
    const gloss = this.current
    if (!gloss || !gloss.layers.length || gloss.loading) return
    const body = gloss.layers.map(l => (l.label ? '**' + l.label + '**：' : '') + l.text).join('\n')
    keep(this.view, gloss.anchor, '> [!gloss] ' + singleLine(gloss.term) + '\n' + quote(normalizeMath(body)), remove.of(this.id))
  }
}

export function openGloss(view: EditorView, target: NoteTarget, options: { stream?: boolean; ttsEnabled?: boolean } = {}) {
  const { doc, selection } = view.state
  const raw = doc.sliceString(selection.main.from, selection.main.to)
  const term = raw.trim()
  if (!term || view.composing || !view.state.facet(EditorView.editable)) return
  if (Array.from(term).length > 600) return target.toast('请选取 600 字以内的词句。')
  const from = selection.main.from + raw.length - raw.trimStart().length
  const to = from + term.length
  const existing = view.state.field(glossField).find(g => g.from === from && g.to === to)
  if (existing) {
    view.dispatch({ selection: { anchor: to }, effects: EditorView.scrollIntoView(existing.anchor, { y: 'center' }) })
    return
  }
  const boundary = /^\s*(?:$|#{1,6}\s|>|[-*+]\s|\d+\.\s|~~~|```)/
  let first = doc.lineAt(from)
  let line = doc.lineAt(to)
  while (first.number > 1 && !boundary.test(first.text) && !boundary.test(doc.line(first.number - 1).text)) {
    first = doc.line(first.number - 1)
  }
  while (line.number < doc.lines && !boundary.test(line.text) && !boundary.test(doc.line(line.number + 1).text)) {
    line = doc.line(line.number + 1)
  }
  const start = Math.max(0, first.from - 120, from - 900)
  const context = doc.sliceString(start, Math.min(doc.length, line.to + 120, start + 2400))
  const passage = context.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '').trim()
  const actions = new GlossActions(view, target, options.stream !== false, options.ttsEnabled !== false)
  view.dispatch({ effects: [add.of({ id: actions.id, from, to, anchor: line.to, term, passage,
    layers: [], loading: false, actions }), EditorView.scrollIntoView(line.to, { yMargin: 160 })],
    selection: { anchor: to } })
  void actions.ask('explain')
  requestAnimationFrame(() => {
    const el = view.dom.querySelector<HTMLElement>('.icap-gloss[data-id="' + actions.id + '"]')
    el?.scrollIntoView({ block: 'nearest' })
  })
}
