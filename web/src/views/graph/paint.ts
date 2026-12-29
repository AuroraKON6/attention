import { categories, category, type Category, type Display } from './model'
import type { Particle, Point, Scene, View } from './layout'

export function palette(canvas: HTMLCanvasElement) {
  const style = getComputedStyle(canvas)
  const color = (key: string) => style.getPropertyValue('--' + key).trim()
  const colors = new Map<Category, string>(categories.map(k => [k, color('kg-' + k)]))
  return {
    colors, text: color('text'), muted: color('text-2'), line: color('kg-line'),
    bg: color('kg-bg'), accent: color('accent'), font: style.fontFamily,
  }
}

type Rect = { x: number; y: number; w: number; h: number }
type Dot = Point & { p: Particle; color: string; r: number; label?: Rect }
export type Highlights = { hover: string | null; selected: string | null; matches: Set<string> | null; result: string | null }

function contains(a: Rect, p: Point) {
  return p.x >= a.x && p.x <= a.x + a.w && p.y >= a.y && p.y <= a.y + a.h
}

function overlaps(a: Rect, b: Rect) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

function hitsCircle(box: Rect, x: number, y: number, r: number) {
  const nx = Math.max(box.x, Math.min(x, box.x + box.w))
  const ny = Math.max(box.y, Math.min(y, box.y + box.h))
  const dx = x - nx
  const dy = y - ny
  return dx * dx + dy * dy < r * r
}

export function hit(dots: Dot[], point: Point, touch: boolean) {
  let nearest: Particle | undefined
  let distance = Infinity
  for (const { p, x, y, r, label } of dots) {
    const d = Math.hypot(x - point.x, y - point.y)
    if (label && contains(label, point)) return p
    if (d < distance && d <= Math.max(touch ? 22 : 11, r + 5)) {
      nearest = p
      distance = d
    }
  }
  return nearest
}

function circle(ctx: CanvasRenderingContext2D, x: number, y: number, r: number) {
  ctx.beginPath()
  ctx.arc(x, y, r, 0, Math.PI * 2)
}

