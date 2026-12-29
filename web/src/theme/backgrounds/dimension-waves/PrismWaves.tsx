import {
  EngineSurface,
  TWO_PI,
  paintBackdrop,
  paintPointerResponse,
  rgba,
  useProceduralEngine,
  type PaintScene,
} from '../engine'
import type { BackgroundRenderProps } from '../types'

const THEMES = {
  light: {
    backdrop: [[0, '#fbf4ea'], [0.55, '#f2e6d6'], [1, '#e9e3d6']] as [number, string][],
    shapes: ['201, 126, 90', '94, 142, 134', '176, 120, 84'],
    fill: '214, 158, 107',
  },
  dark: {
    backdrop: [[0, '#14121f'], [0.55, '#1c1830'], [1, '#111322']] as [number, string][],
    shapes: ['224, 139, 108', '139, 124, 240', '92, 178, 168'],
    fill: '139, 124, 240',
  },
}

function polygon(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, sides: number, rotation: number) {
  ctx.beginPath()
  for (let i = 0; i <= sides; i += 1) {
    const angle = rotation + (i / sides) * TWO_PI
    const px = x + Math.cos(angle) * radius
    const py = y + Math.sin(angle) * radius * 0.86
    if (i === 0) ctx.moveTo(px, py)
    else ctx.lineTo(px, py)
  }
  ctx.closePath()
}

function paint(scene: PaintScene) {
  const { ctx, width, height, time, theme, reduced } = scene
  const palette = THEMES[theme]
  paintBackdrop(ctx, width, height, palette.backdrop, 0.6)
  const clock = reduced ? 2.9 : time
  const cx = width * 0.5
  const cy = height * 0.52
  const unit = Math.min(width, height)

  // Soft core disc.
  const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, unit * 0.36)
  core.addColorStop(0, rgba(palette.fill, theme === 'dark' ? 0.34 : 0.24))
  core.addColorStop(1, rgba(palette.fill, 0))
  ctx.fillStyle = core
  ctx.beginPath()
  ctx.arc(cx, cy, unit * 0.36, 0, TWO_PI)
  ctx.fill()

  ctx.save()
  ctx.lineJoin = 'round'
  const layers = [
    { sides: 3, radius: 0.2, speed: 0.24, dir: 1 },
    { sides: 4, radius: 0.27, speed: -0.18, dir: -1 },
    { sides: 6, radius: 0.34, speed: 0.14, dir: 1 },
    { sides: 8, radius: 0.41, speed: -0.1, dir: -1 },
  ]
  layers.forEach((layer, index) => {
    const breathe = 1 + 0.055 * Math.sin(clock * 0.55 + index * 1.1)
    const radius = unit * layer.radius * breathe
    const rotation = clock * layer.speed + index * 0.4
    polygon(ctx, cx, cy, radius, layer.sides, rotation)
    ctx.strokeStyle = rgba(palette.shapes[index % palette.shapes.length], theme === 'dark' ? 0.56 : 0.46)
    ctx.lineWidth = index === 1 ? 2.2 : 1.4
    ctx.stroke()
    // Vertex beads.
    for (let corner = 0; corner < layer.sides; corner += 1) {
      const angle = rotation + (corner / layer.sides) * TWO_PI
      const px = cx + Math.cos(angle) * radius
      const py = cy + Math.sin(angle) * radius * 0.86
      ctx.fillStyle = rgba(palette.shapes[(index + 1) % palette.shapes.length], theme === 'dark' ? 0.85 : 0.72)
      ctx.beginPath()
      ctx.arc(px, py, 2.6, 0, TWO_PI)
      ctx.fill()
    }
  })

  // Radial resonance spokes.
  ctx.strokeStyle = rgba(palette.shapes[2], theme === 'dark' ? 0.24 : 0.2)
  ctx.lineWidth = 1
  for (let spoke = 0; spoke < 16; spoke += 1) {
    const angle = (spoke / 16) * TWO_PI - clock * 0.08
    const pulse = 0.5 + 0.5 * Math.sin(clock * 1.1 + spoke * 0.7)
    const inner = unit * (0.1 + 0.05 * pulse)
    const outer = unit * (0.44 + 0.05 * pulse)
    ctx.beginPath()
    ctx.moveTo(cx + Math.cos(angle) * inner, cy + Math.sin(angle) * inner * 0.86)
    ctx.lineTo(cx + Math.cos(angle) * outer, cy + Math.sin(angle) * outer * 0.86)
    ctx.stroke()
  }
  ctx.restore()

  paintPointerResponse(scene, {
    accent: { light: '186, 98, 62', dark: '196, 148, 240' },
    core: { light: '255, 247, 236', dark: '246, 234, 255' },
  })
}

export default function PrismWaves({ theme, reducedMotion, opacity = 1 }: BackgroundRenderProps) {
  const handles = useProceduralEngine('dimension-waves', paint, theme, reducedMotion, opacity)
  return (
    <EngineSurface handles={handles} skinId="dimension-waves" theme={theme} opacity={opacity} extraClass="prism-waves" />
  )
}
