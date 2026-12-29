import type { InkStroke, InkTool } from '../api/v3_reader'

export const INK_COLORS = [
  { value: '#C96442', label: '陶土橙' },
  { value: '#1F1E1B', label: '炭黑' },
  { value: '#2F4A8A', label: '深蓝' },
  { value: '#1F8A70', label: '翡翠绿' },
  { value: '#FFD43B', label: '荧光黄' },
] as const

export const INK_WIDTHS: Record<InkTool, readonly number[]> = {
  pen: [0.002, 0.004, 0.007],
  highlighter: [0.012, 0.02, 0.032],
}

export const INK_WIDTH_LABELS = ['细', '中', '粗']
export const MAX_UNDO = 50

export type InkMapper = {
  toNormalized: (clientX: number, clientY: number, rect: DOMRect) => [number, number] | null
  toDisplay: (x: number, y: number) => [number, number]
  widthScale: number
}

const revisions = new Map<string, number>()
const listeners = new Map<string, Set<(rev: number) => void>>()

export function syncRev(sourceId: string, rev: number) {
  if (!Number.isFinite(rev)) return
  const current = revisions.get(sourceId)
  if (current === undefined || rev > current) {
    revisions.set(sourceId, rev)
    listeners.get(sourceId)?.forEach((fn) => fn(rev))
  }
}

export function knownRev(sourceId: string) {
  return revisions.get(sourceId)
}

export function onRev(sourceId: string, fn: (rev: number) => void) {
  let set = listeners.get(sourceId)
  if (!set) {
    set = new Set()
    listeners.set(sourceId, set)
  }
  set.add(fn)
  return () => {
    set!.delete(fn)
    if (!set!.size) listeners.delete(sourceId)
  }
}

export function randomId(prefix = '') {
  return prefix + Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')
}

function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax
  const dy = by - ay
  const length = dx * dx + dy * dy
  if (!length) return Math.hypot(px - ax, py - ay)
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

export function strokeHit(stroke: InkStroke, mapper: InkMapper, x: number, y: number) {
  const points = stroke.points
  if (points.length < 2) return false
  const tolerance = Math.max(6, (stroke.width * mapper.widthScale) / 2 + 5)
  const [firstX, firstY] = mapper.toDisplay(points[0], points[1])
  if (points.length === 2) return Math.hypot(firstX - x, firstY - y) <= tolerance
  let previousX = firstX
  let previousY = firstY
  for (let i = 2; i < points.length; i += 2) {
    const [currentX, currentY] = mapper.toDisplay(points[i], points[i + 1])
    if (segmentDistance(x, y, previousX, previousY, currentX, currentY) <= tolerance) return true
    previousX = currentX
    previousY = currentY
  }
  return false
}

export function drawStroke(ctx: CanvasRenderingContext2D, stroke: InkStroke, mapper: InkMapper) {
  const points = stroke.points
  if (points.length < 2) return
  const width = Math.max(1, stroke.width * mapper.widthScale)
  ctx.save()
  ctx.globalAlpha = stroke.tool === 'highlighter' ? 0.34 : 1
  ctx.strokeStyle = stroke.color
  ctx.fillStyle = stroke.color
  ctx.lineWidth = width
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  const [startX, startY] = mapper.toDisplay(points[0], points[1])
  if (points.length === 2) {
    ctx.beginPath()
    ctx.arc(startX, startY, width / 2, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
    return
  }
  ctx.beginPath()
  ctx.moveTo(startX, startY)
  for (let i = 2; i < points.length; i += 2) {
    const [x, y] = mapper.toDisplay(points[i], points[i + 1])
    ctx.lineTo(x, y)
  }
  ctx.stroke()
  ctx.restore()
}

export function paintCanvas(canvas: HTMLCanvasElement, strokes: InkStroke[], preview: InkStroke | null,
  mapper: InkMapper) {
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  if (!width || !height) return
  const ratio = Math.min(2, window.devicePixelRatio || 1)
  const backingWidth = Math.max(1, Math.round(width * ratio))
  const backingHeight = Math.max(1, Math.round(height * ratio))
  if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
    canvas.width = backingWidth
    canvas.height = backingHeight
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, width, height)
  for (const stroke of strokes) drawStroke(ctx, stroke, mapper)
  if (preview) drawStroke(ctx, preview, mapper)
}
