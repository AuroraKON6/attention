import { isolateHistory } from '@codemirror/commands'
import type { ChangeDesc, Text } from '@codemirror/state'
import { EditorView, WidgetType } from '@codemirror/view'
import { closeImageLightbox, openImageLightbox } from './lightbox.ts'

export function parseCitation(url: string) {
  const match = /^lumina:\/\/annotation\/([a-zA-Z0-9_-]+)(\/image)?$/.exec(url)
  return match ? { id: match[1], image: Boolean(match[2]) } : null
}

export class CitationWidget extends WidgetType {
  readonly id: string
  readonly image: boolean
  readonly label: string
  constructor(id: string, image: boolean, label: string) {
    super()
    this.id = id
    this.image = image
    this.label = label
  }
  eq(other: CitationWidget) {
    return this.id === other.id && this.image === other.image && this.label === other.label
  }
  toDOM(view: EditorView) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = this.image ? 'citation-thumb' : 'citation-card'
    button.dataset.annotation = this.id
    button.textContent = this.label || '查看出处'
    button.title = this.image ? '点击放大查看裁图' : '回到原文'
    button.onmousedown = e => e.preventDefault()
    button.onclick = async () => {
      if (this.image) {
        const img = button.querySelector('img')
        if (img) { openImageLightbox(img.src, img.alt || this.label || '原文裁图'); return }
      }
      const { openLocator } = await import('../reader/shared')
      try {
        const hash = location.hash
        const doc = new URLSearchParams(hash.split('?')[1]).get('doc')
        await openLocator(this.id, doc, () => button.isConnected && location.hash === hash)
      } catch {
        button.title = '出处暂不可用，请检查权限或重试'
        if (!button.querySelector('img')) button.textContent = this.label + ' · 出处不可用'
      }
    }
    void import('../api/v3_reader').then(async ({ reader }) => {
      if (!button.isConnected) return
      if (this.image) {
        const blob = await reader.image(this.id)
        if (!button.isConnected) return
        const img = document.createElement('img')
        img.alt = this.label || '原文裁图'
        img.onload = () => view.requestMeasure()
        img.src = URL.createObjectURL(blob)
        button.dataset.blob = img.src
        button.replaceChildren(img)
      } else {
        const a = await reader.annotation(this.id)
        if (!button.isConnected) return
        const source = await reader.detail(a.source_id)
        if (!button.isConnected) return
        const title = document.createElement('strong')
        title.textContent = source.title
        button.prepend(title)
        button.title = a.quote || '回到原文'
        view.requestMeasure()
      }
    }).catch(() => {
      button.title = this.image ? '裁图暂不可用' : '原文暂不可用'
      if (this.image) button.textContent = button.title
    })
    return button
  }
  destroy(dom: HTMLElement) {
    if (dom.dataset.blob) {
      closeImageLightbox(dom.dataset.blob)
      URL.revokeObjectURL(dom.dataset.blob)
    }
  }
}

export type Insertion = { commit(markdown: string): boolean; cancel(): void }

export function citationTransaction(doc: Text, at: number, markdown: string) {
  const prefix = at && doc.lineAt(at).from !== at ? '\n' : ''
  const insert = prefix + markdown + '\n'
  return {
    changes: { from: at, insert },
    selection: { anchor: at + insert.length },
    annotations: isolateHistory.of('full'),
    userEvent: 'input.citation',
    scrollIntoView: true,
  }
}

/** A reservation belongs to a specific editor state lineage, even across async uploads. */
export class CursorMap {
  private positions = new Map<symbol, number>()
  map(changes: ChangeDesc) {
    for (const [key, at] of this.positions) this.positions.set(key, changes.mapPos(at, 1))
  }
  clear() {
    this.positions.clear()
  }
  reserve(view: EditorView): Insertion {
    const key = Symbol()
    this.positions.set(key, view.state.selection.main.head)
    const cancel = () => this.positions.delete(key)
    return {
      cancel,
      commit: (markdown) => {
        const at = this.positions.get(key)
        cancel()
        if (at == null || view.composing || !view.state.facet(EditorView.editable)) return false
        view.dispatch(citationTransaction(view.state.doc, at, markdown))
        return true
      },
    }
  }
}
