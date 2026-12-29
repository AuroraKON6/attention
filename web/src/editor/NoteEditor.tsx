import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Sparkles } from 'lucide-react'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView, type Command } from '@codemirror/view'
import type { OutLink, Suggestion } from '../api/v3types'
import { editorExtensions, insertWikiLink, toggleLinePrefix, toggleWrap, type EditorHooks } from './setup'
import { flushActiveFlowEditor } from './flowField'
import { insertFlowTemplate } from '../flow/insert'
import { extractOutline, revealOffset, type Heading } from './outline'
import { setLinkStatus, type LinkInfo } from './wiki'
import { CursorMap, type Insertion } from './citation'
import { useApp } from '../state/app'
import { OFFLINE_AI_MESSAGE } from '../state/desktopAuth'
import { openMembershipModal } from '../lib/paywall'
import { usePluginEnabled, useSettingValue } from '../lib/settingsFlags'
import { clearGlosses, openGloss } from './glossField'
import { exitRecall, openRecall, recallField } from './recallVeil'
import '../styles/editor.css'
import '../styles/icap.css'

export type FormatKind = 'bold' | 'italic' | 'heading' | 'code' | 'math' | 'wiki' | 'list' | 'quote' | 'flow'

const FORMATS: Record<FormatKind, Command> = {
  bold: toggleWrap('**'),
  italic: toggleWrap('*'),
  heading: toggleLinePrefix('## '),
  code: toggleWrap('`'),
  math: toggleWrap('$'),
  wiki: insertWikiLink(),
  list: toggleLinePrefix('- '),
  quote: toggleLinePrefix('> '),
  flow: insertFlowTemplate(),
}

export interface EditorHandle {
  /** Note currently shown; differs from the session's note only during a switch. */
  docId(): string | null
  getText(): string
  reserve(): Insertion
  /** Smoothly brings a document offset (heading, backlink, search hit) into view. */
  reveal(offset: number, focus?: boolean): void
  focus(): void
  format(marker: '**' | '*'): void
  /** Runs one formatting command against the live selection and keeps editor focus. */
  applyFormat(kind: FormatKind): void
  /** Inserts Markdown at offset 0 in one undoable transaction; false on mismatch or IME composition. */
  insertAtStart(markdown: string, docId?: string): boolean
  recall(): void
  flushFlow(): Promise<void>
}

const CACHE_LIMIT = 8
function clearTemporary(view: EditorView) {
  view.dispatch({ effects: [clearGlosses.of(null), exitRecall.of(null)] })
}

