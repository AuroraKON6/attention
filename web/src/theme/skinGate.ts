import { useEffect, useState } from 'react'
import type { SkinPageKey } from './backgrounds/types'
import { SETTINGS_CHANGED_EVENT, SKIN_CHANGED_EVENT } from './skinEvents'

const SKIN_KEY_PREFIX = 'attention_skin_v1:'
const SETTINGS_KEY_PREFIX = 'attention.settings.v1:'

function readRecord(key: string): Record<string, unknown> | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

/**
 * Cheap localStorage gate used by the shell entry. It never imports the skin
 * registry or any background engine, so cold pages with a disabled scope stay
 * at zero extra bytes. Real validation happens inside the lazy SkinStage.
 */
export function activeSkinForPage(userId: string | null | undefined, pageKey: SkinPageKey): string | null {
  if (!userId) return null
  const skin = readRecord(SKIN_KEY_PREFIX + userId)
  const skinId = typeof skin?.skinId === 'string' ? skin.skinId : 'default'
  if (!skinId || skinId === 'default') return null
  if (skinId === 'custom' && typeof skin?.customImage !== 'string') return null
  const settings = readRecord(SETTINGS_KEY_PREFIX + userId)
  const scopes = settings?.skinScopes && typeof settings.skinScopes === 'object'
    ? settings.skinScopes as Record<string, unknown> : null
  const on = typeof scopes?.[pageKey] === 'boolean' ? scopes[pageKey] === true : pageKey === 'index'
  return on ? skinId : null
}

export function useActiveSkin(userId: string | null | undefined, pageKey: SkinPageKey): string | null {
  const [skinId, setSkinId] = useState<string | null>(() => activeSkinForPage(userId, pageKey))
  useEffect(() => {
    const sync = () => setSkinId(activeSkinForPage(userId, pageKey))
    sync()
    window.addEventListener('storage', sync)
    window.addEventListener(SKIN_CHANGED_EVENT, sync)
    window.addEventListener(SETTINGS_CHANGED_EVENT, sync)
    return () => {
      window.removeEventListener('storage', sync)
      window.removeEventListener(SKIN_CHANGED_EVENT, sync)
      window.removeEventListener(SETTINGS_CHANGED_EVENT, sync)
    }
  }, [userId, pageKey])
  return skinId
}
