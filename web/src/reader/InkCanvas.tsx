import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { Eraser, Highlighter, PenLine, Trash2, Undo2 } from 'lucide-react'
import { Button } from '../components/ui'
import type { InkStroke, InkTool } from '../api/v3_reader'
import {
  INK_COLORS, INK_WIDTHS, INK_WIDTH_LABELS, paintCanvas, randomId, strokeHit, type InkMapper,
} from './ink'
import { useInkPage, type InkStatus } from './useInkPage'
import './ink.css'

export type InkActiveTool = InkTool | 'eraser'

export type InkController = {
  undo: () => void
  clear: () => void
  canUndo: boolean
  canClear: boolean
  status: InkStatus
  error?: string
  dirty: boolean
  conflict: boolean
  retry: () => void
  reload: () => void
  overwrite: () => void
}

export function useInkTools() {
  const [tool, setToolState] = useState<InkActiveTool>('pen')
  const [color, setColor] = useState<string>(INK_COLORS[0].value)
  const [size, setSize] = useState(1)
  const chooseTool = useCallback((next: InkActiveTool) => {
    setToolState(next)
    if (next === 'highlighter' && color === INK_COLORS[0].value) setColor(INK_COLORS[4].value)
    if (next === 'pen' && color === INK_COLORS[4].value) setColor(INK_COLORS[0].value)
  }, [color])
  return { tool, color, size, chooseTool, setColor, setSize }
}

export function InkToolbar({
  tool, onTool, color, onColor, size, onSize, canUndo, canClear, onUndo, onClear,
}: {
  tool: InkActiveTool
  onTool: (tool: InkActiveTool) => void
  color: string
  onColor: (color: string) => void
  size: number
  onSize: (size: number) => void
  canUndo: boolean
  canClear: boolean
  onUndo: () => void
  onClear: () => void
}) {
  return <div className="reader-tools ink-toolbar" role="toolbar" aria-label="画笔工具">
    <Button size="sm" variant={tool === 'pen' ? 'primary' : 'soft'} aria-pressed={tool === 'pen'}
      aria-label="画笔" title="自由画笔" icon={<PenLine size={15} />} onClick={() => onTool('pen')}>画笔</Button>
    <Button size="sm" variant={tool === 'highlighter' ? 'primary' : 'soft'} aria-pressed={tool === 'highlighter'}
      aria-label="荧光笔" title="半透明荧光笔" icon={<Highlighter size={15} />} onClick={() => onTool('highlighter')}>荧光笔</Button>
    <Button size="sm" variant={tool === 'eraser' ? 'primary' : 'soft'} aria-pressed={tool === 'eraser'}
      aria-label="橡皮擦" title="整笔橡皮擦" icon={<Eraser size={15} />} onClick={() => onTool('eraser')}>橡皮擦</Button>
    <span className="ink-colors" role="group" aria-label="画笔颜色">
      {INK_COLORS.map((item) => <button type="button" key={item.value}
        className={'ink-color' + (color === item.value ? ' is-active' : '')}
        aria-label={'颜色：' + item.label} aria-pressed={color === item.value} title={item.label}
        style={{ background: item.value }} onClick={() => onColor(item.value)} />)}
    </span>
    <span className="ink-widths" role="group" aria-label="线宽">
      {INK_WIDTH_LABELS.map((label, index) => <button type="button" key={label}
        className={'ink-width' + (size === index ? ' is-active' : '')}
        aria-label={'线宽：' + label} aria-pressed={size === index} onClick={() => onSize(index)}>{label}</button>)}
    </span>
    <Button size="sm" variant="ghost" aria-label="撤销" title="撤销（最多 50 步）" disabled={!canUndo}
      icon={<Undo2 size={15} />} onClick={onUndo}>撤销</Button>
    <Button size="sm" variant="ghost" aria-label="清空本页" disabled={!canClear}
      icon={<Trash2 size={15} />} onClick={onClear}>清空本页</Button>
  </div>
}

function canvasMapper(element: HTMLCanvasElement): InkMapper {
  return {
    toNormalized(clientX, clientY, rect) {
      if (!rect.width || !rect.height) return null
      return [
        Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
        Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
      ]
    },
    toDisplay(x, y) {
      return [x * element.clientWidth, y * element.clientHeight]
    },
    get widthScale() {
      return element.clientWidth || 1
    },
  }
}

