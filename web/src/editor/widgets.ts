import { StateEffect } from '@codemirror/state'
import { EditorView, WidgetType } from '@codemirror/view'
import { katexReady, loadKatex, renderMath } from './math'

/** Dispatched once KaTeX arrives so math widgets re-render from source. */
export const mathLoaded = StateEffect.define<null>()

export class MathWidget extends WidgetType {
  readonly src: string
  readonly display: boolean
  readonly from: number
  readonly ready = katexReady()
  constructor(src: string, display: boolean, from: number) {
    super()
    this.src = src
    this.display = display
    this.from = from
  }
  eq(other: MathWidget) {
    return other.src === this.src && other.display === this.display && other.ready === this.ready && other.from === this.from
  }
  toDOM(view: EditorView) {
    const el = document.createElement(this.display ? 'div' : 'span')
    el.className = this.display ? 'cm-math cm-math-block' : 'cm-math cm-math-inline'
    const error = renderMath(el, this.src, this.display)
    if (error) {
      el.classList.add('is-error')
      el.title = `公式有误，点击修改：${error}`
    }
    if (!this.ready) {
      el.classList.add('is-pending')
      void loadKatex().then(() => view.dispatch({ effects: mathLoaded.of(null) }), () => {})
    }
    // Clicking a rendered formula moves the caret into its source for editing.
    el.addEventListener('mousedown', (e) => {
      e.preventDefault()
      view.dispatch({ selection: { anchor: this.from + (this.display ? 2 : 1) } })
      view.focus()
    })
    return el
  }
  ignoreEvent() {
    return true
  }
}

export class CopyWidget extends WidgetType {
  readonly from: number
  readonly to: number
  readonly lang: string
  constructor(from: number, to: number, lang: string) {
    super()
    this.from = from
    this.to = to
    this.lang = lang
  }
  eq(other: CopyWidget) {
    return other.from === this.from && other.to === this.to && other.lang === this.lang
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span')
    wrap.className = 'cm-code-tools'
    if (this.lang) {
      const tag = document.createElement('span')
      tag.className = 'cm-code-lang'
      tag.textContent = this.lang
      wrap.append(tag)
    }
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'cm-code-copy'
    btn.textContent = '复制'
    btn.setAttribute('aria-label', '复制代码')
    btn.addEventListener('mousedown', (e) => e.preventDefault())
    btn.addEventListener('click', () => {
      const text = view.state.doc.sliceString(this.from, this.to)
      navigator.clipboard?.writeText(text).then(
        () => {
          btn.textContent = '已复制'
          window.setTimeout(() => (btn.textContent = '复制'), 1200)
        },
        () => (btn.textContent = '复制失败'),
      )
    })
    wrap.append(btn)
    return wrap
  }
  ignoreEvent() {
    return true
  }
}

export class CheckboxWidget extends WidgetType {
  readonly checked: boolean
  readonly at: number
  constructor(checked: boolean, at: number) {
    super()
    this.checked = checked
    this.at = at
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked && other.at === this.at
  }
  toDOM(view: EditorView) {
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.className = 'cm-task'
    box.checked = this.checked
    box.setAttribute('aria-label', this.checked ? '标记为未完成' : '标记为完成')
    box.addEventListener('mousedown', (e) => e.preventDefault())
    box.addEventListener('click', (e) => {
      e.preventDefault()
      // `at` points at the character inside `[ ]`.
      view.dispatch({ changes: { from: this.at, to: this.at + 1, insert: this.checked ? ' ' : 'x' }, userEvent: 'input.task' })
    })
    return box
  }
  ignoreEvent() {
    return true
  }
}

export class BulletWidget extends WidgetType {
  eq() {
    return true
  }
  toDOM() {
    const dot = document.createElement('span')
    dot.className = 'cm-bullet'
    dot.textContent = '•'
    return dot
  }
}
