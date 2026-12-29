import {
  EngineSurface,
  paintBackdrop,
  paintPointerResponse,
  softBlob,
  useProceduralEngine,
  type PaintScene,
} from '../engine'
import type { BackgroundRenderProps } from '../types'

const THEMES = {
  light: {
    backdrop: [[0, '#fbf6ee'], [0.55, '#f1e9dc'], [1, '#e7e6dc']] as [number, string][],
    ribbons: ['#e8a07a', '#8fb8ae', '#f0c98c', '#b6d2c2', '#d9a38d'],
    alpha: 0.24,
  },
  dark: {
    backdrop: [[0, '#12141c'], [0.55, '#171a2b'], [1, '#0f1418']] as [number, string][],
    ribbons: ['#7b6bf0', '#3ba7a0', '#e08b6c', '#4d5bd8', '#c96ad0'],
    alpha: 0.28,
  },
}

function paint(scene: PaintScene) {
  const { ctx, width, height, time, theme, reduced } = scene
  const palette = THEMES[theme]
  paintBackdrop(ctx, width, height, palette.backdrop, 1.1)
  const clock = reduced ? 3.4 : time

  softBlob(ctx, width * 0.24, height * 0.68, Math.min(width, height) * 0.52,
    theme === 'dark' ? '224, 139, 108' : '232, 172, 134', theme === 'dark' ? 0.26 : 0.22)
  softBlob(ctx, width * 0.78, height * 0.34, Math.min(width, height) * 0.48,
    theme === 'dark' ? '92, 110, 232' : '120, 168, 156', theme === 'dark' ? 0.24 : 0.2)

  ctx.save()
  for (let band = 0; band < 5; band += 1) {
    const baseY = height * (0.24 + band * 0.095)
    const amplitude = 24 + band * 11
    const drift = (band % 2 === 0 ? 1 : -1) * clock * (0.28 + band * 0.06)
    const color = palette.ribbons[band]
    const gradient = ctx.createLinearGradient(0, baseY - amplitude * 2, 0, baseY + amplitude * 4.2)
    gradient.addColorStop(0, color)
    gradient.addColorStop(0.45, color)
    gradient.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.globalAlpha = palette.alpha * (1 - band * 0.09)
    ctx.fillStyle = gradient
    ctx.beginPath()
    const segments = 48
    for (let i = 0; i <= segments; i += 1) {
      const x = (i / segments) * width
      const y = baseY
        + Math.sin(x * 0.0062 + drift + band * 0.8) * amplitude
        + Math.sin(x * 0.014 - drift * 0.7 + band) * amplitude * 0.38
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.lineTo(width, height)
    ctx.lineTo(0, height)
    ctx.closePath()
    ctx.fill()
  }
  ctx.restore()

  // Crest highlight trace on the leading ribbon.
  ctx.save()
  ctx.globalAlpha = theme === 'dark' ? 0.34 : 0.26
  ctx.strokeStyle = theme === 'dark' ? '#ffe0c8' : '#fffaf2'
  ctx.lineWidth = 1.6
  ctx.beginPath()
  for (let i = 0; i <= 64; i += 1) {
    const x = (i / 64) * width
    const y = height * 0.335 + Math.sin(x * 0.0062 + clock * 0.28) * 34
      + Math.sin(x * 0.014 - clock * 0.2) * 13
    if (i === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  }
  ctx.stroke()
  ctx.restore()

  paintPointerResponse(scene, {
    accent: { light: '186, 98, 64', dark: '236, 154, 122' },
    core: { light: '255, 247, 236', dark: '255, 238, 218' },
  })
}

export default function AuroraVeil({ theme, reducedMotion, opacity = 1 }: BackgroundRenderProps) {
  const handles = useProceduralEngine('aurora-waves', paint, theme, reducedMotion, opacity)
  return (
    <EngineSurface handles={handles} skinId="aurora-waves" theme={theme} opacity={opacity} extraClass="aurora-veil" />
  )
}
