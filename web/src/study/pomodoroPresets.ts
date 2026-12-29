export interface PomodoroPreset {
  id: string
  name: string
  minutes: number
  rest: number
}

export interface PomodoroMixerPrefs {
  master: number
  rain: number
  cafe: number
  fire: number
  pages: number
  forest: number
}

export interface PomodoroPrefs {
  version: 1
  selectedId: string
  presets: PomodoroPreset[]
  mixer: PomodoroMixerPrefs
}

export type MixerTrack = Exclude<keyof PomodoroMixerPrefs, 'master'>

export const TRACK_IDS: MixerTrack[] = ['rain', 'cafe', 'fire', 'pages', 'forest']

export const DEFAULT_PRESETS: PomodoroPreset[] = [
  { id: 'classic', name: '经典番茄', minutes: 25, rest: 5 },
  { id: 'deep', name: '深度啃书', minutes: 45, rest: 10 },
  { id: 'sprint', name: '冲刺学习', minutes: 50, rest: 10 },
]

export const DEFAULT_MIXER: PomodoroMixerPrefs = {
  master: 0.8, rain: 0, cafe: 0, fire: 0, pages: 0, forest: 0,
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function whole(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null
}

function unit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback
}

export function defaultPomodoroPrefs(): PomodoroPrefs {
  return {
    version: 1,
    selectedId: DEFAULT_PRESETS[0].id,
    presets: DEFAULT_PRESETS.map(preset => ({ ...preset })),
    mixer: { ...DEFAULT_MIXER },
  }
}

function normalizePresets(raw: unknown): PomodoroPreset[] {
  if (!Array.isArray(raw)) return []
  const out: PomodoroPreset[] = []
  const ids = new Set<string>()
  for (const item of raw) {
    if (!record(item) || out.length >= 8) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id || id.length > 64 || !/^[A-Za-z0-9_-]+$/.test(id) || ids.has(id)) continue
    const name = typeof item.name === 'string' ? item.name.replace(/\s+/g, ' ').trim().slice(0, 24) : ''
    const minutes = whole(item.minutes, 1, 99)
    const rest = whole(item.rest, 1, 60)
    if (!name || minutes == null || rest == null) continue
    ids.add(id)
    out.push({ id, name, minutes, rest })
  }
  return out
}

function normalizeMixer(raw: unknown): PomodoroMixerPrefs {
  const source = record(raw) ? raw : {}
  return {
    master: unit(source.master, DEFAULT_MIXER.master),
    rain: unit(source.rain, DEFAULT_MIXER.rain),
    cafe: unit(source.cafe, DEFAULT_MIXER.cafe),
    fire: unit(source.fire, DEFAULT_MIXER.fire),
    pages: unit(source.pages, DEFAULT_MIXER.pages),
    forest: unit(source.forest, DEFAULT_MIXER.forest),
  }
}

/** Corrupt or older payloads fall back to the three built-in presets without touching the live round. */
export function normalizePomodoroPrefs(raw: unknown): PomodoroPrefs {
  if (!record(raw) || raw.version !== 1) return defaultPomodoroPrefs()
  const presets = normalizePresets(raw.presets)
  if (!presets.length) return defaultPomodoroPrefs()
  const selected = presets.some(preset => preset.id === raw.selectedId) ? raw.selectedId as string : presets[0].id
  return { version: 1, selectedId: selected, presets, mixer: normalizeMixer(raw.mixer) }
}

export function newPresetId(existing: PomodoroPreset[]): string {
  const used = new Set(existing.map(preset => preset.id))
  for (let attempt = 0; attempt < 20; attempt++) {
    const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10)
    const id = 'p-' + random
    if (!used.has(id)) return id
  }
  return 'p-' + Date.now().toString(36)
}
