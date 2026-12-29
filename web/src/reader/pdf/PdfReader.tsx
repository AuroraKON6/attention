import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getDocument, GlobalWorkerOptions, PasswordException, type PDFDocumentProxy } from 'pdfjs-dist'
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { Minus, PenLine, Plus, RotateCw, Scan } from 'lucide-react'
import { Button } from '../../components/ui'
import { useEscape } from '../../lib/shortcuts'
import { reader, type Excerpt } from '../../api/v3_reader'
import { useApp } from '../../state/app'
import { InkCanvas, InkToolbar, useInkTools, type InkController } from '../InkCanvas'
import type { InkMapper } from '../ink'
import { useSelection, type ReaderProps } from '../shared'
import { displayed, indexText, normalized } from './coordinates'
import { PdfPage, type PageView } from './PdfPage'

GlobalWorkerOptions.workerSrc = worker

// Vite rewrites each binary URL. Never hand PDF data control over the fetch origin.
const assets = import.meta.glob<string>(
  '/node_modules/pdfjs-dist/{cmaps/*.bcmap,standard_fonts/*.{pfb,ttf},wasm/{jbig2,openjpeg,qcms_bg}.wasm}',
  { query: '?url&no-inline', import: 'default', eager: true },
)
class BinaryDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const dir = kind === 'cMapUrl' ? 'cmaps' : kind === 'standardFontDataUrl' ? 'standard_fonts' : 'wasm'
    const url = assets['/node_modules/pdfjs-dist/' + dir + '/' + filename]
    if (!url) throw Error('PDF 字体或解码器不可用')
    return new Uint8Array(await (await fetch(url)).arrayBuffer())
  }
}
const options = { BinaryDataFactory, useWorkerFetch: false, enableXfa: false, canvasMaxAreaInBytes: 32_000_000 }

/** V14-24: scanned PDFs stay a rejection for text import; the UI may offer explicit image-page mode. */
export class ScannedPdfError extends RangeError {
  readonly code = 'scanned_pdf'
  constructor() { super('扫描件没有可选文字，请先做 OCR 或改用文字 PDF。') }
}

export async function extractPages(file: File, update: (message: string) => void) {
  if (file.size > 50 * 1024 ** 2) throw Error('PDF 不能超过 50 MiB。')
  const task = getDocument({ ...options, data: await file.arrayBuffer(), stopAtErrors: true })
  try {
    const doc = await task.promise
    const { info } = await doc.getMetadata()
    if ('EncryptFilterName' in info && info.EncryptFilterName) throw new PasswordException('encrypted', 1)
    if (doc.numPages > 1000) throw new RangeError('请拆分成不超过 1,000 页的 PDF。')
    const pages = []
    const encoder = new TextEncoder()
    let bytes = 2
    for (let page = 1; page <= doc.numPages; page++) {
      update('正在读取第 ' + page + ' / ' + doc.numPages + ' 页')
      const proxy = await doc.getPage(page)
      const item = { page, text: indexText((await proxy.getTextContent()).items).text }
      proxy.cleanup()
      bytes += encoder.encode(JSON.stringify(item)).length + (page > 1 ? 1 : 0)
      if (bytes > 8 * 1024 ** 2) throw new RangeError('文字索引超过 8 MiB，请拆分后再试。')
      pages.push(item)
    }
    if (!pages.some(p => /\S/.test(p.text))) throw new ScannedPdfError()
    return pages
  } catch (error) {
    if (error instanceof PasswordException) throw Error('PDF 已加密，请选择未加密的副本。')
    if (error instanceof RangeError) throw error
    throw Error('无法读取这份 PDF，文件可能已损坏，请重新导出。')
  } finally {
    await task.destroy()
  }
}

