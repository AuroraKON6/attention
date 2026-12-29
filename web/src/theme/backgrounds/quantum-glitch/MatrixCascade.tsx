import {
  EngineSurface,
  TWO_PI,
  fract,
  hash2,
  paintBackdrop,
  paintPointerResponse,
  rgba,
  useProceduralEngine,
  type PaintScene,
} from '../engine'
import type { BackgroundRenderProps } from '../types'

const GLYPHS = '.:·+=*#%@'

const THEMES = {
  light: {
    backdrop: [[0, '#faf4ea'], [0.55, '#f1e5d4'], [1, '#e4ebdf']] as [number, string][],
    inks: ['#6b4a3a', '#b96a4a', '#4f7f78'],
    line: '176, 106, 74',
  },
  dark: {
    backdrop: [[0, '#141715'], [0.55, '#1a1814'], [1, '#101b1c']] as [number, string][],
    inks: ['#e7d4b8', '#e08b6c', '#6cc7b8'],
    line: '224, 139, 108',
  },
}

function paint(scene: PaintScene) {
  const { ctx, width, height, time, theme, reduced } = scene
  const palette = THEMES[theme]
  paintBackdrop(ctx, width, height, palette.backdrop, 0.5)

  const cellW = Math.max(28, Math.round(width / 42))
  const cellH = Math.max(24, Math.round(height / 26))
  const cols = Math.ceil(width / cellW)
  const rows = Math.ceil(height / cellH)
  ctx.save()
  ctx.font = `600 ${Math.round(cellH * 0.52)}px ui-monospace, SFMono-Regular, Menlo, monospace`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const clock = reduced ? 2.6 : time
  for (let col = 0; col < cols; col += 1) {
    const columnPhase = hash2(col * 1.71, 3.3)
    const drift = fract(clock * (0.06 + columnPhase * 0.05) + columnPhase)
    for (let row = 0; row < rows; row += 1) {
      const seed = hash2(col * 5.3, row * 2.9)
      const pulse = 0.5 + 0.5 * Math.sin(clock * 1.3 + seed * TWO_PI + col * 0.32)
      const tail = 1 - Math.min(1, Math.abs(fract((row / rows) - drift + 1) - 0.5) * 2.4)
      const energy = seed * 0.55 + pulse * 0.35 + tail * 0.4
      if (energy < 0.72) continue
      const glyph = GLYPHS[Math.floor(seed * 97 + Math.floor(clock * 0.9 + col) * 7) % GLYPHS.length]
      const tint = palette.inks[(col + Math.floor(seed * 3)) % palette.inks.length]
      ctx.globalAlpha = 0.18 + 0.62 * Math.min(1, (energy - 0.72) * 2.6)
      ctx.fillStyle = tint
      ctx.fillText(glyph, col * cellW + cellW / 2, (row + 0.5) * cellH)
    }
  }
  ctx.restore()

  const scanY = fract(clock * 0.06) * (height + 160) - 80
  const scan = ctx.createLinearGradient(0, scanY - 80, 0, scanY + 80)
  scan.addColorStop(0, rgba(palette.line, 0))
  scan.addColorStop(0.5, rgba(palette.line, 0.16))
  scan.addColorStop(1, rgba(palette.line, 0))
  ctx.fillStyle = scan
  ctx.fillRect(0, scanY - 80, width, 160)
  paintPointerResponse(scene, {
    accent: { light: '182, 92, 58', dark: '232, 148, 112' },
    core: { light: '255, 247, 236', dark: '255, 238, 214' },
  })
}

export default function MatrixCascade({ theme, reducedMotion, opacity = 1 }: BackgroundRenderProps) {
  const handles = useProceduralEngine('quantum-glitch', paint, theme, reducedMotion, opacity)
  return (
    <EngineSurface
      handles={handles}
      skinId="quantum-glitch"
      theme={theme}
      opacity={opacity}
      extraClass="matrix-cascade"
    />
  )
}
