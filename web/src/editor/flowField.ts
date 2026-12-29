import { EditorSelection, StateField, type EditorState } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import {
  FLOW_ERROR_TEXT, scanFlowBlocks, type FlowFenceBlock,
} from '../flow/model'
import type { EditorHooks } from './setup'

interface FlowWriteTarget {
  from: number
  blockIndex: number
  blockCount: number
  originalRaw: string
  expectedRaw: string
  editorDoc: EditorView['state']['doc']
  docId: string | undefined
  markdown: string
  initialMarkdown: string
  conflict: boolean
}

let activeModal: { close: () => Promise<void> } | null = null
let opening = false
const disposers = new WeakMap<HTMLElement, () => void>()

/** Locates the originally opened block by ordinal + unchanged expected snapshot. */
function locateFlowBlock(text: string, target: FlowWriteTarget): FlowFenceBlock | null {
  const blocks = scanFlowBlocks(text)
  if (blocks.length !== target.blockCount) return null
  const block = blocks[target.blockIndex]
  if (!block || block.raw !== target.expectedRaw) return null
  return block
}

function writeFlowSource(view: EditorView, target: FlowWriteTarget, hooks: { current: EditorHooks }, canonical: string): boolean {
  const insert = canonical.endsWith('\n') ? canonical : canonical + '\n'
  const sameDocId = !target.docId || hooks.current.docId === target.docId
  if (sameDocId) {
    const currentText = view.state.doc.toString()
    const block = locateFlowBlock(currentText, target)
    if (!block) {
      target.conflict = true
      target.markdown = currentText
      target.editorDoc = view.state.doc
      return false
    }
    if (currentText.slice(block.contentFrom, block.contentTo) !== insert) {
      view.dispatch({
        changes: { from: block.contentFrom, to: block.contentTo, insert },
        userEvent: 'input',
        scrollIntoView: false,
      })
    }
    target.conflict = false
    target.editorDoc = view.state.doc
    target.markdown = view.state.doc.toString()
    target.expectedRaw = insert
    target.from = block.from
    return true
  }
  const block = locateFlowBlock(target.markdown, target)
  if (!block) {
    target.conflict = true
    return false
  }
  target.markdown = target.markdown.slice(0, block.contentFrom) + insert + target.markdown.slice(block.contentTo)
  target.expectedRaw = insert
  target.from = block.from
  return true
}

function openFlowModal(view: EditorView, block: FlowFenceBlock, hooks: { current: EditorHooks }, source: string) {
  if (opening || activeModal) return
  opening = true
  const opened = { ...hooks.current }
  const initialMarkdown = view.state.doc.toString()
  const initialBlocks = scanFlowBlocks(initialMarkdown)
  const blockIndex = initialBlocks.findIndex((item) => item.from === block.from)
  const target: FlowWriteTarget = {
    from: block.from, blockIndex, blockCount: initialBlocks.length,
    originalRaw: block.raw, expectedRaw: block.raw, editorDoc: view.state.doc,
    docId: opened.docId, markdown: initialMarkdown, initialMarkdown, conflict: false,
  }
  import('../flow/FlowEditorModal').then(({ mountFlowEditor }) => {
    opening = false
    if (!view.dom.isConnected) return
    const handle = mountFlowEditor({
      source,
      onSave: async () => {
        const sameDocId = !target.docId || hooks.current.docId === target.docId
        if (sameDocId) {
          await hooks.current.onSave()
          return
        }
        if (!target.conflict && target.markdown !== target.initialMarkdown && opened.saveDocument) {
          await opened.saveDocument(target.markdown)
        } else {
          await opened.onSave()
        }
      },
      writeSource: (canonical) => writeFlowSource(view, target, hooks, canonical),
      toast: (message) => hooks.current.toast?.(message),
      onClosed: () => {
        activeModal = null
        requestAnimationFrame(() => {
          document.querySelector<HTMLElement>('[data-flow-edit]')?.focus()
        })
      },
    })
    activeModal = handle
  }).catch(() => {
    opening = false
    hooks.current.toast?.('流程图编辑器加载失败，请稍后重试')
  })
}

