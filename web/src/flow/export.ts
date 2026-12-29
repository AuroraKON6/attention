import { FLOW_SIZES, edgeLabelPlate, type FlowDoc, type FlowNode } from './model'
import { layoutEdgeRoutes, resolveFlowPositions } from './layout'

export function xmlEscape(text: string) {
  return text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch] ?? ch))
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 4000)
}

export function safeFileName(title: string, ext: string) {
  const clean = title.trim().replace(/[\\/:*?"<>|\r\n]+/g, '-').replace(/\s+/g, ' ').slice(0, 60) || 'flow'
  return `${clean}.${ext}`
}

export function downloadSvg(svg: string, filename: string) {
  downloadBlob(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), filename)
}

export function downloadPng(svg: string, width: number, height: number, filename: string, scale = 2): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }))
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(width * scale))
        canvas.height = Math.max(1, Math.round(height * scale))
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('canvas_unavailable')
        ctx.scale(scale, scale)
        ctx.drawImage(img, 0, 0)
        URL.revokeObjectURL(url)
        canvas.toBlob((blob) => {
          if (!blob) { reject(new Error('png_unavailable')); return }
          downloadBlob(blob, filename)
          resolve()
        }, 'image/png')
      } catch (error) {
        URL.revokeObjectURL(url)
        reject(error)
      }
    }
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('svg_render_failed')) }
    img.src = url
  })
}

interface Palette {
  bg: string; surface: string; surface2: string; line: string; lineStrong: string
  text: string; text2: string; accent: string; accentSoft: string; edge: string
}

const PALETTE: Record<'light' | 'dark', Palette> = {
  light: {
    bg: '#faf9f5', surface: '#ffffff', surface2: '#f5f2eb', line: '#e2dbd0', lineStrong: '#c9c0b2',
    text: '#26211d', text2: '#574e46', accent: '#c96442', accentSoft: '#f8e8df', edge: '#8f7f72',
  },
  dark: {
    bg: '#1a1917', surface: '#22201d', surface2: '#2b2824', line: '#3a3631', lineStrong: '#4d4740',
    text: '#f2ede6', text2: '#c9c0b6', accent: '#e08b6c', accentSoft: '#3b261e', edge: '#a39a90',
  },
}

function charWidth(ch: string, size: number) {
  return /[⺀-鿿豈-﫿＀-￯]/.test(ch) ? size : size * 0.57
}

function wrapLabel(text: string, maxWidth: number, fontSize: number, maxLines = 3) {
  const lines: string[] = []
  let line = ''
  let width = 0
  for (const ch of Array.from(text)) {
    const w = charWidth(ch, fontSize)
    if (width + w > maxWidth && line) {
      lines.push(line)
      line = ''
      width = 0
      if (lines.length === maxLines) break
    }
    line += ch
    width += w
  }
  if (lines.length < maxLines && line) lines.push(line)
  else if (lines.length === maxLines && line) {
    const last = Array.from(lines[maxLines - 1])
    lines[maxLines - 1] = last.slice(0, Math.max(1, last.length - 1)).join('') + '…'
  }
  return lines
}

function nodeShape(node: FlowNode, x: number, y: number, palette: Palette) {
  const { w, h } = FLOW_SIZES[node.type]
  const cx = x + w / 2
  const cy = y + h / 2
  const common = `data-flow-node-id="${xmlEscape(node.id)}" data-node-type="${node.type}"`
  let shape: string
  if (node.type === 'start_end') {
    shape = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="${palette.accentSoft}" stroke="${palette.accent}" stroke-width="1.6"/>`
  } else if (node.type === 'process') {
    shape = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${palette.surface}" stroke="${palette.lineStrong}" stroke-width="1.4"/>`
  } else if (node.type === 'decision') {
    shape = `<polygon points="${cx},${y} ${x + w},${cy} ${cx},${y + h} ${x},${cy}" fill="${palette.surface2}" stroke="${palette.accent}" stroke-width="1.4"/>`
  } else {
    shape = `<polygon points="${x + 14},${y} ${x + w},${y} ${x + w - 14},${y + h} ${x},${y + h}" fill="${palette.surface}" stroke="${palette.lineStrong}" stroke-width="1.4"/>`
  }
  return { shape, common, cx, cy }
}

