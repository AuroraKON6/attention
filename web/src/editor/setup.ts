import { autocompletion, startCompletion } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { deleteMarkupBackward, insertNewlineContinueMarkup, markdownLanguage } from '@codemirror/lang-markdown'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorSelection, type Extension } from '@codemirror/state'
import { EditorView, keymap, placeholder, type Command } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import type { Suggestion } from '../api/v3types'
import { glossField } from './glossField'
import { recallField } from './recallVeil'
import { flowField } from './flowField'
import { blockMathField, compositionRefresh, livePreview } from './preview'
import { linkKey, linkStatusField, wikiCompletion, type LinkInfo } from './wiki'

export interface EditorHooks {
  onDocChange: (readText: () => string) => void
  onSave: () => void | Promise<void>
  onOpenWiki: (token: string, info: LinkInfo | undefined) => void
  suggest: (q: string) => Promise<Suggestion[]>
  toast?: (message: string) => void
  docId?: string
  saveDocument?: (markdown: string) => Promise<void>
}

/** Wraps or unwraps every selection with `marker`; never fires mid-composition. */
export function toggleWrap(marker: string): Command {
  return (view) => {
    if (view.composing) return false
    const { state } = view
    const len = marker.length
    const tr = state.changeByRange((range) => {
      const before = state.sliceDoc(range.from - len, range.from)
      const after = state.sliceDoc(range.to, range.to + len)
      if (before === marker && after === marker) {
        return {
          changes: [
            { from: range.from - len, to: range.from },
            { from: range.to, to: range.to + len },
          ],
          range: EditorSelection.range(range.from - len, range.to - len),
        }
      }
      return {
        changes: [
          { from: range.from, insert: marker },
          { from: range.to, insert: marker },
        ],
        range: EditorSelection.range(range.from + len, range.to + len),
      }
    })
    view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: 'input.format' }))
    return true
  }
}

/** Toggles a line prefix (`## `, `- `, `> `) across every line touched by the main selection. */
export function toggleLinePrefix(prefix: string): Command {
  return (view) => {
    if (view.composing) return false
    const { state } = view
    const { from, to } = state.selection.main
    const first = state.doc.lineAt(from)
    const last = state.doc.lineAt(to)
    const lines = []
    for (let n = first.number; n <= last.number; n++) lines.push(state.doc.line(n))
    const has = (text: string) => text.startsWith(prefix)
    const allHave = lines.every((line) => has(line.text))
    const changes = lines.flatMap((line) => {
      if (allHave) return [{ from: line.from, to: line.from + prefix.length, insert: '' }]
      if (has(line.text)) return []
      if (prefix === '## ') {
        const heading = line.text.match(/^#{1,6}[ \t]+/)
        if (heading) return [{ from: line.from, to: line.from + heading[0].length, insert: prefix }]
      }
      return [{ from: line.from, to: line.from, insert: prefix }]
    })
    if (!changes.length) return false
    view.dispatch({ changes, scrollIntoView: true, userEvent: 'input.format' })
    return true
  }
}

/** Wraps the selection as a wiki link (or inserts `[[` at the caret) and opens completion. */
export function insertWikiLink(): Command {
  return (view) => {
    if (view.composing) return false
    const { state } = view
    const range = state.selection.main
    if (range.empty) {
      view.dispatch({
        changes: { from: range.from, insert: '[[]]' },
        selection: EditorSelection.cursor(range.from + 2),
        scrollIntoView: true,
        userEvent: 'input.format',
      })
      startCompletion(view)
      return true
    }
    const before = state.sliceDoc(Math.max(0, range.from - 2), range.from)
    const after = state.sliceDoc(range.to, range.to + 2)
    if (before === '[[' && after === ']]') {
      view.dispatch({
        changes: [
          { from: range.from - 2, to: range.from, insert: '' },
          { from: range.to, to: range.to + 2, insert: '' },
        ],
        selection: EditorSelection.range(range.from - 2, range.to - 2),
        scrollIntoView: true,
        userEvent: 'input.format',
      })
      return true
    }
    // Leave the caret before `]]` so `[[…` matches the wiki completion query.
    view.dispatch({
      changes: [
        { from: range.from, insert: '[[' },
        { from: range.to, insert: ']]' },
      ],
      selection: EditorSelection.cursor(range.to + 2),
      scrollIntoView: true,
      userEvent: 'input.format',
    })
    startCompletion(view)
    return true
  }
}

const highlight = HighlightStyle.define([
  { tag: tags.processingInstruction, color: 'var(--text-4)' },
  { tag: tags.monospace, fontFamily: 'var(--font-mono)' },
  { tag: tags.link, color: 'var(--accent-ink)' },
  { tag: tags.url, color: 'var(--text-3)' },
  { tag: tags.quote, color: 'var(--text-2)' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strong, fontWeight: '650' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.contentSeparator, color: 'var(--text-4)' },
  { tag: tags.heading, fontWeight: '650' },
])

export function editorExtensions(hooks: { current: EditorHooks }): Extension[] {
  const guard = (fn: () => void): Command => (view) => {
    if (view.composing) return false
    fn()
    return true
  }
  return [
    history(),
    EditorView.lineWrapping,
    // The bare language keeps lang-markdown's HTML/JS grammars out of the bundle.
    markdownLanguage.extension,
    syntaxHighlighting(highlight),
    linkStatusField,
    blockMathField,
    glossField,
    recallField,
    flowField(hooks),
    livePreview,
    compositionRefresh,
    autocompletion({
      override: [wikiCompletion((q) => hooks.current.suggest(q))],
      icons: false,
      activateOnTyping: true,
      closeOnBlur: true,
    }),
    keymap.of([
      { key: 'Mod-b', run: toggleWrap('**') },
      { key: 'Mod-i', run: toggleWrap('*') },
      { key: 'Mod-s', run: guard(() => { void hooks.current.onSave() }), preventDefault: true },
      { key: 'Enter', run: (v) => !v.composing && insertNewlineContinueMarkup(v) },
      { key: 'Backspace', run: (v) => !v.composing && deleteMarkupBackward(v) },
      ...historyKeymap,
      ...defaultKeymap,
    ]),
    placeholder('开始写作…  输入 [[ 链接笔记，$ 写公式'),
    EditorView.contentAttributes.of({ 'aria-label': '笔记正文', autocapitalize: 'sentences', spellcheck: 'false' }),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) {
        // Retain immutable Text across unmounts without serializing the whole note on every key.
        const snapshot = u.state.doc
        hooks.current.onDocChange(() => snapshot.toString())
      }
    }),
    EditorView.domEventHandlers({
      mousedown(e, view) {
        if (e.button !== 0 || !(e.target instanceof Element)) return false
        const wiki = e.target.closest<HTMLElement>('[data-wiki]')
        if (wiki) {
          e.preventDefault()
          const token = wiki.dataset.wiki!
          hooks.current.onOpenWiki(token, view.state.field(linkStatusField).get(linkKey(token)))
          return true
        }
        const link = e.target.closest<HTMLElement>('[data-href]')
        if (link) {
          e.preventDefault()
          window.open(link.dataset.href, '_blank', 'noopener,noreferrer')
          return true
        }
        return false
      },
    }),
  ]
}
