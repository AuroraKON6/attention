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
    backdrop: [[0, '#faf4ea'], [0.55, '#f0e4d4'], [1, '#e7ded0']] as [number, string][],
    base: '108, 88, 72',
    tones: ['201, 120, 84', '112, 150, 142', '164, 106, 74'],
  },
  dark: {
    backdrop: [[0, '#15131c'], [0.55, '#1b1826'], [1, '#12101a']] as [number, string][],
    base: '188, 176, 214',
    tones: ['124, 104, 232', '224, 139, 108', '92, 172, 164'],
  },
}

function paint(scene: PaintScene) {
  const { ctx, width, height, time, theme, reduced, pointer } = scene
  const colors = THEMES[theme]
  paintBackdrop(ctx, width, height, colors.backdrop, 0.35)
  const clock = reduced ? 2.4 : time
  const spacing = Math.max(22, Math.round(Math.min(width, height) / 30))
  const cols = Math.ceil(width / spacing) + 1
  const rows = Math.ceil(height / spacing) + 1

  const wellA = {
    x: width * (0.34 + 0.09 * Math.cos(clock * 0.21)),
    y: height * (0.44 + 0.1 * Math.sin(clock * 0.27)),
  }
  const wellB = {
    x: width * (0.66 + 0.08 * Math.sin(clock * 0.19 + 1.3)),
    y: height * (0.58 + 0.09 * Math.cos(clock * 0.23 + 0.7)),
  }
  const sigma2 = 150 * 150
  const paths = [0, 1, 2, 3].map(() => new Path2D())
  const colorsList = [colors.base, colors.tones[0], colors.tones[1], colors.tones[2]]

  for (let ix = 0; ix < cols; ix += 1) {
    for (let iy = 0; iy < rows; iy += 1) {
      let x = ix * spacing + spacing * 0.5
      let y = iy * spacing + spacing * 0.5
      let tone = 0
      let boost = 0
      for (const [index, well] of [wellA, wellB].entries()) {
        const dx = well.x - x
        const dy = well.y - y
        const pull = Math.exp(-(dx * dx + dy * dy) / (2 * sigma2)) * 0.34
        x += dx * pull
        y += dy * pull
        if (pull > boost) {
          boost = pull
          tone = index === 0 ? 1 : 2
        }
      }
      if (pointer.has) {
        const dx = pointer.x - x
        const dy = pointer.y - y
        const pull = Math.exp(-(dx * dx + dy * dy) / (2 * 110 * 110)) * 0.45
        x += dx * pull
        y += dy * pull
        if (pull > 0.08) tone = 3
      }
      const radius = 0.9 + boost * 6 + (tone === 3 ? 0.8 : 0)
      paths[tone].moveTo(x + radius, y)
      paths[tone].arc(x, y, radius, 0, TWO_PI)
    }
  }
  ctx.save()
  for (let tone = 0; tone < 4; tone += 1) {
    ctx.fillStyle = rgba(colorsList[tone], theme === 'dark' ? 0.62 : 0.55)
    ctx.fill(paths[tone])
  }
  ctx.restore()

  // Soft lens rings around the two gravity wells.
  ctx.save()
  ctx.lineWidth = 1
  for (const [index, well] of [wellA, wellB].entries()) {
    const radius = spacing * (4.4 + 0.5 * Math.sin(clock * 0.5 + index))
    ctx.strokeStyle = rgba(colors.tones[index], theme === 'dark' ? 0.28 : 0.22)
    ctx.beginPath()
    ctx.arc(well.x, well.y, radius, 0, TWO_PI)
    ctx.stroke()
  }
  ctx.restore()

  paintPointerResponse(scene, {
    accent: { light: '186, 96, 62', dark: '164, 128, 240' },
    core: { light: '255, 246, 234', dark: '244, 232, 255' },
  })
}

export default function OrbitalDots({ theme, reducedMotion, opacity = 1 }: BackgroundRenderProps) {
  const handles = useProceduralEngine('gravity-dots', paint, theme, reducedMotion, opacity)
  return (
    <EngineSurface handles={handles} skinId="gravity-dots" theme={theme} opacity={opacity} extraClass="orbital-dots" />
  )
}