/** Standalone pure-vector SVG (never uses foreignObject). */
export function buildFlowSvg(doc: FlowDoc, dark = false) {
  const palette = PALETTE[dark ? 'dark' : 'light']
  const positions = resolveFlowPositions(doc)
  const routes = layoutEdgeRoutes(doc, positions)
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const node of doc.nodes) {
    const pos = positions[node.id] ?? { x: 0, y: 0 }
    const size = FLOW_SIZES[node.type]
    minX = Math.min(minX, pos.x); minY = Math.min(minY, pos.y)
    maxX = Math.max(maxX, pos.x + size.w); maxY = Math.max(maxY, pos.y + size.h)
  }
  const edgeDraws = doc.edges.map((edge) => {
    const route = routes[edge.id]
    if (!route) return null
    const plate = edgeLabelPlate(edge.label)
    for (const point of route.points) {
      minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x)
      minY = Math.min(minY, point.y); maxY = Math.max(maxY, point.y)
    }
    if (plate.width && route.labelCenter) {
      minX = Math.min(minX, route.labelCenter.x - plate.width / 2)
      maxX = Math.max(maxX, route.labelCenter.x + plate.width / 2)
      minY = Math.min(minY, route.labelCenter.y - plate.height / 2)
      maxY = Math.max(maxY, route.labelCenter.y + plate.height / 2)
    }
    return { edge, route, plate }
  }).filter(Boolean)
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 120; maxY = 80 }
  const pad = 32
  const offsetX = pad - minX
  const offsetY = pad - minY
  const width = Math.max(1, Math.ceil(maxX - minX + pad * 2))
  const height = Math.max(1, Math.ceil(maxY - minY + pad * 2))
  const edges: string[] = []
  for (const draw of edgeDraws) {
    if (!draw) continue
    const { edge, route, plate } = draw
    const d = route.points.map((point, index) =>
      `${index === 0 ? 'M' : 'L'}${(point.x + offsetX).toFixed(1)} ${(point.y + offsetY).toFixed(1)}`).join(' ')
    edges.push(
      `<path data-flow-edge-id="${xmlEscape(edge.id)}" d="${d}" fill="none" stroke="${palette.edge}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" marker-end="url(#flow-arrow)"/>`,
    )
    if (plate.width && route.labelCenter) {
      const lx = route.labelCenter.x + offsetX - plate.width / 2
      const ly = route.labelCenter.y + offsetY - plate.height / 2
      edges.push(
        `<g data-flow-edge-label="${xmlEscape(edge.id)}">` +
        `<rect x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" width="${plate.width}" height="${plate.height}" rx="6" fill="${palette.surface}" stroke="${palette.line}" stroke-width="1"/>` +
        `<text x="${(lx + plate.width / 2).toFixed(1)}" y="${(ly + 15).toFixed(1)}" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,'PingFang SC','Noto Sans CJK SC',sans-serif" font-size="11" fill="${palette.text2}">` +
        plate.lines.map((line, i) => `<tspan x="${(lx + plate.width / 2).toFixed(1)}" dy="${i === 0 ? 0 : 14}">${xmlEscape(line)}</tspan>`).join('') +
        `</text></g>`,
      )
    }
  }
  const nodes: string[] = []
  for (const node of doc.nodes) {
    const pos = positions[node.id] ?? { x: 0, y: 0 }
    const x = pos.x + offsetX
    const y = pos.y + offsetY
    const { w } = FLOW_SIZES[node.type]
    const { shape, common, cx, cy } = nodeShape(node, x, y, palette)
    const maxWidth = node.type === 'decision' ? w - 48 : node.type === 'io' ? w - 44 : w - 20
    const lines = wrapLabel(node.label, maxWidth, 13, 3)
    const lineHeight = 16
    const firstY = cy - ((lines.length - 1) * lineHeight) / 2 + 4.5
    const text = `<text x="${cx.toFixed(1)}" y="${firstY.toFixed(1)}" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,'PingFang SC','Noto Sans CJK SC',sans-serif" font-size="13" font-weight="600" fill="${palette.text}">` +
      lines.map((line, i) => `<tspan x="${cx.toFixed(1)}" dy="${i === 0 ? 0 : lineHeight}">${xmlEscape(line)}</tspan>`).join('') +
      `</text>`
    nodes.push(`<g ${common}>${shape}${text}</g>`)
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="流程图">` +
    `<defs><marker id="flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">` +
    `<path d="M0 0 L10 5 L0 10 z" fill="${palette.edge}"/></marker></defs>` +
    `<rect width="100%" height="100%" fill="${palette.bg}"/>` +
    `<g>${edges.join('')}</g><g>${nodes.join('')}</g></svg>`
  return { svg, width, height }
}

export function flowFileName(doc: FlowDoc, ext: 'svg' | 'png') {
  return safeFileName(`flow-${doc.title || 'flow'}`, ext)
}

export function exportFlowSvg(doc: FlowDoc, dark = false) {
  const built = buildFlowSvg(doc, dark)
  const filename = flowFileName(doc, 'svg')
  downloadSvg(built.svg, filename)
  return filename
}

export async function exportFlowPng(doc: FlowDoc, dark = false) {
  const built = buildFlowSvg(doc, dark)
  const filename = flowFileName(doc, 'png')
  await downloadPng(built.svg, built.width, built.height, filename, 2)
  return filename
}
