import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { TextLayer, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist'
import type { Excerpt, Rect, Unit } from '../../api/v3_reader'
import { blockSpan, utf16Span } from '../article/highlight'
import { selection, type ReaderProps } from '../shared'
import { backing, displayed, indexText, normalized } from './coordinates'
import { clip } from './clip'

export type PageView = ReturnType<PDFPageProxy['getViewport']>
type Read = (range: Range) => Excerpt | undefined
type Props = Pick<ReaderProps, 'source' | 'annotations' | 'target' | 'select'> & {
  pdf: PDFDocumentProxy
  unit: Unit
  page: number
  width: number
  paintWidth: number
  boxing: boolean
  rotation: number
  inkActive: boolean
  onView: (page: number, view: PageView) => void
  measure: (page: number, ratio: number) => void
  readers: Map<number, Read>
  reveal: (target: NonNullable<ReaderProps['target']>, node: HTMLElement) => void
  fail: (error: string) => void
  onBoxStart?: () => void
}

// A cancelled page keeps its slot until PDF.js acknowledges cancellation.
let running = 0
const queue = new Set<() => void>()
function schedule(render: () => Promise<void>) {
  const start = () => {
    queue.delete(start)
    running++
    void render().finally(() => {
      running--
      queue.values().next().value?.()
    })
  }
  if (running < 2) start()
  else queue.add(start)
  return () => queue.delete(start)
}

function readRange(range: Range, layer: TextLayer, view: PageView, page: DOMRect,
  { text, starts }: ReturnType<typeof indexText>) {
  let first = -1, last = 0
  const rects: Rect[] = []
  layer.textDivs.forEach((span, i) => {
    if (!span.firstChild || !span.isConnected) return
    const hit = blockSpan(range, span, span.textContent!)
    if (!hit) return
    const part = document.createRange()
    part.setStart(span.firstChild, hit.from)
    part.setEnd(span.firstChild, hit.to)
    if (first < 0) first = starts[i] + hit.from
    last = starts[i] + hit.to
    for (const rect of part.getClientRects()) {
      const r = normalized(view, page, rect)
      if (r[2] && r[3]) rects.push(r)
    }
  })
  if (first < 0 || !rects.length) return
  return { ...utf16Span(text, first, last), rects }
}

function highlight([x, y, w, h]: Rect) {
  return { left: x, top: y, width: w, height: h }
}

export function PdfPage({ pdf, unit, source, page, width, paintWidth, boxing, rotation, inkActive,
  onView, measure, readers, fail, select, annotations, target, reveal, onBoxStart }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const textLayer = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number; id: number } | null>(null)
  const [box, setBox] = useState<Rect>()
  const [view, setView] = useState<PageView>()
  const [failure, setFailure] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const goal = target?.locator
  const focus = useRef<HTMLSpanElement>(null)
  useEffect(() => { if (!boxing) { drag.current = null; setBox(undefined) } }, [boxing])

  useLayoutEffect(() => {
    const c = canvas.current!, layer = textLayer.current!
    let cancelled = false
    let render: ReturnType<PDFPageProxy['render']> | undefined
    let text: TextLayer | undefined
    let proxy: PDFPageProxy | undefined
    setView(undefined)
    setFailure(false)
    const dequeue = schedule(async () => {
      try {
        proxy = await pdf.getPage(page)
        if (cancelled) return
        const totalRotation = ((proxy.rotate ?? 0) + rotation) % 360
        const base = proxy.getViewport({ scale: 1, rotation: totalRotation })
        const viewport = proxy.getViewport({ scale: paintWidth / base.width, rotation: totalRotation })
        measure(page, viewport.height / viewport.width)
        const pixels = backing(viewport.width, viewport.height, devicePixelRatio)
        c.width = pixels.width
        c.height = pixels.height
        layer.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit))
        const transform = [c.width / viewport.width, 0, 0, c.height / viewport.height, 0, 0]
        render = proxy.render({ canvas: c, viewport, transform })
        const [, content] = await Promise.all([render.promise, proxy.getTextContent()])
        if (cancelled) return
        const index = indexText(content.items)
        const tl = text = new TextLayer({ textContentSource: content, container: layer, viewport })
        await tl.render()
        if (cancelled) return
        readers.set(page, range => {
          if (!range.intersectsNode(layer)) return
          const hit = readRange(range, tl, viewport, c.getBoundingClientRect(), index)
          if (!hit) return
          const { from, to, rects, quote } = hit
          return selection(source, unit.node_id, { type: 'pdf', page, from, to, rects }, quote)
        })
        setView(viewport)
        onView(page, viewport)
      } catch {
        render?.cancel()
        if (!cancelled) setFailure(true)
      }
    })
    return () => {
      cancelled = true
      dequeue()
      readers.delete(page)
      render?.cancel()
      text?.cancel()
      layer.replaceChildren()
      c.width = c.height = 0
      proxy?.cleanup()
    }
  }, [pdf, page, paintWidth, rotation, measure, readers, source, unit, attempt, onView])

  useLayoutEffect(() => {
    if (!view || !target || goal?.type !== 'pdf' || goal.page !== page) return
    const id = requestAnimationFrame(() => { if (focus.current) reveal(target, focus.current) })
    return () => cancelAnimationFrame(id)
  }, [goal, page, view, target, reveal])

  function bounds(e: PointerEvent<HTMLDivElement>): Rect {
    const { left, top, width, height } = e.currentTarget.getBoundingClientRect()
    const start = drag.current!
    const x = Math.min(width, Math.max(0, e.clientX - left))
    const y = Math.min(height, Math.max(0, e.clientY - top))
    return [Math.min(x, start.x), Math.min(y, start.y), Math.abs(x - start.x), Math.abs(y - start.y)]
  }

  function finish(e: PointerEvent<HTMLDivElement>) {
    if (!view || drag.current?.id !== e.pointerId) return
    const [x, y, w, h] = bounds(e)
    drag.current = null
    setBox(undefined)
    if (w < 4 || h < 4) return
    const c = canvas.current!
    const area = c.getBoundingClientRect()
    const region = new DOMRect(area.left + x, area.top + y, w, h)
    const rect = normalized(view, area, region)
    void clip(c, region).then(image =>
      select([selection(source, unit.node_id, { type: 'pdf', page, rects: [rect] }, '', image)])
    ).catch(error => fail(error.message))
  }

  const marks = annotations.flatMap(a => a.anchor.type === 'pdf' && a.anchor.page === page ? a.anchor.rects ?? [] : [])
  const current = goal?.type === 'pdf' && goal.page === page ? goal.rects ?? [] : []
  return <div className="pdf-page" data-page={page} aria-label={'第 ' + page + ' 页'} aria-busy={!view && !failure}>
    <div className={'pdf-layers' + (inkActive ? ' is-inking' : '')}
      style={{ width: paintWidth, height: view?.height, transform: 'scale(' + width / paintWidth + ')' }}>
      <canvas ref={canvas} />
      <div ref={textLayer} className="textLayer" />
      {view && marks.map((r, i) => <span key={i} className="pdf-mark" style={highlight(displayed(view, r))} />)}
      {view && current.map((r, i) => <span ref={i === 0 ? focus : null} key={i} className="pdf-mark is-target"
        style={highlight(displayed(view, r))} />)}
    </div>
    {failure && <button className="pdf-error" onClick={() => setAttempt(n => n + 1)}>第 {page} 页载入失败，点此重试</button>}
    {boxing && view && <div className="pdf-box" onPointerDown={e => {
      if (!e.isPrimary || e.button !== 0) return
      onBoxStart?.()
      const b = e.currentTarget.getBoundingClientRect()
      e.currentTarget.setPointerCapture(e.pointerId)
      drag.current = { id: e.pointerId, x: e.clientX - b.left, y: e.clientY - b.top }
    }} onPointerMove={e => drag.current?.id === e.pointerId && setBox(bounds(e))}
      onPointerUp={finish} onPointerCancel={() => { drag.current = null; setBox(undefined) }}>
      {box && <span style={highlight(box)} />}
    </div>}
  </div>
}
