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
    backdrop: [[0, '#f8f1e6'], [0.6, '#efe2d0'], [1, '#e6d9c8']] as [number, string][],
    ink: '86, 62, 46',
    trace: '176, 96, 62',
    accent: '78, 122, 112',
    rgb: '182, 92, 58',
  },
  dark: {
    backdrop: [[0, '#111614'], [0.55, '#15191a'], [1, '#0e1412']] as [number, string][],
    ink: '206, 222, 204',
    trace: '126, 224, 178',
    accent: '232, 148, 112',
    rgb: '232, 148, 112',
  },
}

function paint(scene: PaintScene) {
  const { ctx, width, height, time, theme, reduced } = scene
  const colors = THEMES[theme]
  paintBackdrop(ctx, width, height, colors.backdrop, 0.9)
  const clock = reduced ? 3.1 : time

  // Faint calibration dot grid.
  ctx.save()
  ctx.fillStyle = rgba(colors.ink, theme === 'dark' ? 0.14 : 0.12)
  for (let x = 24; x < width; x += 48) {
    for (let y = 24; y < height; y += 36) ctx.fillRect(x, y, 1.6, 1.6)
  }
  ctx.restore()

  // CRT scanlines.
  ctx.save()
  ctx.fillStyle = rgba(colors.ink, theme === 'dark' ? 0.07 : 0.05)
  for (let y = 0; y < height; y += 4) ctx.fillRect(0, y, width, 1)
  ctx.restore()

  // Stepped oscilloscope traces.
  const mid = height * 0.5
  const drawTrace = (amplitude: number, frequency: number, phase: number, color: string, alpha: number, lineWidth: number) => {
    ctx.beginPath()
    const steps = 96
    for (let i = 0; i <= steps; i += 1) {
      const x = (i / steps) * width
      const wobble = Math.sin(i * frequency + clock * 1.15 + phase)
      const jitter = Math.sin(i * 0.37 - clock * 0.7 + phase) * 0.35
      const y = mid + height * 0.16 * amplitude * (wobble + jitter)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.strokeStyle = rgba(color, alpha)
    ctx.lineWidth = lineWidth
    ctx.stroke()
  }
  drawTrace(1, 0.22, 0, colors.trace, theme === 'dark' ? 0.5 : 0.42, 2)
  drawTrace(0.55, 0.41, 1.7, colors.accent, theme === 'dark' ? 0.46 : 0.4, 1.4)

  // Refraction brackets.
  ctx.save()
  ctx.strokeStyle = rgba(colors.ink, theme === 'dark' ? 0.2 : 0.16)
  ctx.lineWidth = 1
  ctx.strokeRect(width * 0.08, height * 0.16, width * 0.84, height * 0.68)
  ctx.restore()

  // Glitch slices sliding vertically.
  for (let band = 0; band < 4; band += 1) {
    const y = fract(clock * (0.035 + band * 0.009) + band * 0.29) * height
    const sliceHeight = 8 + hash2(band, 4.2) * 22
    const offset = Math.sin(clock * 1.6 + band * 2.1) * 26
    ctx.fillStyle = rgba(colors.rgb, theme === 'dark' ? 0.12 : 0.09)
    ctx.fillRect(offset, y, width, sliceHeight)
    ctx.fillStyle = rgba(colors.accent, theme === 'dark' ? 0.1 : 0.07)
    ctx.fillRect(-offset * 0.6, y + sliceHeight * 0.6, width, 2)
  }

  // Slow frame ticks along the right edge.
  ctx.save()
  ctx.strokeStyle = rgba(colors.ink, theme === 'dark' ? 0.3 : 0.22)
  ctx.lineWidth = 1
  for (let i = 0; i < 12; i += 1) {
    const y = height * (0.16 + (i / 12) * 0.68)
    const lit = Math.sin(clock * 1.4 + i * 0.7) > 0.55
    ctx.globalAlpha = lit ? 0.9 : 0.35
    ctx.beginPath()
    ctx.moveTo(width - 54 - (lit ? 12 : 0), y)
    ctx.lineTo(width - 34, y)
    ctx.stroke()
  }
  ctx.restore()

  paintPointerResponse(scene, {
    accent: { light: '176, 92, 60', dark: '126, 224, 178' },
    core: { light: '255, 248, 238', dark: '230, 255, 242' },
  })
}

export default function SignalGrid({ theme, reducedMotion, opacity = 1 }: BackgroundRenderProps) {
  const handles = useProceduralEngine('faulty-terminal', paint, theme, reducedMotion, opacity)
  return (
    <EngineSurface handles={handles} skinId="faulty-terminal" theme={theme} opacity={opacity} extraClass="signal-grid" />
  )
}
