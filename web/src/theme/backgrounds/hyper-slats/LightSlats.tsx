import {
  EngineSurface,
  fract,
  hash2,
  paintBackdrop,
  paintPointerResponse,
  rgba,
  useProceduralEngine,
  type PaintScene,
} from '../engine'
import type { BackgroundRenderProps } from '../types'

const THEMES = {
  light: {
    backdrop: [[0, '#fbf4ea'], [0.55, '#f1e7d7'], [1, '#e8ddcd']] as [number, string][],
    slats: ['188, 112, 78', '96, 140, 132', '214, 156, 108'],
    sheen: '255, 248, 238',
  },
  dark: {
    backdrop: [[0, '#131218'], [0.55, '#1a1722'], [1, '#111017']] as [number, string][],
    slats: ['224, 139, 108', '132, 120, 240', '84, 168, 156'],
    sheen: '255, 224, 196',
  },
}

function paint(scene: PaintScene) {
  const { ctx, width, height, time, theme, reduced } = scene
  const palette = THEMES[theme]
  paintBackdrop(ctx, width, height, palette.backdrop, 0.25)
  const clock = reduced ? 2.7 : time

  const slatCount = 34
  const slatWidth = width / slatCount
  ctx.save()
  for (let index = 0; index < slatCount; index += 1) {
    const seed = hash2(index * 1.3, 4.4)
    const pulse = 0.5 + 0.5 * Math.sin(clock * (0.5 + seed * 0.5) + index * 0.42)
    const slatHeight = height * (0.3 + 0.48 * pulse + seed * 0.12)
    const barWidth = slatWidth * (0.34 + seed * 0.28)
    const x = index * slatWidth + (slatWidth - barWidth) / 2
    const y = height - slatHeight
    const color = palette.slats[index % palette.slats.length]
    const gradient = ctx.createLinearGradient(0, y, 0, height)
    gradient.addColorStop(0, rgba(color, theme === 'dark' ? 0.42 : 0.34))
    gradient.addColorStop(0.75, rgba(color, theme === 'dark' ? 0.16 : 0.12))
    gradient.addColorStop(1, rgba(color, 0.02))
    ctx.fillStyle = gradient
    const radius = Math.min(barWidth / 2, 4)
    ctx.beginPath()
    ctx.roundRect(x, y, barWidth, slatHeight, radius)
    ctx.fill()
    ctx.fillStyle = rgba(palette.sheen, theme === 'dark' ? 0.36 : 0.5)
    ctx.fillRect(x + barWidth * 0.3, y + 2, 1.4, slatHeight - 4)
  }
  ctx.restore()

  // Sliding light sweep across the slats.
  const sweepX = fract(clock * 0.07) * (width + 260) - 130
  const sweep = ctx.createLinearGradient(sweepX - 130, 0, sweepX + 130, 0)
  sweep.addColorStop(0, rgba(palette.sheen, 0))
  sweep.addColorStop(0.5, rgba(palette.sheen, theme === 'dark' ? 0.3 : 0.42))
  sweep.addColorStop(1, rgba(palette.sheen, 0))
  ctx.save()
  ctx.globalCompositeOperation = theme === 'dark' ? 'lighter' : 'source-over'
  ctx.fillStyle = sweep
  ctx.fillRect(sweepX - 130, 0, 260, height)
  ctx.restore()

  // Horizon rule.
  const horizonY = height * (0.64 + 0.03 * Math.sin(clock * 0.4))
  const rule = ctx.createLinearGradient(0, 0, width, 0)
  rule.addColorStop(0, rgba(palette.slats[0], 0))
  rule.addColorStop(0.5, rgba(palette.slats[0], theme === 'dark' ? 0.5 : 0.4))
  rule.addColorStop(1, rgba(palette.slats[0], 0))
  ctx.fillStyle = rule
  ctx.fillRect(0, horizonY, width, 1.4)

  paintPointerResponse(scene, {
    accent: { light: '184, 96, 62', dark: '232, 146, 112' },
    core: { light: '255, 247, 236', dark: '255, 238, 214' },
  })
}

export default function LightSlats({ theme, reducedMotion, opacity = 1 }: BackgroundRenderProps) {
  const handles = useProceduralEngine('hyper-slats', paint, theme, reducedMotion, opacity)
  return (
    <EngineSurface handles={handles} skinId="hyper-slats" theme={theme} opacity={opacity} extraClass="light-slats" />
  )
}