export default function NoteEditor({
  docId,
  title,
  text,
  epoch,
  links,
  handle,
  onDocChange,
  onSave,
  onSaveDocument,
  onOpenWiki,
  suggest,
  onOutline,
  onAsk,
  busy = false,
}: {
  docId: string
  title: string
  /** Text for this `docId` + `epoch`. Bump `epoch` to replace the content of the same note. */
  text: string
  epoch: number
  links: OutLink[]
  handle: RefObject<EditorHandle | null>
  onDocChange: EditorHooks['onDocChange']
  onSave: () => Promise<void>
  onSaveDocument?: (markdown: string) => Promise<void>
  onOpenWiki: (token: string, info: LinkInfo | undefined) => void
  suggest: (q: string) => Promise<Suggestion[]>
  onOutline: (headings: Heading[]) => void
  onAsk: (selection: string, prompt?: string) => void
  /** Read-only while the next note loads, so no keystroke lands in the wrong note. */
  busy?: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const { toast, bump, refreshSources, aiRequiresMembership, me, authUser, offline } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? ''
  const glossEnabled = usePluginEnabled(userId, 'gloss')
  const streamOutput = useSettingValue(userId, 'streaming', true)
  const ttsEnabled = useSettingValue(userId, 'ttsEnabled', true)
  const glossRef = useRef(glossEnabled)
  glossRef.current = glossEnabled
  const streamRef = useRef(streamOutput)
  streamRef.current = streamOutput
  const ttsRef = useRef(ttsEnabled)
  ttsRef.current = ttsEnabled
  const actions = useRef({ id: docId, title, toast, onEnrolled: () => {} })
  actions.current = { id: docId, title, toast, onEnrolled: () => { refreshSources(); bump() } }
  const view = useRef<EditorView | null>(null)
  const current = useRef('')
  const [tool, setTool] = useState<{ text: string; left: number; top: number }>()
  const updateTool = useRef<() => void>(() => {})
  // Per-note editor states keep undo history and caret when switching back and forth.
  const states = useRef(new Map<string, EditorState>())
  const outlineTimer = useRef(0)
  const outlineCb = useRef(onOutline)
  outlineCb.current = onOutline
  const hooks = useRef<EditorHooks>({ onDocChange, onSave, onOpenWiki, suggest, toast, docId, saveDocument: onSaveDocument })
  hooks.current = {
    onDocChange: (readText) => {
      onDocChange(readText)
      window.clearTimeout(outlineTimer.current)
      outlineTimer.current = window.setTimeout(() => view.current && outlineCb.current(extractOutline(view.current.state.doc)), 250)
    },
    onSave,
    onOpenWiki,
    suggest,
    toast,
    docId,
    saveDocument: onSaveDocument,
  }
  const editable = useRef(new Compartment())
  const cursors = useRef(new CursorMap())
  const extensions = useRef([
    ...editorExtensions(hooks), editable.current.of(EditorView.editable.of(true)),
    EditorView.updateListener.of(u => {
      if (u.docChanged) cursors.current.map(u.changes)
      if (u.focusChanged || u.selectionSet || u.docChanged) updateTool.current()
    }),
  ])

  useLayoutEffect(() => {
    const v = new EditorView({ parent: host.current! })
    view.current = v
    let frame = 0
    const hide = () => {
      cancelAnimationFrame(frame)
      setTool(undefined)
    }
    const position = () => {
      const range = v.state.selection.main
      if (!glossRef.current || !v.hasFocus || v.compositionStarted || range.empty || v.state.field(recallField) || !v.state.facet(EditorView.editable)) return hide()
      const point = v.coordsAtPos(range.head)
      const viewport = v.dom.closest('.pane-scroll')?.getBoundingClientRect()
      if (!point || !viewport || point.bottom < viewport.top || point.top > viewport.bottom) return hide()
      // CodeMirror offsets use UTF-16. Reserve two units per selected Unicode character.
      const text = v.state.sliceDoc(range.from, Math.min(range.to, range.from + 120000))
      if (!text.trim()) return hide()
      setTool({ text: Array.from(text).slice(0, 60000).join(''),
        left: Math.max(8, Math.min(innerWidth - 288, point.left - 135)),
        top: point.top >= viewport.top + 60 ? point.top - 56 : point.bottom + 6 })
    }
    updateTool.current = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(position)
    }
    const move = updateTool.current
    v.contentDOM.addEventListener('compositionstart', hide)
    v.contentDOM.addEventListener('compositionend', move)
    window.addEventListener('scroll', move, true)
    window.addEventListener('resize', move)
    handle.current = {
      docId: () => {
        const at = current.current.lastIndexOf(':')
        return at > 0 ? current.current.slice(0, at) : null
      },
      getText: () => v.state.doc.toString(),
      reserve: () => cursors.current.reserve(v),
      reveal: (offset, focus = true) => revealOffset(v, offset, focus),
      focus: () => v.focus(),
      format: (marker) => void toggleWrap(marker)(v),
      applyFormat: (kind) => {
        FORMATS[kind](v)
        v.focus()
      },
      insertAtStart: (markdown, expectedDocId) => {
        const at = current.current.lastIndexOf(':')
        const active = at > 0 ? current.current.slice(0, at) : null
        if (!markdown || (expectedDocId != null && active !== expectedDocId) || v.composing || v.compositionStarted) return false
        v.dispatch({ changes: { from: 0, insert: markdown }, userEvent: 'input.format' })
        return true
      },
      recall: () => openRecall(v, actions.current, actions.current.title, false, actions.current.onEnrolled),
      flushFlow: () => flushActiveFlowEditor(),
    }
    return () => {
      v.contentDOM.removeEventListener('compositionstart', hide)
      v.contentDOM.removeEventListener('compositionend', move)
      window.removeEventListener('scroll', move, true)
      window.removeEventListener('resize', move)
      clearTemporary(v)
      cancelAnimationFrame(frame)
      window.clearTimeout(outlineTimer.current)
      void flushActiveFlowEditor()
      handle.current = null
      cursors.current.clear()
      v.destroy()
      view.current = null
      current.current = ''
    }
  }, [handle])

  useLayoutEffect(() => {
    const v = view.current
    if (!v) return
    const key = `${docId}:${epoch}`
    if (current.current === key) return
    const cache = states.current
    if (current.current) {
      clearTemporary(v)
      cache.delete(current.current)
      cache.set(current.current, v.state)
      while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!)
    }
    const cached = cache.get(key)
    cursors.current.clear()
    v.setState(cached && cached.doc.toString() === text ? cached : EditorState.create({ doc: text, extensions: extensions.current }))
    current.current = key
    updateTool.current()
    outlineCb.current(extractOutline(v.state.doc))
    // `text` is only read when the note or epoch changes; typing never rebuilds the state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, epoch])


  useLayoutEffect(() => {
    if (busy && view.current) clearTemporary(view.current)
    view.current?.dispatch({ effects: editable.current.reconfigure(EditorView.editable.of(!busy)) })
  }, [busy, docId, epoch])

  useEffect(() => {
    view.current?.dispatch({ effects: setLinkStatus.of(links) })
  }, [links, docId, epoch])

  useEffect(() => {
    if (!glossEnabled) setTool(undefined)
  }, [glossEnabled])

  const guardAi = (feature: string) => {
    if (offline) { toast(OFFLINE_AI_MESSAGE); return true }
    if (!aiRequiresMembership) return false
    openMembershipModal({ feature })
    return true
  }
  return <>
    <div ref={host} className="note-editor-host" />
    {tool && !busy && glossEnabled && createPortal(<div className="selection-ai" role="toolbar" aria-label="选文操作"
      onMouseDown={e => e.preventDefault()} style={{ left: tool.left, top: tool.top }}>
      <button onClick={() => { if (guardAi('划词 AI 解释')) return; openGloss(view.current!, actions.current, { stream: streamRef.current, ttsEnabled: ttsRef.current }) }}><Sparkles size={15} />原位解释</button>
      <button onClick={() => { if (guardAi('AI 复述评分')) return; openRecall(view.current!, actions.current, title, true, actions.current.onEnrolled) }}>遮罩复述</button>
      <button onClick={() => { if (guardAi('AI 助手')) return; onAsk(tool.text) }}>侧栏追问</button>
    </div>, document.body)}
  </>
}
