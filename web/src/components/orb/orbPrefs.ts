import { useEffect, useState } from 'react'

export type OrbSkin = 'signal' | 'crystal' | 'strands'
export type CrystalPreset = 'plasma' | 'aurora' | 'nebula' | 'ember' | 'frost' | 'solar' | 'eclipse' | 'abyss'

export interface OrbPrefs {
  skin: OrbSkin
  color: string
  highlight: string
  crystalPreset: CrystalPreset
}

export interface OrbScheme {
  id: string
  label: string
  color: string
  highlight: string
}

export const ORB_SKINS: { id: OrbSkin; label: string; hint: string }[] = [
  { id: 'signal', label: '云雾球', hint: '流体云雾' },
  { id: 'crystal', label: '晶格球', hint: '尘光星核' },
  { id: 'strands', label: '光丝球', hint: '光带环绕' },
]

export const ORB_SCHEMES: OrbScheme[] = [
  { id: 'star', label: '星海蓝', color: '#2852f5', highlight: '#7ec9ff' },
  { id: 'clay', label: '陶土暖橘', color: '#c96442', highlight: '#f5b78a' },
  { id: 'aurora', label: '极光青', color: '#0ea5e9', highlight: '#5eead4' },
  { id: 'nebula', label: '星云紫', color: '#7c3aed', highlight: '#e879f9' },
  { id: 'jade', label: '翡翠绿', color: '#059669', highlight: '#6ee7b7' },
  { id: 'rose', label: '玫瑰粉', color: '#e11d48', highlight: '#fda4af' },
  { id: 'amber', label: '琥珀金', color: '#d97706', highlight: '#fde68a' },
]

export const CRYSTAL_PRESET_CHOICES: { id: CrystalPreset; label: string; color: string }[] = [
  { id: 'plasma', label: '等离子', color: '#F25BD0' },
  { id: 'aurora', label: '极光', color: '#5CFFC8' },
  { id: 'nebula', label: '星云', color: '#9478FF' },
  { id: 'ember', label: '余烬', color: '#FF8A2A' },
  { id: 'frost', label: '霜白', color: '#BFE6FF' },
  { id: 'solar', label: '日冕', color: '#FFD36E' },
  { id: 'eclipse', label: '蚀影', color: '#FFFFFF' },
  { id: 'abyss', label: '深渊', color: '#3F7BFF' },
]

export const DEFAULT_ORB_PREFS: OrbPrefs = {
  skin: 'signal',
  color: '#2852f5',
  highlight: '#7ec9ff',
  crystalPreset: 'plasma',
}

const SKINS = new Set<OrbSkin>(ORB_SKINS.map((s) => s.id))
const PRESETS = new Set<CrystalPreset>(CRYSTAL_PRESET_CHOICES.map((p) => p.id))
const HEX = /^#[0-9a-f]{6}$/i

export function orbPrefsKey(userId?: string | null): string {
  return `lumina:orb-prefs:${userId || 'guest'}`
}

function hex(value: unknown, fallback: string): string {
  return typeof value === 'string' && HEX.test(value) ? value.toLowerCase() : fallback
}

export function sanitizeOrbPrefs(raw: unknown): OrbPrefs {
  const data = (raw && typeof raw === 'object' ? raw : {}) as Partial<OrbPrefs>
  return {
    skin: SKINS.has(data.skin as OrbSkin) ? (data.skin as OrbSkin) : DEFAULT_ORB_PREFS.skin,
    color: hex(data.color, DEFAULT_ORB_PREFS.color),
    highlight: hex(data.highlight, DEFAULT_ORB_PREFS.highlight),
    crystalPreset: PRESETS.has(data.crystalPreset as CrystalPreset)
      ? (data.crystalPreset as CrystalPreset)
      : DEFAULT_ORB_PREFS.crystalPreset,
  }
}

export function loadOrbPrefs(userId?: string | null): OrbPrefs {
  try {
    const raw = localStorage.getItem(orbPrefsKey(userId))
    return raw ? sanitizeOrbPrefs(JSON.parse(raw)) : { ...DEFAULT_ORB_PREFS }
  } catch {
    return { ...DEFAULT_ORB_PREFS }
  }
}

type Listener = (prefs: OrbPrefs) => void
const listeners = new Map<string, Set<Listener>>()
let storageBound = false

function emit(key: string, prefs: OrbPrefs) {
  listeners.get(key)?.forEach((fn) => {
    try {
      fn(prefs)
    } catch {
      /* one broken listener must not block the others */
    }
  })
}

function bindStorage() {
  if (storageBound || typeof window === 'undefined') return
  storageBound = true
  window.addEventListener('storage', (event) => {
    if (!event.key || !listeners.has(event.key)) return
    let prefs: OrbPrefs
    try {
      prefs = event.newValue ? sanitizeOrbPrefs(JSON.parse(event.newValue)) : { ...DEFAULT_ORB_PREFS }
    } catch {
      prefs = { ...DEFAULT_ORB_PREFS }
    }
    emit(event.key, prefs)
  })
}

export function subscribeOrbPrefs(userId: string | null | undefined, listener: Listener): () => void {
  const key = orbPrefsKey(userId)
  bindStorage()
  let set = listeners.get(key)
  if (!set) listeners.set(key, (set = new Set()))
  set.add(listener)
  return () => {
    set!.delete(listener)
    if (!set!.size) listeners.delete(key)
  }
}

export function saveOrbPrefs(userId: string | null | undefined, patch: Partial<OrbPrefs>): OrbPrefs {
  const key = orbPrefsKey(userId)
  const next = sanitizeOrbPrefs({ ...loadOrbPrefs(userId), ...patch })
  try {
    localStorage.setItem(key, JSON.stringify(next))
  } catch {
    /* storage may be unavailable in privacy mode; still update listeners */
  }
  emit(key, next)
  return next
}

export function resetOrbPrefs(userId: string | null | undefined): OrbPrefs {
  return saveOrbPrefs(userId, DEFAULT_ORB_PREFS)
}

export function useOrbPrefs(userId?: string | null): OrbPrefs {
  const [prefs, setPrefs] = useState<OrbPrefs>(() => loadOrbPrefs(userId))
  useEffect(() => {
    setPrefs(loadOrbPrefs(userId))
    return subscribeOrbPrefs(userId, setPrefs)
  }, [userId])
  return prefs
}
