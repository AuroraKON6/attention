import { isolateHistory } from '@codemirror/commands'
import type { StateEffect } from '@codemirror/state'
import { EditorView, WidgetType } from '@codemirror/view'
import type { GlossMode } from '../api/v3_icap'
import { syncRich } from '../lib/richText'
import type { Gloss } from './glossField'
import type { Recall } from './recallVeil'
import '../styles/rich.css'

export type NoteTarget = { id: string; toast: (message: string) => void }
export const singleLine = (text: string) => text.replace(/[\r\n]+/g, ' ').trim()
export const quote = (text: string) => text.trim().replace(/\r\n?/g, '\n').replace(/^/gm, '> ')

export function keep(view: EditorView, anchor: number, markdown: string, remove: StateEffect<unknown>) {
  if (view.composing || !view.state.facet(EditorView.editable)) return
  const doc = view.state.doc
  const at = doc.lineAt(anchor).to
  const suffix = at < doc.length && doc.lineAt(at + 1).length ? '\n' : ''
  view.dispatch({
    changes: { from: at, insert: '\n\n' + markdown + suffix },
    selection: { anchor: at }, effects: remove, annotations: isolateHistory.of('full'), userEvent: 'input.icap',
  })
  view.focus()
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = '') {
  const node = document.createElement(tag)
  node.className = cls
  if (text) node.textContent = text
  return node
}

function button(label: string, action: () => void, disabled = false, cls = '') {
  const node = element('button', cls, label)
  node.type = 'button'
  node.disabled = disabled
  node.onclick = action
  return node
}

const modes: [GlossMode, string][] = [
  ['simpler', '更通俗'], ['deeper', '更深一层'], ['example', '举个例子'], ['compare', '对比一下'],
]
const glossRev = new WeakMap<HTMLElement, string>()

function revision(value: Gloss) {
  return [value.loading, value.loadingMode ?? '', value.partial ?? '', value.error ?? '', value.speaking ? '1' : '0',
    value.layers.map(layer => layer.mode + '\0' + layer.text).join('\n'), value.term].join('\n')
}

export class GlossWidget extends WidgetType {
  constructor(readonly value: Gloss) { super() }
  eq(other: GlossWidget) { return this.value === other.value }
  get estimatedHeight() { return 144 }

  toDOM(view: EditorView) {
    const dom = element('section', 'icap icap-gloss')
    dom.dataset.id = this.value.id
    this.render(dom, () => view.requestMeasure())
    glossRev.set(dom, revision(this.value))
    return dom
  }

  updateDOM(dom: HTMLElement, view: EditorView) {
    if (dom.dataset.id !== this.value.id) return false
    const measure = () => view.requestMeasure()
    const live = dom.querySelector('.icap-layer[data-streaming] .rich-text')
    if (this.value.loading && live instanceof HTMLElement) {
      syncRich(live, this.value.partial ?? '', measure)
      return true
    }
    const rev = revision(this.value)
    if (glossRev.get(dom) === rev) return true
    this.render(dom, measure)
    glossRev.set(dom, rev)
    return true
  }

  private render(dom: HTMLElement, measure: () => void) {
    const { term, layers, loading, loadingMode, partial, error, actions, speaking } = this.value
    dom.setAttribute('aria-busy', String(loading))
    const titlebar = element('div', 'icap-titlebar')
    const head = element('div', 'icap-title', '解释 · ' + singleLine(term))
    head.title = term
    titlebar.append(head)
    if (loading) titlebar.append(element('span', 'icap-pulse'))
    dom.replaceChildren(titlebar)
    const put = (label: string, text: string, streaming = false) => {
      const body = element('p', 'icap-layer')
      if (streaming) body.dataset.streaming = '1'
      if (label) body.append(element('span', 'icap-label', label))
      const rich = element('span', 'rich-text')
      body.append(rich)
      syncRich(rich, text, measure)
      dom.append(body)
    }
    for (const item of layers) put(item.label, item.text)
    if (loading) put(modes.find(([mode]) => mode === loadingMode)?.[1] ?? '', partial ?? '', true)
    if (error) dom.append(element('p', 'icap-error', error))
    const bar = element('div', 'icap-actions')
    if (error && !loading) bar.append(button('重试', () => actions.ask(loadingMode ?? 'explain')))
    if (layers.length) {
      for (const [mode, label] of modes) {
        const item = button(label, () => actions.ask(mode), loading)
        if (mode === 'compare') item.title = '自动选择最容易混淆的相邻概念'
        bar.append(item)
      }
      const play = button(speaking ? '停止朗读' : '朗读', () => actions.read(), loading || !actions.ttsEnabled, 'icap-speech')
      play.title = actions.ttsEnabled ? '云端朗读消耗 1 次 AI 额度，浏览器朗读免费' : 'TTS 语音朗读已在「设置 → 聊天与语音」中关闭'
      bar.append(play, button('保留进笔记', () => actions.keep(), loading, 'icap-primary'))
    }
    bar.append(button('关闭', () => actions.close()))
    dom.append(bar)
  }
}

