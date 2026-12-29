import { useEffect, useState } from 'react'
import { SKIN_CHANGED_EVENT, SETTINGS_CHANGED_EVENT } from '../skinEvents'
import { loadSkin, validCustomImageDataUrl, type SkinSettings } from '../skins'
import { SciFiBackgroundLayer, scifiVeil } from './BackgroundLayer'
import { isScifiSkinId, type SkinPageKey } from './registry'
import type { BackgroundTheme } from './types'

export interface SkinStageProps {
  userId: string | null
  pageKey: SkinPageKey
  theme: BackgroundTheme
}

/**
 * Lazy-loaded host mounted by Shell only after the tiny skinGate confirms the
 * current page is scoped. Renders at most one sci-fi engine (or the custom
 * image layer) and flags <html data-skin-bg> for the frosted foreground CSS.
 */
export function SkinStage({ userId, pageKey, theme }: SkinStageProps) {
  const [skin, setSkin] = useState<SkinSettings>(() => loadSkin(userId))

  useEffect(() => {
    const sync = () => setSkin(loadSkin(userId))
    sync()
    window.addEventListener(SKIN_CHANGED_EVENT, sync)
    window.addEventListener(SETTINGS_CHANGED_EVENT, sync)
    return () => {
      window.removeEventListener(SKIN_CHANGED_EVENT, sync)
      window.removeEventListener(SETTINGS_CHANGED_EVENT, sync)
    }
  }, [userId])

  const scoped = skin.pageScopes[pageKey] === true
  const customImage = validCustomImageDataUrl(skin.customImage) ? skin.customImage : undefined
  const scifi = scoped && skin.skinId !== 'default' && isScifiSkinId(skin.skinId)
  const custom = scoped && skin.skinId === 'custom' && Boolean(customImage)
  const active = scifi || custom

  useEffect(() => {
    if (!active) return undefined
    document.documentElement.dataset.skinBg = 'true'
    return () => {
      delete document.documentElement.dataset.skinBg
    }
  }, [active])

  if (!active) return null

  if (custom && customImage) {
    return (
      <div
        className="scifi-bg-layer custom-bg-layer"
        data-skin-stage="custom"
        data-custom-bg="true"
        data-skin-theme={theme}
        aria-hidden="true"
        style={{ background: theme === 'dark' ? '#1A1917' : '#FAF9F5' }}
      >
        <div
          className="custom-bg-image"
          style={{
            backgroundImage: `url("${customImage}")`,
            filter: skin.blur > 0 ? `blur(${skin.blur}px)` : undefined,
          }}
        />
        {skin.overlay > 0 && (
          <div className="scifi-bg-veil" data-scifi-veil="true" style={{ background: scifiVeil(theme, skin.overlay) }} />
        )}
      </div>
    )
  }

  return (
    <SciFiBackgroundLayer
      skinId={skin.skinId}
      theme={theme}
      pageKey={pageKey}
      pageScopes={skin.pageScopes}
      overlayOpacity={skin.overlay}
      style={skin.blur > 0 ? { filter: `blur(${skin.blur}px)`, transform: 'scale(1.02)' } : undefined}
    />
  )
}

export default SkinStage
