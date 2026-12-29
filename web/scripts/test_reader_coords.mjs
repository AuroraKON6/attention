import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { history, undo, redo } from '@codemirror/commands'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { normalized, displayed, backing, indexText } from '../src/reader/pdf/coordinates.ts'
import { cropBounds } from '../src/reader/pdf/clip.ts'
import { utf16Span, runs } from '../src/reader/article/highlight.ts'
import { CursorMap, parseCitation } from '../src/editor/citation.ts'

function fixture() {
  const body = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 700 900] /CropBox [21 32 621 832] /Resources <<>> >>',
  ]
  let data = '%PDF-1.7\n', refs = 'xref\n0 4\n0000000000 65535 f \n'
  body.forEach((obj, i) => {
    refs += String(data.length).padStart(10, '0') + ' 00000 n \n'
    data += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n'
  })
  return new TextEncoder().encode(data + refs + 'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + data.length + '\n%%EOF\n')
}

const loading = getDocument({ data: fixture() })
const doc = await loading.promise
const page = await doc.getPage(1)
const near = (a, b) => a.forEach((value, i) => assert.ok(Math.abs(value - b[i]) < 1e-7, value + ' vs ' + b[i]))
for (const rotation of [0, 90, 180, 270]) {
  for (const scale of [0.75, 2]) {
    test('PDF.js cropped page, rotation ' + rotation + ', scale ' + scale, () => {
      const view = page.getViewport({ rotation, scale })
      const viewport = { left: -70, top: 153.5, width: 2 * view.width, height: 2 * view.height }
      const box = { left: 25, top: 283.5, width: 130.75, height: 70 }
      const rect = normalized(view, viewport, box)
      near(displayed(view, rect), [47.5, 65, 65.375, 35])
      near(normalized(view, viewport, viewport), [0, 0, 1, 1])
      if (rotation === 90) near(displayed(view, [0, 0, .1, .2]), [640 * scale, 0, 160 * scale, 60 * scale])
      if (rotation === 0) near(displayed(view, [.25, .1, .25, .5]), [150 * scale, 80 * scale, 150 * scale, 400 * scale])
    })
  }
}
test.after(() => loading.destroy())

test('DPR ceiling and eight megapixel canvas cap', () => {
  assert.deepEqual(backing(500, 750, 4), { width: 1000, height: 1500 })
  const { width, height } = backing(4000, 5900, 3)
  assert.ok(width * height <= 8e6 && width * height > 7.99e6)
})
test('crop uses actual backing-store scales, rejects the whole page', () => {
  const c = { width: 1200, height: 1400 }
  const p = { width: 400, height: 700, top: 50, left: 10 }
  assert.deepEqual(cropBounds(c, p, { left: 110, top: 20, width: 96, height: 90 }), { x: 300, y: 0, w: 288, h: 120 })
  assert.throws(() => cropBounds(c, p, p))
})
test('PDF index preserves item order, LF and UTF-16 positions including blank runs', () => {
  const r = indexText([{ str: ' 🚀', hasEOL: true }, { type: 'endMarkedContent' }, { str: '', hasEOL: true }, { str: '粒子 ', hasEOL: false }])
  assert.deepEqual(r, { text: ' 🚀\n\n粒子 ', starts: [0, 4, 5] })
})
test('a split surrogate pair expands outwards at both ends', () => {
  assert.deepEqual(utf16Span('文🚀章🚀', 2, 5), { from: 1, to: 6, quote: '🚀章🚀' })
})
test('overlapping paragraph marks never duplicate characters or change offsets', () => {
  const text = '文🚀章与公式'
  const parts = runs(text, [{ from: 0, to: 4 }, { from: 1, to: 5, active: true }])
  assert.equal(parts.map(r => r.text).join(''), text)
  assert.equal(parts.filter(r => r.active).map(r => r.text).join(''), '🚀章与')
})
test('only canonical internal citations are clickable', () => {
  assert.deepEqual(parseCitation('lumina://annotation/ann_2/image'), { id: 'ann_2', image: true })
  assert.deepEqual(parseCitation('lumina://annotation/a-1'), { id: 'a-1', image: false })
  for (const suffix of ['/../evil', '?token=fake', '%2F', '/image/x']) assert.equal(parseCitation('lumina://annotation/a' + suffix), null)
})
function editor() {
  const map = new CursorMap()
  const view = {
    state: EditorState.create({ doc: '先看之后', selection: { anchor: 2 }, extensions: [history()] }),
    dispatch(tr) {
      const transaction = tr.startState ? tr : view.state.update(tr)
      map.map(transaction.changes)
      view.state = transaction.state
    },
  }
  return { map, view }
}
test('CM6 maps through edits before and at the caret, one transaction undoes the batch', () => {
  const { map, view } = editor()
  const pending = map.reserve(view)
  view.dispatch({ changes: { from: 0, insert: '🚀' }, userEvent: 'input.type' })
  view.dispatch({ changes: { from: 4, insert: '此处' }, selection: { anchor: 0 }, userEvent: 'input.type' })
  assert.equal(pending.commit('摘录一\n摘录二'), true)
  assert.equal(pending.commit('重复'), false)
  assert.equal(view.state.doc.toString(), '🚀先看此处\n摘录一\n摘录二\n之后')
  assert.equal(undo(view), true)
  assert.equal(view.state.doc.toString(), '🚀先看此处之后')
  assert.equal(redo(view), true)
  assert.equal(view.state.doc.toString(), '🚀先看此处\n摘录一\n摘录二\n之后')
})
test('note switches and IME composition invalidate insertion, without editing another note', () => {
  const { map, view } = editor()
  const pending = map.reserve(view)
  map.clear()
  assert.equal(pending.commit('旧摘录'), false)
  view.composing = true
  assert.equal(map.reserve(view).commit('新摘录'), false)
  assert.equal(view.state.doc.toString(), '先看之后')
})
