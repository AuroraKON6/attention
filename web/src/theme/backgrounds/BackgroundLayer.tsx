import { Component, lazy, Suspense, useEffect, useRef, useState, type ComponentType, type CSSProperties, type LazyExoticComponent, type ReactNode } from 'react'
import { clamp } from './common'
import { fallbackGradient } from './fallbacks'
import {
  DEFAULT_SCIFI_SKIN_ID,
  isScifiSkinId,
  normalizePageScopes,
  type ScifiSkinId,
  type SkinPageKey,
} from './registry'
import type { BackgroundRenderProps, BackgroundTheme } from './types'
import './backgrounds.css'

type BackgroundComponent = ComponentType<BackgroundRenderProps>

class EngineBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch() { /* CSS fallback already sits behind the stage */ }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

const CONTEXT_LOSS_WINDOW_MS = 30_000
const MAX_CONTEXT_RETRIES = 2
type LazyBackground = LazyExoticComponent<BackgroundComponent>

/**
 * Every sci-fi engine lives behind its own dynamic import. The registry and
 * default skin never touch these modules, so cold loads fetch zero bytes.
 */
const LAZY_BACKGROUNDS: Record<Exclude<ScifiSkinId, 'default'>, LazyBackground> = {
  'quantum-glitch': lazy(() => import('./quantum-glitch/MatrixCascade')),
  'faulty-terminal': lazy(() => import('./faulty-terminal/SignalGrid')),
  'gravity-dots': lazy(() => import('./gravity-dots/OrbitalDots')),
  'gravity-contour': lazy(() => import('./gravity-contour/ContourLines')),
  'aurora-waves': lazy(() => import('./aurora-waves/AuroraVeil')),
  'ghost-fibers': lazy(() => import('./ghost-fibers/SilkFibers')),
  'dimension-waves': lazy(() => import('./dimension-waves/PrismWaves')),
  'harmonic-waves': lazy(() => import('./harmonic-waves/HarmonicGrid')),
  'hyper-slats': lazy(() => import('./hyper-slats/LightSlats')),
  'nebula-ascii': lazy(() => import('./nebula-ascii/StarfieldText')),
}

export interface SciFiBackgroundLayerProps {
  skinId: string
  theme: BackgroundTheme
  pageKey: SkinPageKey
  pageScopes?: Partial<Record<SkinPageKey, boolean>>
  overlayOpacity?: number
  reducedMotion?: boolean
  className?: string
  style?: CSSProperties
}

export function hasSciFiBackground(skinId: string): skinId is Exclude<ScifiSkinId, 'default'> {
  return isScifiSkinId(skinId) && skinId !== DEFAULT_SCIFI_SKIN_ID
}

export function pageAllowsBackground(
  skinId: string,
  pageKey: SkinPageKey,
  pageScopes?: Partial<Record<SkinPageKey, boolean>>,
): boolean {
  if (!hasSciFiBackground(skinId)) return false
  return normalizePageScopes(pageScopes)[pageKey]
}

export function scifiVeil(theme: BackgroundTheme, overlayOpacity?: number): string {
  const fallback = theme === 'light' ? 0.26 : 0.22
  const value = clamp(overlayOpacity ?? fallback, 0, 0.95)
  const rgb = theme === 'light' ? '250, 249, 245' : '26, 25, 23'
  return `rgba(${rgb}, ${Math.round(value * 1000) / 1000})`
}

/**
 * Page background layer: zero DOM / zero WebGL / zero bytes for `default` or
 * any page whose scope is off. Otherwise lazily mounts exactly one engine and
 * keeps foreground content readable with a theme-aware translucent veil.
 */
export function SciFiBackgroundLayer({
  skinId,
  theme,
  pageKey,
  pageScopes,
  overlayOpacity,
  reducedMotion,
  className = '',
  style,
}: SciFiBackgroundLayerProps) {
  const layerRef = useRef<HTMLDivElement>(null)
  const lostAt = useRef<number[]>([])
  const timer = useRef<number | null>(null)
  const [generation, setGeneration] = useState(0)
  const [fallback, setFallback] = useState(false)
  const enabled = hasSciFiBackground(skinId) && pageAllowsBackground(skinId, pageKey, pageScopes)
  useEffect(() => {
    const node = layerRef.current
    if (!node || !enabled) return undefined
    const onLost = (event: Event) => {
      event.preventDefault()
      const now = Date.now()
      const recent = lostAt.current.filter(at => now - at < CONTEXT_LOSS_WINDOW_MS)
      lostAt.current = recent
      setFallback(true)
      if (recent.length >= MAX_CONTEXT_RETRIES) return
      lostAt.current = [...recent, now]
      if (timer.current != null) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => {
        timer.current = null
        setGeneration(value => value + 1)
        setFallback(false)
      }, 1200)
    }
    node.addEventListener('webglcontextlost', onLost, true)
    return () => {
      node.removeEventListener('webglcontextlost', onLost, true)
      if (timer.current != null) { window.clearTimeout(timer.current); timer.current = null }
    }
  }, [enabled, skinId, theme, pageKey])
  if (!enabled) return null
  const Component = LAZY_BACKGROUNDS[skinId]
  if (!Component) return null
  const base = theme === 'light' ? '#FAF9F5' : '#1A1917'
  const veil = scifiVeil(theme, overlayOpacity)
  const failedFallback = (
    <div className="scifi-bg-fallback" data-scifi-fallback="true"
      style={{ position: 'absolute', inset: 0, background: fallbackGradient(skinId, theme) }} />
  )
  return (
    <div
      ref={layerRef}
      className={`scifi-bg-layer${className ? ` ${className}` : ''}`}
      data-scifi-layer="true"
      data-scifi-skin={skinId}
      data-scifi-theme={theme}
      data-scifi-page={pageKey}
      data-scifi-fallback={fallback ? 'true' : undefined}
      aria-hidden="true"
      style={{ background: base, zIndex: 0, pointerEvents: 'none', ...style }}
    >
      {fallback ? failedFallback : (
        <div className="scifi-bg-stage">
          <EngineBoundary key={generation} fallback={failedFallback}>
            <Suspense fallback={null}>
              <Component theme={theme} reducedMotion={reducedMotion} opacity={1} />
            </Suspense>
          </EngineBoundary>
        </div>
      )}
      {overlayOpacity === 0 ? null : (
        <div className="scifi-bg-veil" data-scifi-veil="true" style={{ background: veil }} />
      )}
    </div>
  )
}

export default SciFiBackgroundLayer