export class RecallWidget extends WidgetType {
  constructor(readonly value: Recall) { super() }
  eq(other: RecallWidget) { return this.value === other.value }
  get estimatedHeight() { return 224 }

  toDOM(view: EditorView) {
    const { session } = this.value
    const dom = element('section', 'icap icap-recall')
    const input = element('textarea', 'icap-draft')
    input.placeholder = '合上原文，用自己的话写下你记得的条件和推理…'
    input.setAttribute('aria-label', '我的复述')
    input.rows = 4
    input.value = session.draft
    input.oninput = () => session.edit(input.value)
    let composing = false
    input.addEventListener('compositionstart', () => { composing = true })
    input.addEventListener('compositionend', () => { composing = false })
    input.onkeydown = e => {
      e.stopPropagation()
      if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.isComposing || composing || e.keyCode === 229) return
      e.preventDefault()
      void session.submit()
    }
    dom.append(element('div', 'icap-head'), input, element('div', 'icap-feedback'),
      this.columns(session), element('div', 'icap-actions'))
    this.render(dom, () => view.requestMeasure())
    return dom
  }

  // V14-10 three-column confirmation: 原文 / 我的尝试 / 待确认卡背. The card back is a
  // persistent contenteditable (not a second textarea) defaulting to the original section;
  // editing it stays in the session and never re-renders, so the caret is preserved.
  private columns(session: Recall['session']) {
    const wrap = element('div', 'icap-recall-columns')
    wrap.hidden = true
    wrap.style.cssText = 'display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:8px'
    const bodyStyle = 'white-space:pre-wrap;word-break:break-word;max-height:160px;overflow:auto;font-size:13px;line-height:1.6'
    const cell = (label: string, cls: string) => {
      const col = element('div', 'icap-col')
      const head = element('span', 'icap-col-label', label)
      head.style.cssText = 'display:block;font-weight:600;font-size:12px;margin-bottom:4px'
      const body = element('div', 'icap-col-body ' + cls)
      body.style.cssText = bodyStyle
      col.append(head, body)
      wrap.append(col)
      return body
    }
    cell('原文', 'icap-recall-original')
    cell('我的尝试', 'icap-recall-attempt')
    const back = cell('待确认卡背', 'icap-recall-cardback')
    back.contentEditable = 'true'
    back.setAttribute('role', 'textbox')
    back.setAttribute('aria-multiline', 'true')
    back.setAttribute('aria-label', '待确认卡背')
    back.style.cssText += ';border:1px solid rgba(128,128,128,.45);border-radius:6px;padding:6px;min-height:60px'
    back.oninput = () => session.editCard(back.textContent ?? '')
    return wrap
  }

  updateDOM(dom: HTMLElement, view: EditorView, previous: this) {
    if (this.value.session !== previous.value.session) return false
    this.render(dom, () => view.requestMeasure())
    return true
  }

  private render(dom: HTMLElement, measure: () => void) {
    const { session, peek, grade, busy, enrolled, error } = this.value
    const head = dom.querySelector('.icap-head')!
    head.replaceChildren(element('span', 'icap-title', '遮罩盲写复述 · ' + session.topic),
      button(peek ? '遮住原文' : '偷看原文', () => session.toggle()), button('退出', () => session.close()))
    const result = dom.querySelector('.icap-feedback')!
    result.setAttribute('aria-live', 'polite')
    result.replaceChildren()
    if (grade) {
      result.append(element('span', 'icap-verdict ' + grade.verdict, grade.glyph + ' ' + grade.label))
      const feedback = element('div', 'rich-text')
      result.append(feedback)
      syncRich(feedback, grade.feedback, measure)
      if (grade.follow_up) {
        const follow = element('p', 'icap-follow rich-text')
        result.append(follow)
        syncRich(follow, grade.follow_up, measure)
      }
    }
    if (error) result.append(element('p', 'icap-error', error))
    const columns = dom.querySelector<HTMLElement>('.icap-recall-columns')!
    columns.hidden = !grade
    if (grade) {
      dom.querySelector('.icap-recall-original')!.textContent = session.reference
      dom.querySelector('.icap-recall-attempt')!.textContent = session.draft
      const back = dom.querySelector<HTMLElement>('.icap-recall-cardback')!
      if (document.activeElement !== back && back.textContent !== session.cardBack) back.textContent = session.cardBack
    }
    const bar = dom.querySelector('.icap-actions')!
    const label = busy === 'check' ? '点评中…' : session.attempted ? '重新点评' : '提交点评'
    bar.replaceChildren(button(label, () => session.submit(), !!busy, grade ? '' : 'icap-primary'))
    if (grade) {
      bar.append(button('留存进笔记', () => session.keep(), !!busy, 'icap-primary'),
        button(enrolled ? '已加入复习' : busy === 'enroll' ? '加入中…' : '加入复习', () => session.enroll(), enrolled || !!busy))
    }
  }
}
