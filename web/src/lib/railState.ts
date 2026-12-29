import { useCallback, useEffect, useState } from 'react'
import { useMedia, type Space } from './hooks'

export type RailSpace = Space | 'settings'
export const RAIL_COLLAPSED_KEY = 'lumina.nav.collapsed.v1'
const FORCED_COLLAPSED = new Set<RailSpace>(['learn', 'studio', 'settings'])

function storedOverride(): boolean {
  try {
    return localStorage.getItem(RAIL_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

export interface RailState {
  desktop: boolean
  wide: boolean
  forced: boolean
  collapsed: boolean
  layout: 'hidden' | 'collapsed' | 'expanded'
  overlay: boolean
  overlayMode: boolean
  closeOverlay: () => void
  toggle: () => void
}

/**
 * Smart collapsible navigation state.
 * - >=1181px: wide pages expand to 200px unless the user collapsed them manually.
 * - 769..1180px: all pages stay a 60px rail; the toggle opens a fixed overlay drawer.
 * - <=767px: the rail is hidden by CSS and the mobile tabbar takes over.
 * - learn/studio/settings always stay collapsed (60px on desktop, hidden on phone);
 *   the toggle peeks an overlay without changing the grid column.
 */
export function useRail(space: RailSpace): RailState {
  const wide = useMedia('(min-width: 1181px)')
  const desktop = useMedia('(min-width: 768px)')
  const [override, setOverride] = useState(storedOverride)
  const [overlay, setOverlay] = useState(false)

  useEffect(() => { setOverlay(false) }, [space])
  useEffect(() => { if (!desktop) setOverlay(false) }, [desktop])

  const forced = FORCED_COLLAPSED.has(space)
  const overlayMode = !wide || forced
  const collapsed = !wide || forced || override
  const closeOverlay = useCallback(() => setOverlay(false), [])
  const toggle = useCallback(() => {
    if (!desktop) return
    if (overlayMode) {
      setOverlay((open) => !open)
      return
    }
    setOverride((value) => {
      const next = !value
      try { localStorage.setItem(RAIL_COLLAPSED_KEY, next ? '1' : '0') } catch { /* storage unavailable */ }
      return next
    })
  }, [desktop, overlayMode])

  return {
    desktop, wide, forced, collapsed,
    layout: !desktop ? 'hidden' : collapsed ? 'collapsed' : 'expanded',
    overlay, overlayMode, closeOverlay, toggle,
  }
}