export function paint(ctx: CanvasRenderingContext2D, scene: Scene, view: View, pal: ReturnType<typeof palette>,
  width: number, height: number, { hover, selected, matches, result }: Highlights, display: Display, pulse: number,
  obstacles: Rect[] = []) {
  ctx.clearRect(0, 0, width, height)
  const { k } = view
  const focus = scene.byId.get(hover ?? result ?? selected ?? '')
  const strong = (p: Particle) => focus === p || focus?.near.has(p.node.id) || (!hover && matches?.has(p.node.id))
  const dim = (p: Particle) => (focus || matches) && !strong(p)
  let fading = false
  function fade(item: { opacity: number }, muted: boolean) {
    const target = muted ? .14 : 1
    if (Math.abs(item.opacity - target) < .018) item.opacity = target
    else {
      item.opacity += (target - item.opacity) * .46
      fading = true
    }
    return item.opacity
  }
  const dots: Dot[] = []
  const visible = new Map<Particle, Dot>()
  for (const p of scene.particles) {
    fade(p, !!dim(p))
    const x = view.x + p.x * k, y = view.y + p.y * k
    if (x < -30 || y < -30 || x > width + 30 || y > height + 30) continue
    const color = pal.colors.get(category(p.node))!
    const r = Math.max(2, Math.min(34, p.r * Math.pow(k, .68)))
    const dot = { p, x, y, color, r }
    dots.push(dot)
    visible.set(p, dot)
  }

  for (const arc of scene.arcs) {
    const { a, b, type } = arc
    const active = focus === a || focus === b
    const start = visible.get(a)
    const end = visible.get(b)
    const x = start?.x ?? view.x + a.x * k, y = start?.y ?? view.y + a.y * k
    const tx = end?.x ?? view.x + b.x * k, ty = end?.y ?? view.y + b.y * k
    if (Math.max(x, tx) < -32 || Math.min(x, tx) > width + 32 ||
        Math.max(y, ty) < -32 || Math.min(y, ty) > height + 32) continue
    ctx.strokeStyle = active ? pal.accent : type === 'member' ? pal.colors.get('tag')! : pal.line
    ctx.globalAlpha = fade(arc, !!(focus || matches) && !active) * (active ? .93 : type === 'related' ? .46 : .69)
    ctx.lineWidth = active ? 1.45 : 1
    ctx.setLineDash(type === 'related' ? [4, 5] : [])
    ctx.beginPath()
    if (a === b) ctx.arc(x, y - (start?.r ?? 0), (start?.r ?? 0) + 6, 0, Math.PI * 2)
    else {
      ctx.moveTo(x, y)
      ctx.lineTo(tx, ty)
    }
    ctx.stroke()
    if (display.arrows && end && a !== b && type !== 'member' && type !== 'related') {
      const angle = Math.atan2(ty - y, tx - x)
      ctx.save()
      ctx.translate(tx - Math.cos(angle) * (end.r + 6), ty - Math.sin(angle) * (end.r + 6))
      ctx.rotate(angle)
      ctx.setLineDash([])
      ctx.beginPath()
      ctx.moveTo(-6, -3)
      ctx.lineTo(0, 0)
      ctx.lineTo(-6, 3)
      ctx.stroke()
      ctx.restore()
    }
  }
  ctx.setLineDash([])
  for (const { p, x, y, r, color } of dots) {
    const bright = p === focus || (!hover && matches?.has(p.node.id))
    ctx.fillStyle = bright ? pal.accent : color
    ctx.globalAlpha = p.opacity
    if (bright || (focus && strong(p))) {
      ctx.shadowColor = bright ? pal.accent : color
      ctx.shadowBlur = (bright ? 25 + 15 * pulse : 10) * ctx.getTransform().a
    }
    ctx.strokeStyle = pal.bg
    ctx.lineWidth = Math.min(2, r / 3)
    circle(ctx, x, y, r)
    ctx.fill()
    ctx.stroke()
    ctx.shadowBlur = 0
    if (bright) {
      ctx.strokeStyle = pal.accent
      ctx.lineWidth = 1.5
      ctx.globalAlpha = .68
      circle(ctx, x, y, r + 4 + pulse * 3)
      ctx.stroke()
      ctx.globalAlpha = 1
    }
    if (p.fixed || p.node.type === 'tag') {
      ctx.fillStyle = pal.bg
      circle(ctx, x, y, r * (p.fixed ? .24 : .54))
      ctx.fill()
    }
  }

  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  const placed: Rect[] = []
  const rank = (p: Particle) => p === focus ? 3 : !hover && p.node.id === selected ? 2 : strong(p) ? 1 : 0
  // Particles are already degree-then-title ordered. Reorder only while a focus set is active.
  if (focus || matches) dots.sort((a, b) => rank(b.p) - rank(a.p))
  const hitsHud = (box: Rect) => obstacles.some(zone => overlaps(box, zone))
  const blocked = (box: Rect, self: Particle) => {
    if (hitsHud(box)) return true
    const pad = { x: box.x - 2, y: box.y - 2, w: box.w + 4, h: box.h + 4 }
    if (placed.some(other => overlaps(pad, other))) return true
    return dots.some(other => other.p !== self && hitsCircle(pad, other.x, other.y, other.r))
  }
  const commit = (dot: Dot, box: Rect, label: string, visibility: number, important: boolean) => {
    if (hitsHud(box)) return false
    const { p } = dot
    ctx.globalAlpha = p.opacity * visibility
    ctx.strokeStyle = pal.bg
    ctx.lineWidth = 4
    ctx.strokeText(label, box.x + box.w / 2, box.y + box.h / 2, box.w - 8)
    ctx.fillStyle = important || p.near.size ? pal.text : pal.muted
    ctx.fillText(label, box.x + box.w / 2, box.y + box.h / 2, box.w - 8)
    dot.label = box
    placed.push(box)
    return true
  }
  let remaining = Math.max(6, Math.floor(width * height / 9500 * Math.min(1.5, k)))
  for (const dot of dots) {
    const { p, x, y, r } = dot
    if (remaining <= 0 && !strong(p)) continue
    const important = rank(p) >= 2
    const core = p.near.size >= Math.max(5, (scene.particles[0]?.near.size ?? 0) * .72)
    const visibility = important || core ? 1 : Math.min(1, Math.max(0, (k - display.threshold + .24) / .24))
    if (!visibility) continue
    const size = important || core ? 15 : k > .88 ? 13 : 12
    const max = important ? 22 : k < .8 ? 8 : 14
    const chars = Array.from(p.node.title.slice(0, max * 2 + 2))
    const label = (p.node.type === 'tag' ? '#' : '') + chars.slice(0, max).join('') + (chars.length > max ? '…' : '')
    ctx.font = (important ? '650 ' : '500 ') + size + 'px ' + pal.font
    const w = Math.min(width - 8, ctx.measureText(label).width + 8)
    const left = Math.max(4, Math.min(width - w - 4, x - w / 2))
    const h = size + 6
    const onScreen = (box: Rect) => box.y >= 1 && box.y + box.h <= height - 1 && box.x >= 1 && box.x + box.w <= width - 1
    const spots = [
      { x: left, y: y + r + 5 },
      { x: left, y: y - r - 5 - h },
    ]
    if (important || core) {
      const mid = Math.max(4, Math.min(height - h - 4, y - h / 2))
      spots.push({ x: x - r - 5 - w, y: mid }, { x: x + r + 5, y: mid })
    }
    let drawn = false
    for (const spot of spots) {
      const box = { ...spot, w, h }
      if (!onScreen(box) || blocked(box, p)) continue
      if (!commit(dot, box, label, visibility, important)) continue
      remaining--
      drawn = true
      break
    }
    if (!drawn && (important || core)) {
      const box = { x: left, y: Math.max(1, Math.min(height - h - 1, y + r + 5)), w, h }
      if (!hitsHud(box) && commit(dot, box, label, visibility, important)) remaining--
    }
  }
  ctx.globalAlpha = 1
  return {
    dots, fading,
    labels: dots.reduce((n, dot) => n + (dot.label ? 1 : 0), 0),
    hudOverlap: placed.filter(box => hitsHud(box)).length,
  }
}