const gap = 14
export default function PdfReader({ source, units, annotations, select, target, progress, onBlank }: ReaderProps) {
  const { toast } = useApp()
  const root = useRef<HTMLDivElement>(null)
  const [pdf, setPdf] = useState<PDFDocumentProxy>()
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [mode, setMode] = useState<'select' | 'box' | 'ink'>('select')
  const boxing = mode === 'box'
  const [rotation, setRotation] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [scroll, setScroll] = useState(0)
  const inkTools = useInkTools()
  const controllers = useRef(new Map<number, InkController>())
  const [views, setViews] = useState<Record<number, PageView>>({})
  const onView = useCallback((page: number, view: PageView) => {
    setViews((current) => current[page] === view ? current : { ...current, [page]: view })
  }, [])
  const inkMapper = useCallback((view: PageView, width: number, height: number): InkMapper => {
    const [x0, , x1] = view.viewBox
    const pageBox = { left: 0, top: 0, width: view.width, height: view.height }
    const sx = width / view.width
    const sy = height / view.height
    return {
      toNormalized(clientX, clientY, rect) {
        if (!rect.width || !rect.height) return null
        const vx = (clientX - rect.left) * view.width / rect.width
        const vy = (clientY - rect.top) * view.height / rect.height
        const [nx, ny] = normalized(view, pageBox, { left: vx, top: vy, width: 0, height: 0 })
        return [nx, ny]
      },
      toDisplay(x, y) {
        const [dx, dy] = displayed(view, [x, y, 0, 0])
        return [dx * sx, dy * sy]
      },
      widthScale: (x1 - x0) * view.scale * sx,
    }
  }, [])
  const [activePage, setActivePage] = useState(1)
  const activePageRef = useRef(1)
  const [activeCtrl, setActiveCtrl] = useState<InkController | null>(null)
  const registerInk = useCallback((page: number, controller: InkController | null) => {
    if (controller) controllers.current.set(page, controller)
    else controllers.current.delete(page)
    if (page === activePageRef.current) setActiveCtrl(controller)
  }, [])
  useEffect(() => {
    activePageRef.current = activePage
    setActiveCtrl(controllers.current.get(activePage) ?? null)
  }, [activePage])
  useEscape(mode !== 'select', () => setMode('select'))
  useEffect(() => {
    if (mode !== 'ink') return
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed) selection.removeAllRanges()
  }, [mode])
  const [ratios, setRatios] = useState<Record<number, number>>({})
  const readers = useRef(new Map<number, (range: Range) => Excerpt | undefined>())
  const measure = useCallback((page: number, ratio: number) => {
    setRatios(old => Math.abs((old[page] ?? 0) - ratio) < 0.00001 ? old : { ...old, [page]: ratio })
  }, [])

  useEffect(() => {
    let active = true
    setError(false)
    const task = getDocument({ ...options, ...reader.file(source.source_id) })
    task.promise.then(doc => { if (active) setPdf(doc) }, () => { if (active) setError(true) })
    return () => { active = false; void task.destroy() }
  }, [source.source_id, attempt])

  useSelection(root, range => {
    if (mode !== 'select') return
    const parts = Array.from(readers.current.entries()).sort(([a], [b]) => a - b)
      .flatMap(([, read]) => read(range) ?? [])
    if (parts.length) select(parts)
  })

  useLayoutEffect(() => {
    const el = root.current!
    const ro = new ResizeObserver(() => {
      if (el.clientWidth) setSize({ w: el.clientWidth, h: el.clientHeight })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const width = Math.round(Math.max(1, size.w - 24) * zoom)
  const [paintWidth, setPaintWidth] = useState(0)
  useEffect(() => {
    if (!size.w) return
    const id = setTimeout(() => setPaintWidth(width), 130)
    return () => clearTimeout(id)
  }, [width, size.w])

  const layout = useMemo(() => {
    let top = 12
    return units.map((_, i) => {
      const height = (ratios[i + 1] ?? Math.SQRT2) * width
      const row = { top, height, bottom: top + height }
      top += height + gap
      return row
    })
  }, [ratios, width, units])
  const first = Math.max(0, layout.findIndex(row => row.bottom > scroll))
  const below = layout.findIndex(row => row.top >= scroll + size.h)
  const start = Math.max(0, first - 1)
  const end = below < 0 ? layout.length : Math.min(layout.length, below + 1)
  const active = layout.findIndex(row => row.bottom > scroll + Math.min(size.h / 3, 120))
  const atEnd = scroll > 0 && scroll + size.h >= (layout.at(-1)?.bottom ?? 0) + gap - 1
  const current = active < 0 || atEnd ? units.length : active + 1
  useEffect(() => { setActivePage(current) }, [current])
  const revealed = useRef<ReaderProps['target']>(undefined)
  const reveal = useCallback((goal: NonNullable<ReaderProps['target']>, node: HTMLElement) => {
    if (goal === revealed.current) return
    revealed.current = goal
    node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [])
  const prev = useRef(layout)
  useLayoutEffect(() => {
    const el = root.current!
    const old = prev.current
    const index = old.findIndex(row => row.bottom > el.scrollTop)
    const a = old[index], b = layout[index]
    if (a && b && old !== layout) {
      el.scrollTop = b.top + (el.scrollTop - a.top) * b.height / a.height
      setScroll(el.scrollTop)
    }
    prev.current = layout
  }, [layout])

  const jump = (page: number) => {
    const el = root.current!, row = layout[page - 1]
    if (!row || !el) return
    el.scrollTop = row.top - 10
    setScroll(el.scrollTop)
  }
  const ready = Boolean(size.w && pdf)
  useLayoutEffect(() => {
    if (ready && target?.locator.type === 'pdf') jump(target.locator.page)
  }, [ready, target])

  useEffect(() => {
    if (ready && units[current - 1]) progress({ node_id: units[current - 1].node_id, locator: { type: 'pdf', page: current } })
  }, [current, ready, progress, units])

  return <>
    <div className="reader-tools">
      <input type="number" aria-label="跳至页码" className="page-number" key={current} min="1" max={units.length} defaultValue={current}
        onBlur={e => jump(+e.target.value)} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />
      <span>/ {units.length}</span>
      <Button variant="ghost" aria-label="缩小" disabled={zoom <= 0.75} onClick={() => setZoom(z => z - 0.25)} icon={<Minus size={15} />} />
      <button onClick={() => setZoom(1)}>{zoom * 100}%</button>
      <Button variant="ghost" aria-label="放大" disabled={zoom >= 3} onClick={() => setZoom(z => z + 0.25)} icon={<Plus size={15} />} />
      <Button variant="ghost" aria-label="旋转 90°" title="旋转 90°" onClick={() => setRotation(r => (r + 90) % 360)}
        icon={<RotateCw size={15} />} />
      <Button variant={boxing ? 'primary' : 'soft'} aria-pressed={boxing}
        onClick={() => setMode(m => m === 'box' ? 'select' : 'box')}
        icon={<Scan size={16} />}>{boxing ? '退出框选' : '框选公式/图表'}</Button>
      <Button variant={mode === 'ink' ? 'primary' : 'soft'} aria-pressed={mode === 'ink'}
        onClick={() => setMode(m => m === 'ink' ? 'select' : 'ink')}
        icon={<PenLine size={16} />}>{mode === 'ink' ? '退出画笔' : '画笔标注'}</Button>
    </div>
    {mode === 'ink' && <InkToolbar tool={inkTools.tool} onTool={inkTools.chooseTool}
      color={inkTools.color} onColor={inkTools.setColor} size={inkTools.size} onSize={inkTools.setSize}
      canUndo={activeCtrl?.canUndo ?? false} canClear={activeCtrl?.canClear ?? false}
      onUndo={() => activeCtrl?.undo()} onClear={() => activeCtrl?.clear()} />}
    <div className="pdf-scroll" ref={root} onScroll={e => setScroll(e.currentTarget.scrollTop)}
      onClick={e => {
        if (mode !== 'select' || !onBlank) return
        const target = e.target as Element | null
        if (!target?.closest?.('.pdf-page')) return
        if (!window.getSelection()?.isCollapsed) return
        onBlank()
      }}>
      {error ? <button onClick={() => setAttempt(a => a + 1)}>无法载入 PDF，点此重试</button> : !pdf ? '正在打开 PDF…' :
        <div style={{ width, height: (layout.at(-1)?.bottom ?? 0) + gap, position: 'relative', margin: 'auto' }}>
          {paintWidth > 0 && layout.slice(start, end).map(({ top, height }, n) => {
            const i = start + n
            const pageNumber = i + 1
            const view = views[pageNumber]
            return <div key={i} style={{ position: 'absolute', top, width, height }}>
              <PdfPage pdf={pdf} source={source} unit={units[i]} page={pageNumber} width={width} paintWidth={paintWidth}
                annotations={annotations} target={target} reveal={reveal} measure={measure} readers={readers.current} fail={toast}
                boxing={boxing} rotation={rotation} inkActive={mode === 'ink'} onView={onView}
                select={parts => { setMode('select'); select(parts) }} onBoxStart={onBlank} />
              {view && <InkCanvas sourceId={source.source_id} page={pageNumber} initialRev={source.reader_rev}
                active={mode === 'ink'} tool={inkTools.tool} color={inkTools.color} size={inkTools.size}
                mapper={inkMapper(view, width, height)}
                onInteract={() => setActivePage(pageNumber)} onRegister={registerInk} />}
            </div>
          })}
        </div>}
    </div>
  </>
}
