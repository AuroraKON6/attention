import { edgePath, INK_DARK, INK_LIGHT, PALETTE_DARK, PALETTE_LIGHT, type MindBox, type MindEdge } from './model'

export function xmlEscape(text: string) {
  return text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch] ?? ch))
}

function truncate(text: string, max = 24) {
  const chars = Array.from(text)
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text
}

export function buildMindmapSvg({
  boxes, edges, width, height, dark,
}: {
  boxes: MindBox[]
  edges: MindEdge[]
  width: number
  height: number
  dark: boolean
}) {
  const byId = new Map(boxes.map((b) => [b.id, b]))
  const bg = dark ? '#1a1917' : '#fbf7f0'
  const muted = dark ? '#b7a99a' : '#6e5f53'
  const edgeStroke = dark ? '#6f5f52' : '#b49d8a'
  const border = dark ? 'rgba(245,236,224,.16)' : 'rgba(61,46,36,.14)'
  const fills = dark ? PALETTE_DARK : PALETTE_LIGHT
  const inks = dark ? INK_DARK : INK_LIGHT
  const lines: string[] = []
  for (const edge of edges) {
    const parent = byId.get(edge.source)
    const child = byId.get(edge.target)
    if (!parent || !child) continue
    lines.push(`<path d="${edgePath(parent, child)}" fill="none" stroke="${edgeStroke}" stroke-width="1.6" stroke-linecap="round"/>`)
  }
  const nodes: string[] = []
  for (const box of boxes) {
    const tone = box.depth % fills.length
    const fill = fills[tone]
    const textInk = inks[tone]
    const rx = box.h / 2
    const label = truncate(box.title)
    const isRoot = box.depth === 0
    nodes.push(
      `<g data-node-id="${xmlEscape(box.id)}">` +
      `<rect x="${box.x.toFixed(1)}" y="${box.y.toFixed(1)}" width="${box.pillW}" height="${box.h}" rx="${rx}" fill="${fill}" stroke="${isRoot ? (dark ? '#e08b6c' : '#c96442') : border}" stroke-width="${isRoot ? 1.8 : 1}"/>` +
      `<text x="${(box.x + 14).toFixed(1)}" y="${(box.y + box.h / 2 + 4.5).toFixed(1)}" font-family="-apple-system,BlinkMacSystemFont,'PingFang SC','Noto Sans CJK SC',sans-serif" font-size="${isRoot ? 15 : 13}" font-weight="${isRoot ? 700 : 600}" fill="${textInk}">${xmlEscape(label)}</text>` +
      (box.hasChildren
        ? `<circle cx="${(box.x + box.pillW + 16).toFixed(1)}" cy="${(box.y + box.h / 2).toFixed(1)}" r="11" fill="${dark ? '#2b2824' : '#ffffff'}" stroke="${border}"/>` +
          `<path d="M${(box.x + box.pillW + 14).toFixed(1)} ${(box.y + box.h / 2 - 3).toFixed(1)} l3 3 -3 3" fill="none" stroke="${muted}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`
        : '') +
      `</g>`,
    )
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(width)}" height="${Math.ceil(height)}" viewBox="0 0 ${Math.ceil(width)} ${Math.ceil(height)}" role="img" aria-label="思维导图">` +
    `<rect width="100%" height="100%" fill="${bg}"/>` +
    `<g>${lines.join('')}</g><g>${nodes.join('')}</g></svg>`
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
  const clean = title.trim().replace(/[\\/:*?"<>|\r\n]+/g, '-').replace(/\s+/g, ' ').slice(0, 40) || 'mindmap'
  return `${clean}.${ext}`
}

export function downloadSvg(svg: string, filename: string) {
  downloadBlob(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), filename)
}

export function downloadPng(svg: string, width: number, height: number, filename: string, scale = 2): Promise<void> {
  return new Promise((resolve, reject) => {
    const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(svgBlob)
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
      } catch (err) {
        URL.revokeObjectURL(url)
        reject(err)
      }
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('svg_render_failed'))
    }
    img.src = url
  })
}
