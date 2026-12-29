import {
  EngineSurface,
  TWO_PI,
  hash2,
  paintBackdrop,
  paintPointerResponse,
  softBlob,
  useProceduralEngine,
  type PaintScene,
} from '../engine'
import type { BackgroundRenderProps } from '../types'

const THEMES = {
  light: {
    backdrop: [[0, '#faf5ec'], [0.55, '#f0e8da'], [1, '#e8e2d4']] as [number, string][],
    threads: ['#b9684a', '#d1975c', '#7d9c94'],
    node: '122, 78, 56',
  },
  dark: {
    backdrop: [[0, '#13111d'], [0.55, '#1a1626'], [1, '#120f1a']] as [number, string][],
    threads: ['#a08cf0', '#e08b6c', '#7fd6c4'],
    node: '246, 226, 208',
  },
}

function paint(scene: PaintScene) {
  const { ctx, width, height, time, theme, reduced } = scene
  const palette = THEMES[theme]
  paintBackdrop(ctx, width, height, palette.backdrop, 0.8)
  const clock = reduced ? 3.0 : time

  softBlob(ctx, width * 0.4, height * 0.46, Math.min(width, height) * 0.45,
    theme === 'dark' ? '139, 124, 240' : '214, 150, 112', theme === 'dark' ? 0.22 : 0.18)
  softBlob(ctx, width * 0.72, height * 0.62, Math.min(width, height) * 0.4,
    theme === 'dark' ? '224, 139, 108' : '208, 168, 118', theme === 'dark' ? 0.18 : 0.16)

  ctx.save()
  ctx.lineCap = 'round'
  const threads = 14
  for (let index = 0; index < threads; index += 1) {
    const seed = hash2(index * 1.9, 3.7)
    const anchorX = width * (0.08 + 0.84 * hash2(index, 8.2))
    const anchorY = height * (0.1 + 0.8 * seed)
    const driftX = Math.cos(clock * (0.24 + seed * 0.2) + index) * width * 0.2
    const driftY = Math.sin(clock * (0.26 + seed * 0.17) + index * 1.3) * height * 0.22
    const startX = index % 2 === 0 ? -40 : width + 40
    const startY = height * (0.16 + 0.68 * hash2(index * 2.3, 1.4))
    const controlA: [number, number] = [startX + (anchorX - startX) * 0.35 + driftY * 0.5, startY + driftY]
    const controlB: [number, number] = [startX + (anchorX - startX) * 0.75 - driftY * 0.4, anchorY + driftX]
    const endX = anchorX + driftX
    const endY = anchorY + driftY * 0.5
    const color = palette.threads[index % palette.threads.length]
    ctx.beginPath()
    ctx.moveTo(startX, startY)
    ctx.bezierCurveTo(controlA[0], controlA[1], controlB[0], controlB[1], endX, endY)
    ctx.strokeStyle = color
    ctx.globalAlpha = theme === 'dark' ? 0.48 : 0.42
    ctx.lineWidth = 1.2 + seed * 1.1
    ctx.stroke()
    ctx.globalAlpha = theme === 'dark' ? 0.9 : 0.8
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.arc(endX, endY, 2.4 + seed * 1.6, 0, TWO_PI)
    ctx.fill()
    ctx.globalAlpha = theme === 'dark' ? 0.8 : 0.7
    ctx.beginPath()
    ctx.arc(controlB[0], controlB[1], 1.6, 0, TWO_PI)
    ctx.fill()
  }
  ctx.restore()
  ctx.fillStyle = palette.node

  paintPointerResponse(scene, {
    accent: { light: '170, 76, 48', dark: '176, 146, 250' },
    core: { light: '255, 247, 234', dark: '244, 234, 255' },
    strength: 1.08,
  })
}

export default function SilkFibers({ theme, reducedMotion, opacity = 1 }: BackgroundRenderProps) {
  const handles = useProceduralEngine('ghost-fibers', paint, theme, reducedMotion, opacity)
  return (
    <EngineSurface handles={handles} skinId="ghost-fibers" theme={theme} opacity={opacity} extraClass="silk-fibers" />
  )
}
