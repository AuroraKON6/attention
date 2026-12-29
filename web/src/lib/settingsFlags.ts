import { useEffect, useState } from 'react'

const PREFIX = 'attention.settings.v1:'
const PLUGIN_DEFAULTS: Record<string, boolean> = {
  obsidian: true, reader: true, vibe: true, studio: true, fsrs: true, orb3d: true, gloss: true,
}

function readRecord(userId?: string | null): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(PREFIX + (userId || 'guest'))
    const parsed: unknown = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

/** Read one saved settings preference without importing the full settings/registry modules. */
export function readSettingRaw<T>(userId: string | null | undefined, key: string, fallback: T): T {
  const value = readRecord(userId)[key]
  return value === undefined ? fallback : value as T
}

export function pluginEnabledFor(userId: string | null | undefined, id: string): boolean {
  const plugins = readRecord(userId).plugins
  const map = plugins && typeof plugins === 'object' ? plugins as Record<string, unknown> : {}
  return typeof map[id] === 'boolean' ? map[id] === true : PLUGIN_DEFAULTS[id] === true
}

function subscribe(run: () => void): () => void {
  window.addEventListener('attention:settings-changed', run)
  window.addEventListener('storage', run)
  return () => {
    window.removeEventListener('attention:settings-changed', run)
    window.removeEventListener('storage', run)
  }
}

export function useSettingValue<T>(userId: string | null | undefined, key: string, fallback: T): T {
  const [value, setValue] = useState<T>(() => readSettingRaw(userId, key, fallback))
  useEffect(() => {
    const sync = () => setValue(readSettingRaw(userId, key, fallback))
    sync()
    return subscribe(sync)
  }, [userId, key, fallback])
  return value
}

export function usePluginEnabled(userId: string | null | undefined, id: string): boolean {
  const [on, setOn] = useState(() => pluginEnabledFor(userId, id))
  useEffect(() => {
    const sync = () => setOn(pluginEnabledFor(userId, id))
    sync()
    return subscribe(sync)
  }, [userId, id])
  return on
}

/** Jump from any feature surface to a settings-center section. */
export function openSettingsSection(section: string): void {
  if (typeof window === 'undefined') return
  if (window.location.hash.startsWith('#/settings')) {
    window.dispatchEvent(new CustomEvent('attention:open-settings-section', { detail: section }))
    return
  }
  try {
    sessionStorage.setItem('attention.settings.return', window.location.hash || '#/learn')
  } catch { /* storage unavailable */ }
  window.location.hash = '/settings?section=' + encodeURIComponent(section)
}
