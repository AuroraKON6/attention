import {
  EngineSurface,
  TWO_PI,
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
    backdrop: [[0, '#fbf5ec'], [0.6, '#f2e9db'], [1, '#e9dfd0']] as [number, string][],
    rings: ['182, 107, 78', '96, 138, 130'],
    star: '120, 88, 62',
  },
  dark: {
    backdrop: [[0, '#14121c'], [0.55, '#1b1826'], [1, '#121019']] as [number, string][],
    rings: ['224, 139, 108', '132, 114, 240'],
    star: '246, 224, 198',
  },
}

function paint(scene: PaintScene) {
  const { ctx, width, height, time, theme, reduced } = scene
  const colors = THEMES[theme]
  paintBackdrop(ctx, width, height, colors.backdrop, 0.7)
  const clock = reduced ? 2.8 : time

  // Sparse star field.
  ctx.save()
  for (let i = 0; i < 90; i += 1) {
    const x = hash2(i * 1.37, 2.1) * width
    const y = hash2(i * 2.73, 5.7) * height
    const twinkle = 0.4 + 0.6 * (0.5 + 0.5 * Math.sin(clock * (0.8 + hash2(i, 9) * 1.4) + i))
    ctx.fillStyle = rgba(colors.star, (theme === 'dark' ? 0.5 : 0.28) * twinkle)
    ctx.fillRect(x, y, 1.6, 1.6)
  }
  ctx.restore()

  const centers = [
    { x: width * (0.46 + 0.05 * Math.cos(clock * 0.17)), y: height * (0.52 + 0.06 * Math.sin(clock * 0.21)) },
    { x: width * (0.76 + 0.05 * Math.sin(clock * 0.15 + 1.1)), y: height * (0.3 + 0.05 * Math.cos(clock * 0.19 + 0.4)) },
  ]
  ctx.save()
  ctx.lineCap = 'round'
  for (const [centerIndex, center] of centers.entries()) {
    for (let ring = 1; ring <= 8; ring += 1) {
      const baseRadius = 22 + ring * 24
      const points = 64
      ctx.beginPath()
      for (let step = 0; step <= points; step += 1) {
        const angle = (step / points) * TWO_PI
        const wobble = 1 + 0.1 * Math.sin(angle * 3 + clock * 0.35 + ring * 0.55 + centerIndex)
          + 0.05 * Math.cos(angle * 5 - clock * 0.28 + ring * 0.3)
        const x = center.x + Math.cos(angle) * baseRadius * wobble
        const y = center.y + Math.sin(angle) * baseRadius * wobble * 0.72
        if (step === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.strokeStyle = rgba(colors.rings[centerIndex], (theme === 'dark' ? 0.46 : 0.4) / (1 + ring * 0.16))
      ctx.lineWidth = ring % 3 === 0 ? 1.6 : 1
      ctx.stroke()
    }
    // Bright gravity pin.
    const glow = ctx.createRadialGradient(center.x, center.y, 0, center.x, center.y, 36)
    glow.addColorStop(0, rgba(colors.rings[centerIndex], theme === 'dark' ? 0.75 : 0.6))
    glow.addColorStop(1, rgba(colors.rings[centerIndex], 0))
    ctx.fillStyle = glow
    ctx.beginPath()
    ctx.arc(center.x, center.y, 36, 0, TWO_PI)
    ctx.fill()
  }
  ctx.restore()

  paintPointerResponse(scene, {
    accent: { light: '172, 92, 58', dark: '224, 139, 108' },
    core: { light: '255, 247, 236', dark: '255, 238, 216' },
  })
}

export default function ContourLines({ theme, reducedMotion, opacity = 1 }: BackgroundRenderProps) {
  const handles = useProceduralEngine('gravity-contour', paint, theme, reducedMotion, opacity)
  return (
    <EngineSurface handles={handles} skinId="gravity-contour" theme={theme} opacity={opacity} extraClass="contour-lines" />
  )
}
