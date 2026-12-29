import {
  EngineSurface,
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
    backdrop: [[0, '#faf3ea'], [0.55, '#efe4d8'], [1, '#e7dfd6']] as [number, string][],
    clouds: ['#e3a66e', '#7c9f99', '#d9b28f'],
    glyphs: ['#8a5a40', '#4f7d78', '#a66a44'],
  },
  dark: {
    backdrop: [[0, '#101225'], [0.55, '#151536'], [1, '#0d1020']] as [number, string][],
    clouds: ['#e08b6c', '#6c7be0', '#c46fd8'],
    glyphs: ['#ffe0c4', '#9fe0d8', '#d6c8ff'],
  },
}
const RAMP = ' .:-=+*#%@'

function paint(scene: PaintScene) {
  const { ctx, width, height, time, theme, reduced } = scene
  const palette = THEMES[theme]
  paintBackdrop(ctx, width, height, palette.backdrop, 1.4)
  const clock = reduced ? 3.6 : time
  const unit = Math.min(width, height)

  const clouds = [
    { x: width * (0.5 + 0.08 * Math.cos(clock * 0.18)), y: height * (0.58 + 0.06 * Math.sin(clock * 0.22)), r: unit * 0.52, c: palette.clouds[0] },
    { x: width * (0.28 + 0.06 * Math.sin(clock * 0.16 + 1.1)), y: height * (0.3 + 0.05 * Math.cos(clock * 0.2)), r: unit * 0.42, c: palette.clouds[1] },
    { x: width * (0.76 + 0.05 * Math.cos(clock * 0.14 + 2.2)), y: height * (0.44 + 0.07 * Math.sin(clock * 0.17 + 0.6)), r: unit * 0.4, c: palette.clouds[2] },
  ]
  for (const cloud of clouds) {
    softBlob(ctx, cloud.x, cloud.y, cloud.r, cloud.c, theme === 'dark' ? 0.3 : 0.2)
  }

  const spacing = Math.max(26, Math.round(unit / 30))
  const cols = Math.ceil(width / spacing)
  const rows = Math.ceil(height / spacing)
  ctx.save()
  ctx.font = `600 ${Math.round(spacing * 0.56)}px ui-monospace, SFMono-Regular, Menlo, monospace`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  for (let ix = 0; ix < cols; ix += 1) {
    for (let iy = 0; iy < rows; iy += 1) {
      const x = ix * spacing + spacing * 0.5
      const y = iy * spacing + spacing * 0.5
      let density = 0
      for (const cloud of clouds) {
        const dx = x - cloud.x
        const dy = y - cloud.y
        density += Math.exp(-(dx * dx + dy * dy) / (2 * (cloud.r * 0.55) ** 2))
      }
      const shimmer = 0.5 + 0.5 * Math.sin(clock * 1.1 + hash2(ix, iy) * 6.283 + (ix + iy) * 0.18)
      const energy = Math.min(1, density * 0.62 + shimmer * 0.22 + hash2(ix * 2.1, iy * 1.7) * 0.2)
      if (energy < 0.34) continue
      const glyphIndex = Math.min(RAMP.length - 1, 1 + Math.floor(energy * (RAMP.length - 1)))
      ctx.globalAlpha = (theme === 'dark' ? 0.78 : 0.68) * Math.min(1, 0.35 + energy)
      ctx.fillStyle = palette.glyphs[(ix + iy) % palette.glyphs.length]
      ctx.fillText(RAMP[glyphIndex], x, y)
    }
  }
  ctx.restore()

  // A few pinprick stars.
  ctx.save()
  for (let i = 0; i < 46; i += 1) {
    const x = hash2(i * 1.7, 3.9) * width
    const y = hash2(i * 2.9, 6.1) * height
    const blink = 0.4 + 0.6 * (0.5 + 0.5 * Math.sin(clock * 1.6 + i * 1.3))
    ctx.fillStyle = theme === 'dark'
      ? `rgba(255, 236, 214, ${(0.55 * blink).toFixed(3)})`
      : `rgba(120, 84, 62, ${(0.28 * blink).toFixed(3)})`
    ctx.fillRect(x, y, 1.6, 1.6)
  }
  ctx.restore()

  paintPointerResponse(scene, {
    accent: { light: '184, 98, 62', dark: '224, 146, 112' },
    core: { light: '255, 247, 236', dark: '255, 238, 218' },
  })
}

export default function StarfieldText({ theme, reducedMotion, opacity = 1 }: BackgroundRenderProps) {
  const handles = useProceduralEngine('nebula-ascii', paint, theme, reducedMotion, opacity)
  return (
    <EngineSurface handles={handles} skinId="nebula-ascii" theme={theme} opacity={opacity} extraClass="starfield-text" />
  )
}