export function InkCanvas({
  sourceId, page, initialRev, active, tool, color, size, mapper, onInteract, onRegister,
}: {
  sourceId: string
  page: number
  initialRev?: number
  active: boolean
  tool: InkActiveTool
  color: string
  size: number
  mapper?: InkMapper | ((element: HTMLCanvasElement) => InkMapper)
  onInteract?: () => void
  onRegister?: (page: number, controller: InkController | null) => void
}) {
  const ink = useInkPage(sourceId, page, initialRev)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const mapperRef = useRef(mapper)
  mapperRef.current = mapper
  const strokesRef = useRef(ink.strokes)
  strokesRef.current = ink.strokes
  const toolRef = useRef(tool)
  toolRef.current = tool
  const colorRef = useRef(color)
  colorRef.current = color
  const sizeRef = useRef(size)
  sizeRef.current = size
  const activeRef = useRef(active)
  activeRef.current = active
  const previewRef = useRef<InkStroke | null>(null)
  const [preview, setPreview] = useState<InkStroke | null>(null)
  const [eraseTick, setEraseTick] = useState(0)
  const drawing = useRef<{ pointerId: number; stroke: InkStroke; lastX: number; lastY: number } | null>(null)
  const erasing = useRef<{ pointerId: number; original: InkStroke[]; removed: Set<number> } | null>(null)

  const currentMapper = useCallback(() => {
    const canvas = canvasRef.current!
    const supplied = mapperRef.current
    if (typeof supplied === 'function') return supplied(canvas)
    return supplied ?? canvasMapper(canvas)
  }, [])

  const repaint = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const currentErasing = erasing.current
    const strokes = currentErasing
      ? strokesRef.current.filter((_, index) => !currentErasing.removed.has(index))
      : strokesRef.current
    paintCanvas(canvas, strokes, previewRef.current, currentMapper())
  }, [currentMapper])

  useEffect(() => {
    previewRef.current = preview
    repaint()
  }, [preview, repaint])

  useEffect(() => {
    repaint()
  }, [ink.strokes, mapper, eraseTick, active, repaint])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const observer = new ResizeObserver(() => repaint())
    observer.observe(canvas)
    if (canvas.parentElement) observer.observe(canvas.parentElement)
    window.addEventListener('resize', repaint)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', repaint)
    }
  }, [repaint])

  useEffect(() => {
    if (!active) {
      drawing.current = null
      erasing.current = null
      previewRef.current = null
      setPreview(null)
      setEraseTick((tick) => tick + 1)
    }
  }, [active])

  const actionsRef = useRef({
    undo: ink.undo, clear: ink.clearPage, retry: ink.retry, reload: ink.reload, overwrite: ink.overwrite,
  })
  actionsRef.current = {
    undo: ink.undo, clear: ink.clearPage, retry: ink.retry, reload: ink.reload, overwrite: ink.overwrite,
  }
  const controller = useMemo<InkController>(() => ({
    undo: () => actionsRef.current.undo(),
    clear: () => actionsRef.current.clear(),
    canUndo: ink.loaded && !ink.loading && ink.canUndo,
    canClear: ink.loaded && !ink.loading && ink.strokes.length > 0,
    status: ink.status,
    error: ink.error,
    dirty: ink.dirty,
    conflict: ink.status === 'conflict',
    retry: () => actionsRef.current.retry(),
    reload: () => actionsRef.current.reload(),
    overwrite: () => actionsRef.current.overwrite(),
  }), [ink.loaded, ink.loading, ink.canUndo, ink.strokes.length, ink.status, ink.error, ink.dirty])

  useEffect(() => {
    onRegister?.(page, controller)
  }, [page, controller, onRegister])

  useEffect(() => () => {
    onRegister?.(page, null)
  }, [page, onRegister])

  function point(event: PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current
    if (!canvas) return null
    const normalized = currentMapper().toNormalized(event.clientX, event.clientY, canvas.getBoundingClientRect())
    if (!normalized) return null
    return normalized
  }

  function eraseAt(normalized: [number, number]) {
    const gesture = erasing.current
    if (!gesture) return
    const canvas = canvasRef.current
    if (!canvas) return
    const mapper = currentMapper()
    const [x, y] = mapper.toDisplay(normalized[0], normalized[1])
    let changed = false
    for (let index = gesture.original.length - 1; index >= 0; index--) {
      if (gesture.removed.has(index)) continue
      if (strokeHit(gesture.original[index], mapper, x, y)) {
        gesture.removed.add(index)
        changed = true
      }
    }
    if (changed) setEraseTick((tick) => tick + 1)
  }

  function down(event: PointerEvent<HTMLCanvasElement>) {
    if (!activeRef.current || !ink.loaded || ink.loading || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return
    const normalized = point(event)
    if (!normalized) return
    event.preventDefault()
    onInteract?.()
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
    if (toolRef.current === 'eraser') {
      erasing.current = { pointerId: event.pointerId, original: strokesRef.current, removed: new Set() }
      eraseAt(normalized)
      return
    }
    const activeTool = toolRef.current
    const width = (INK_WIDTHS[activeTool] ?? INK_WIDTHS.pen)[sizeRef.current] ?? INK_WIDTHS.pen[1]
    const stroke: InkStroke = {
      id: randomId('st_'), tool: activeTool, color: colorRef.current, width,
      points: [normalized[0], normalized[1]],
    }
    drawing.current = { pointerId: event.pointerId, stroke, lastX: normalized[0], lastY: normalized[1] }
    previewRef.current = { ...stroke, points: [...stroke.points] }
    setPreview(previewRef.current)
  }

  function move(event: PointerEvent<HTMLCanvasElement>) {
    if (!activeRef.current || !ink.loaded || ink.loading) return
    const normalized = point(event)
    if (!normalized) return
    const gesture = drawing.current
    if (gesture?.pointerId === event.pointerId) {
      event.preventDefault()
      const dx = normalized[0] - gesture.lastX
      const dy = normalized[1] - gesture.lastY
      if (dx * dx + dy * dy < 0.000002) return
      if (gesture.stroke.points.length >= 4096) return
      gesture.stroke.points.push(normalized[0], normalized[1])
      gesture.lastX = normalized[0]
      gesture.lastY = normalized[1]
      previewRef.current = { ...gesture.stroke, points: [...gesture.stroke.points] }
      setPreview(previewRef.current)
      return
    }
    if (erasing.current?.pointerId === event.pointerId) {
      event.preventDefault()
      eraseAt(normalized)
    }
  }

  function finish(event: PointerEvent<HTMLCanvasElement>) {
    if (drawing.current?.pointerId === event.pointerId) {
      const stroke = drawing.current.stroke
      drawing.current = null
      previewRef.current = null
      setPreview(null)
      if (stroke.points.length >= 2) ink.addStroke({ ...stroke, points: [...stroke.points] })
      return
    }
    if (erasing.current?.pointerId === event.pointerId) {
      const removed = [...erasing.current.removed]
      erasing.current = null
      if (removed.length) ink.eraseStrokes(removed)
      setEraseTick((tick) => tick + 1)
    }
  }

  const saving = ink.status === 'saving' || ink.status === 'saved'
  return <>
    <canvas ref={canvasRef} className={'ink-canvas' + (active ? ' is-active' : '')}
      data-ink-page={page} data-ink-status={ink.status} data-ink-loaded={ink.loaded ? 'true' : 'false'}
      aria-disabled={!ink.loaded || ink.loading} aria-label={`第 ${page} 页画笔层`}
      onPointerDown={down} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} />
    {active && !ink.loaded && ink.status === 'loading' &&
      <span className="ink-save-state" role="status">正在读取已有笔迹…</span>}
    {active && saving && ink.status === 'saving' &&
      <span className="ink-save-state" role="status">保存中…</span>}
    {ink.status === 'error' && <div className="ink-notice" role="alert">
      <span>{ink.error ?? '笔迹保存失败，请重试。'}</span>
      <button type="button" onClick={ink.retry}>{ink.dirty ? '重试保存' : '重试加载'}</button>
    </div>}
    {ink.status === 'conflict' && <div className="ink-notice is-conflict" role="alert">
      <span>{ink.error ?? '云端笔迹已更新，未自动覆盖。'}</span>
      <button type="button" onClick={ink.reload}>重新加载云端</button>
      <button type="button" onClick={ink.overwrite}>以本地覆盖</button>
    </div>}
  </>
}