class FlowFenceWidget extends WidgetType {
  readonly raw: string
  readonly from: number
  readonly hooks: { current: EditorHooks }

  constructor(raw: string, from: number, hooks: { current: EditorHooks }) {
    super()
    this.raw = raw
    this.from = from
    this.hooks = hooks
  }

  eq(other: FlowFenceWidget) {
    return other.raw === this.raw && other.from === this.from
  }

  toDOM(view: EditorView) {
      const mount = document.createElement('div')
    mount.className = 'flow-widget-mount'
    const loading = document.createElement('div')
    loading.className = 'flow-preview-loading'
    loading.textContent = '正在加载流程图…'
    mount.appendChild(loading)
    let disposed = false
    let unmount: (() => void) | null = null
    const dispose = () => {
      disposed = true
      const stop = unmount
      unmount = null
      if (stop) {
        try { stop() } catch { /* widget already removed */ }
      }
    }
    disposers.set(mount, dispose)
    const source = this.raw
    const hooks = this.hooks
    const openSource = () => {
      const block = scanFlowBlocks(view.state.doc.toString()).find((item) => item.from === this.from)
      if (!block) return
      view.dispatch({ selection: EditorSelection.cursor(Math.min(block.contentFrom, view.state.doc.length)), scrollIntoView: true })
      view.focus()
    }
    const openModal = () => {
      const doc = view.state.doc.toString()
      const block = scanFlowBlocks(doc).find((item) => item.from === this.from)
      if (!block) return
      openFlowModal(view, block, hooks, source)
    }
    const localFallback = () => {
      if (disposed) return
      mount.textContent = ''
      const fallback = document.createElement('div')
      fallback.className = 'flow-fallback'
      const pre = document.createElement('pre')
      pre.setAttribute('data-flow-fallback', '')
      pre.textContent = source
      const status = document.createElement('p')
      status.setAttribute('role', 'status')
      status.setAttribute('data-flow-error', '')
      status.textContent = FLOW_ERROR_TEXT
      fallback.append(pre, status)
      mount.appendChild(fallback)
    }
    import('../flow/FlowPreview').then(({ mountFlowPreview }) => {
      if (disposed) return
      mount.textContent = ''
      unmount = mountFlowPreview(mount, { source, onEdit: openModal, onEditSource: openSource })
    }).catch(() => {
      localFallback()
    })
    return mount
  }

  destroy(dom: HTMLElement) {
    disposers.get(dom)?.()
    disposers.delete(dom)
  }

  ignoreEvent() {
    return true
  }
}

function buildDecorations(state: EditorState, hooks: { current: EditorHooks }) {
  const text = state.doc.toString()
  const blocks = scanFlowBlocks(text)
  const ranges = blocks.map((block) => {
    const active = state.selection.ranges.some((range) => range.from < block.to && range.to > block.from)
    if (active) return null
    const widget = new FlowFenceWidget(block.raw, block.from, hooks)
    return Decoration.replace({ widget, block: true }).range(block.from, block.to)
  }).filter(Boolean) as ReturnType<Decoration['range']>[]
  return Decoration.set(ranges, true)
}

export function flowField(hooks: { current: EditorHooks }) {
  return StateField.define<DecorationSet>({
    create(state) { return buildDecorations(state, hooks) },
    update(decorations, tr) {
      return tr.docChanged || tr.selection ? buildDecorations(tr.state, hooks) : decorations
    },
    provide: (field) => EditorView.decorations.from(field),
  })
}

export async function flushActiveFlowEditor() {
  if (activeModal) await activeModal.close()
}

export const closeActiveFlowEditor = flushActiveFlowEditor
