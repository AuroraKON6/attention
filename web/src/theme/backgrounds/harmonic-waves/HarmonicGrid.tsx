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
    backdrop: [[0, '#faf4ea'], [0.55, '#f1e8da'], [1, '#e9e1d2']] as [number, string][],
    crest: '184, 102, 68',
    trough: '88, 138, 130',
  },
  dark: {
    backdrop: [[0, '#141218'], [0.55, '#1b1720'], [1, '#121017']] as [number, string][],
    crest: '224, 139, 108',
    trough: '132, 118, 232',
  },
}

function paint(scene: PaintScene) {
  const { ctx, width, height, time, theme, reduced } = scene
  const palette = THEMES[theme]
  paintBackdrop(ctx, width, height, palette.backdrop, 0.45)
  const clock = reduced ? 3.2 : time

  const sourceA = {
    x: width * (0.3 + 0.06 * Math.cos(clock * 0.24)),
    y: height * (0.42 + 0.08 * Math.sin(clock * 0.31)),
  }
  const sourceB = {
    x: width * (0.7 + 0.06 * Math.sin(clock * 0.21 + 1.1)),
    y: height * (0.58 + 0.08 * Math.cos(clock * 0.27 + 0.4)),
  }
  const spacing = Math.max(20, Math.round(Math.min(width, height) / 34))
  const cols = Math.ceil(width / spacing) + 1
  const rows = Math.ceil(height / spacing) + 1

  const crests = new Path2D()
  const troughs = new Path2D()
  for (let ix = 0; ix < cols; ix += 1) {
    const x = ix * spacing + spacing * 0.5
    for (let iy = 0; iy < rows; iy += 1) {
      const y = iy * spacing + spacing * 0.5
      const r1 = Math.hypot(x - sourceA.x, y - sourceA.y)
      const r2 = Math.hypot(x - sourceB.x, y - sourceB.y)
      const field = Math.cos(r1 * 0.058 - clock * 1.28) + Math.cos(r2 * 0.051 + clock * 1.06)
      const amplitude = Math.abs(field) * 0.5
      if (amplitude < 0.16) continue
      const radius = 0.7 + amplitude * 3.4
      const target = field > 0 ? crests : troughs
      target.moveTo(x + radius, y)
      target.arc(x, y, radius, 0, TWO_PI)
    }
  }
  ctx.save()
  ctx.fillStyle = rgba(palette.crest, theme === 'dark' ? 0.72 : 0.62)
  ctx.fill(crests)
  ctx.fillStyle = rgba(palette.trough, theme === 'dark' ? 0.68 : 0.58)
  ctx.fill(troughs)
  ctx.restore()

  // Source rings.
  ctx.save()
  for (const [index, source] of [sourceA, sourceB].entries()) {
    const radius = 26 + 10 * Math.sin(clock * 1.2 + index)
    ctx.strokeStyle = rgba(index === 0 ? palette.crest : palette.trough, theme === 'dark' ? 0.5 : 0.4)
    ctx.lineWidth = 1.4
    ctx.beginPath()
    ctx.arc(source.x, source.y, radius, 0, TWO_PI)
    ctx.stroke()
  }
  ctx.restore()

  paintPointerResponse(scene, {
    accent: { light: '184, 96, 62', dark: '224, 148, 118' },
    core: { light: '255, 247, 236', dark: '255, 238, 218' },
  })
}

export default function HarmonicGrid({ theme, reducedMotion, opacity = 1 }: BackgroundRenderProps) {
  const handles = useProceduralEngine('harmonic-waves', paint, theme, reducedMotion, opacity)
  return (
    <EngineSurface handles={handles} skinId="harmonic-waves" theme={theme} opacity={opacity} extraClass="harmonic-grid" />
  )
}
