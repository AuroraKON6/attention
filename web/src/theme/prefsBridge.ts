import { normalizePomodoroPrefs, type PomodoroPrefs } from '../study/pomodoroPresets'

export interface DesktopUiBridge {
  uiPrefsLoad?: (userId: string) => Promise<unknown>
  uiPrefsSave?: (userId: string, data: unknown) => Promise<unknown>
}

const SKIN_PREFIX = 'attention_skin_v1:'
const SETTINGS_PREFIX = 'attention.settings.v1:'
const ONBOARDING_PREFIX = 'attention.onboarding.v1:'
export const POMODORO_PREFIX = 'attention.pomodoro.v1:'

export interface DesktopUiPrefs {
  version: 1
  skin?: Record<string, unknown>
  settings?: Record<string, unknown>
  onboarding?: Record<string, unknown>
  pomodoro?: PomodoroPrefs
}

type PrefField = 'skin' | 'settings' | 'onboarding' | 'pomodoro'
const FIELDS: { field: PrefField; prefix: string }[] = [
  { field: 'skin', prefix: SKIN_PREFIX },
  { field: 'settings', prefix: SETTINGS_PREFIX },
  { field: 'onboarding', prefix: ONBOARDING_PREFIX },
  { field: 'pomodoro', prefix: POMODORO_PREFIX },
]

const hydrated = new Set<string>()
const inflight = new Map<string, Promise<boolean>>()

function bridge(): DesktopUiBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as Window & { attentionDesktop?: DesktopUiBridge }).attentionDesktop
}

function plain(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readRecord(key: string): Record<string, unknown> | undefined {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return undefined
    const parsed: unknown = JSON.parse(raw)
    return plain(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Snapshot the three per-user localStorage records synced to the Electron main process. */
export function readDesktopUiPrefs(userId: string): DesktopUiPrefs {
  const payload: DesktopUiPrefs = { version: 1 }
  const skin = readRecord(SKIN_PREFIX + userId)
  const settings = readRecord(SETTINGS_PREFIX + userId)
  const onboarding = readRecord(ONBOARDING_PREFIX + userId)
  if (skin) payload.skin = skin
  if (settings) payload.settings = settings
  if (onboarding) payload.onboarding = onboarding
  const pomodoro = readRecord(POMODORO_PREFIX + userId)
  if (pomodoro) payload.pomodoro = normalizePomodoroPrefs(pomodoro)
  return payload
}

/** The main-process ui-prefs store is the single source of truth: overwrite local records with it. */
export function applyDesktopUiPrefs(userId: string, raw: unknown): boolean {
  if (!plain(raw)) return false
  let changed = false
  for (const { field, prefix } of FIELDS) {
    const key = prefix + userId
    const value = raw[field]
    try {
      if (plain(value)) {
        const normalized = field === 'pomodoro' ? normalizePomodoroPrefs(value) : value
        const next = JSON.stringify(normalized)
        if (localStorage.getItem(key) !== next) { localStorage.setItem(key, next); changed = true }
      } else if (localStorage.getItem(key) != null) {
        localStorage.removeItem(key)
        changed = true
      }
    } catch { /* storage unavailable */ }
  }
  return changed
}

function notify(userId: string): void {
  window.dispatchEvent(new CustomEvent('attention:skin-changed', { detail: { userId } }))
  window.dispatchEvent(new CustomEvent('attention:settings-changed', { detail: { userId } }))
  window.dispatchEvent(new CustomEvent('attention:pomodoro-changed', { detail: { userId } }))
}

function hasMainRecords(raw: unknown): boolean {
  return plain(raw) && FIELDS.some(({ field }) => plain(raw[field]))
}

function isEmptyMain(raw: unknown): boolean {
  return raw === null || raw === undefined || (plain(raw) && !hasMainRecords(raw))
}

export function syncDesktopUiPrefs(userId: string | null | undefined): void {
  if (!userId) return
  const api = bridge()
  if (typeof api?.uiPrefsSave !== 'function') return
  // Never push reused-port localStorage back to the main process before hydration completes.
  if (!hydrated.has(userId)) return
  try {
    void Promise.resolve(api.uiPrefsSave(userId, readDesktopUiPrefs(userId))).catch(() => {})
  } catch { /* best effort */ }
}

export function hydrateDesktopUiPrefs(userId: string | null | undefined): Promise<boolean> {
  if (!userId) return Promise.resolve(false)
  const api = bridge()
  if (typeof api?.uiPrefsLoad !== 'function') return Promise.resolve(false)
  if (hydrated.has(userId)) return Promise.resolve(false)
  const pending = inflight.get(userId)
  if (pending) return pending
  const run = (async () => {
    try {
      const raw = await api.uiPrefsLoad!(userId)
      if (hasMainRecords(raw)) {
        const changed = applyDesktopUiPrefs(userId, raw)
        hydrated.add(userId)
        if (changed) notify(userId)
        return changed
      }
      if (!isEmptyMain(raw)) return false
      // Desktop main-process ui-prefs is the only source of truth: never backfill reused-port localStorage.
      const changed = applyDesktopUiPrefs(userId, {})
      hydrated.add(userId)
      if (changed) notify(userId)
      return changed
    } catch {
      return false
    } finally {
      inflight.delete(userId)
    }
  })()
  inflight.set(userId, run)
  return run
}

export function readPomodoroPrefs(userId: string): PomodoroPrefs {
  return normalizePomodoroPrefs(readRecord(POMODORO_PREFIX + userId))
}

export function writePomodoroPrefs(userId: string, prefs: unknown): PomodoroPrefs {
  const normalized = normalizePomodoroPrefs(prefs)
  try {
    localStorage.setItem(POMODORO_PREFIX + userId, JSON.stringify(normalized))
  } catch { /* storage unavailable */ }
  syncDesktopUiPrefs(userId)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('attention:pomodoro-changed', { detail: { userId } }))
  }
  return normalized
}
