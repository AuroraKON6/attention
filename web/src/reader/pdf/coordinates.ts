import type { Rect } from '../../api/v3_reader'

type View = {
  width: number
  height: number
  viewBox: number[]
  convertToPdfPoint(x: number, y: number): number[]
  convertToViewportPoint(x: number, y: number): number[]
}
type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>

function transform([x, y, w, h]: Rect, map: (x: number, y: number) => number[]): Rect {
  const points = [map(x, y), map(x + w, y), map(x, y + h), map(x + w, y + h)]
  const xs = points.map(p => p[0])
  const ys = points.map(p => p[1])
  const left = Math.min(...xs)
  const top = Math.min(...ys)
  return [left, top, Math.max(...xs) - left, Math.max(...ys) - top]
}

const clamp = (x: number) => Math.max(0, Math.min(1, x))

export function normalized(view: View, page: Box, box: Box): Rect {
  const [x0, y0, x1, y1] = view.viewBox
  return transform([box.left - page.left, box.top - page.top, box.width, box.height], (x, y) => {
    const [a, b] = view.convertToPdfPoint(x * view.width / page.width, y * view.height / page.height)
    return [clamp((a - x0) / (x1 - x0)), clamp((y1 - b) / (y1 - y0))]
  })
}

export function displayed(view: View, rect: Rect): Rect {
  const [x0, y0, x1, y1] = view.viewBox
  return transform(rect, (x, y) => view.convertToViewportPoint(x0 + x * (x1 - x0), y1 - y * (y1 - y0)))
}

export function backing(width: number, height: number, dpr: number) {
  const scale = Math.min(2, dpr, Math.sqrt(8_000_000 / (width * height)))
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
}

export function indexText(items: Array<{ str: string; hasEOL: boolean } | { type: string }>) {
  let text = ''
  const starts: number[] = []
  for (const item of items) {
    if (!('str' in item)) continue
    starts.push(text.length)
    text += item.str + (item.hasEOL ? '\n' : '')
  }
  return { text, starts }
}
