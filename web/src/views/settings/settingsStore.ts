import { useCallback, useEffect, useState } from 'react'
import { DEFAULT_SKIN_PAGES, normalizePageScopes, type SkinPageScopes } from '../../theme/backgrounds/registry'
import { SETTINGS_CHANGED_EVENT } from '../../theme/skinEvents'
import { hydrateDesktopUiPrefs, syncDesktopUiPrefs } from '../../theme/prefsBridge'

export type DefaultSpace = 'learn' | 'index' | 'graph' | 'review' | 'today'
export type ExplainStyle = 'intuitive' | 'concise' | 'example' | 'exam'
export type PluginId = 'obsidian' | 'reader' | 'vibe' | 'studio' | 'fsrs' | 'orb3d' | 'gloss'

export type SkinScopePrefs = SkinPageScopes

export interface UserSettings {
  defaultSpace: DefaultSpace
  showPrereqGraph: boolean
  plugins: Record<PluginId, boolean>
  agentModel: string
  conceptLimit: number
  explainStyle: ExplainStyle
  voiceInput: boolean
  ttsEnabled: boolean
  streaming: boolean
  pomodoroNotify: boolean
  fsrsNotify: boolean
  reviewReminderTime: string
  skinScopes: SkinScopePrefs
}

export const SETTINGS_KEY_PREFIX = 'attention.settings.v1:'
export const ONBOARDING_KEY_PREFIX = 'attention.onboarding.v1:'

export const DEFAULT_SETTINGS: UserSettings = {
  defaultSpace: 'learn',
  showPrereqGraph: true,
  plugins: {
    obsidian: true,
    reader: true,
    vibe: true,
    studio: true,
    fsrs: true,
    orb3d: true,
    gloss: true,
  },
  agentModel: '',
  conceptLimit: 20,
  explainStyle: 'intuitive',
  voiceInput: true,
  ttsEnabled: true,
  streaming: true,
  pomodoroNotify: true,
  fsrsNotify: true,
  reviewReminderTime: '20:00',
  skinScopes: { ...DEFAULT_SKIN_PAGES },
}

export interface PluginMeta {
  id: PluginId
  name: string
  badge: string
  description: string
}

export const PLUGINS: PluginMeta[] = [
  { id: 'obsidian', name: 'Obsidian 双向导入导出', badge: 'Markdown', description: '导入 `.md` 与 Obsidian 文件夹，导出兼容双链的 Markdown 笔记。' },
  { id: 'reader', name: '三合一阅读器增强', badge: 'PDF · 网页 · 视频', description: '在同一阅读器中解析 PDF、网页文章与视频字幕，保留原文定位。' },
  { id: 'vibe', name: 'Vibe 交互式图解', badge: 'AI 图解', description: '把一个问题拆成可交互的 SVG 图解与小测，适合先建立直觉。' },
  { id: 'studio', name: 'Studio 创作台', badge: '10 类作品', description: '基于笔记与资料生成播客、PPT、漫画、思维导图与闪卡等作品。' },
  { id: 'fsrs', name: 'FSRS-6 遗忘曲线', badge: '间隔复习', description: '按目标留存 90% 安排每日到期知识点，在快要忘记时准时出现。' },
  { id: 'orb3d', name: '3D 动态球伴学', badge: '实验', description: '在伴学模式中展示实时频谱响应的动态光球与可选 3D 角色舞台。' },
  { id: 'gloss', name: '划词 AI 解释', badge: '随文讲解', description: '选中笔记文字即可原位解释、遮罩复述或侧栏追问，不打断阅读。' },
]

export const EXPLAIN_STYLES: { id: ExplainStyle; label: string; hint: string }[] = [
  { id: 'intuitive', label: '循循善诱', hint: '先讲直觉，再给例子，适合第一次接触' },
  { id: 'concise', label: '简洁直给', hint: '先给结论与要点，再补充依据' },
  { id: 'example', label: '举例类比', hint: '多用生活类比和对照例子帮助理解' },
  { id: 'exam', label: '考点导向', hint: '突出定义、条件、易错点与考查方式' },
]

export const DEFAULT_SPACES: { id: DefaultSpace; label: string }[] = [
  { id: 'learn', label: '工作台' },
  { id: 'index', label: '全库 AI' },
  { id: 'graph', label: '知识图谱' },
  { id: 'today', label: '今日' },
  { id: 'review', label: '复习' },
]

const SPACE_IDS = new Set<DefaultSpace>(DEFAULT_SPACES.map((item) => item.id))
const STYLE_IDS = new Set<ExplainStyle>(EXPLAIN_STYLES.map((item) => item.id))
const PLUGIN_IDS = PLUGINS.map((item) => item.id)

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function normalizeTime(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value) ? value : fallback
}

export function normalizeSettings(raw: unknown): UserSettings {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const pluginsRaw = value.plugins && typeof value.plugins === 'object' ? (value.plugins as Record<string, unknown>) : {}
  const scopesRaw = value.skinScopes && typeof value.skinScopes === 'object' ? (value.skinScopes as Record<string, unknown>) : {}
  const limit = typeof value.conceptLimit === 'number' && Number.isFinite(value.conceptLimit)
    ? Math.round(value.conceptLimit) : DEFAULT_SETTINGS.conceptLimit
  const plugins = { ...DEFAULT_SETTINGS.plugins }
  for (const id of PLUGIN_IDS) plugins[id] = bool(pluginsRaw[id], DEFAULT_SETTINGS.plugins[id])
  return {
    defaultSpace: SPACE_IDS.has(value.defaultSpace as DefaultSpace)
      ? (value.defaultSpace as DefaultSpace) : DEFAULT_SETTINGS.defaultSpace,
    showPrereqGraph: bool(value.showPrereqGraph, DEFAULT_SETTINGS.showPrereqGraph),
    plugins,
    agentModel: typeof value.agentModel === 'string' ? value.agentModel.slice(0, 128) : '',
    conceptLimit: Math.max(0, Math.min(200, limit)),
    explainStyle: STYLE_IDS.has(value.explainStyle as ExplainStyle)
      ? (value.explainStyle as ExplainStyle) : DEFAULT_SETTINGS.explainStyle,
    voiceInput: bool(value.voiceInput, DEFAULT_SETTINGS.voiceInput),
    ttsEnabled: bool(value.ttsEnabled, DEFAULT_SETTINGS.ttsEnabled),
    streaming: bool(value.streaming, DEFAULT_SETTINGS.streaming),
    pomodoroNotify: bool(value.pomodoroNotify, DEFAULT_SETTINGS.pomodoroNotify),
    fsrsNotify: bool(value.fsrsNotify, DEFAULT_SETTINGS.fsrsNotify),
    reviewReminderTime: normalizeTime(value.reviewReminderTime, DEFAULT_SETTINGS.reviewReminderTime),
    skinScopes: normalizePageScopes(scopesRaw),
  }
}

export function settingsKey(userId?: string | null): string {
  return SETTINGS_KEY_PREFIX + (userId || 'guest')
}

export function onboardingKey(userId?: string | null): string {
  return ONBOARDING_KEY_PREFIX + (userId || 'guest')
}

export function loadSettings(userId?: string | null): UserSettings {
  try {
    const raw = localStorage.getItem(settingsKey(userId))
    return raw ? normalizeSettings(JSON.parse(raw) as unknown) : { ...DEFAULT_SETTINGS, plugins: { ...DEFAULT_SETTINGS.plugins }, skinScopes: { ...DEFAULT_SETTINGS.skinScopes } }
  } catch {
    return { ...DEFAULT_SETTINGS, plugins: { ...DEFAULT_SETTINGS.plugins }, skinScopes: { ...DEFAULT_SETTINGS.skinScopes } }
  }
}

type Listener = (settings: UserSettings) => void
const listeners = new Map<string, Set<Listener>>()

function emit(key: string, settings: UserSettings): void {
  listeners.get(key)?.forEach((listener) => {
    try { listener(settings) } catch { /* one broken listener must not block the rest */ }
  })
}

export function saveSettings(userId: string | null | undefined, next: UserSettings): UserSettings {
  const normalized = normalizeSettings(next)
  const key = settingsKey(userId)
  try { localStorage.setItem(key, JSON.stringify(normalized)) } catch { /* storage unavailable */ }
  syncDesktopUiPrefs(userId)
  emit(key, normalized)
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent(SETTINGS_CHANGED_EVENT, { detail: { userId: userId ?? null } }))
    } catch { /* non-browser */ }
  }
  return normalized
}

export function updateSettings(userId: string | null | undefined, patch: Partial<UserSettings>): UserSettings {
  return saveSettings(userId, { ...loadSettings(userId), ...patch })
}

export function useUserSettings(userId?: string | null) {
  const [settings, setSettings] = useState<UserSettings>(() => loadSettings(userId))
  useEffect(() => {
    let active = true
    const sync = () => { if (active) setSettings(loadSettings(userId)) }
    sync()
    if (userId) void hydrateDesktopUiPrefs(userId).then((changed) => { if (changed) sync() })
    const key = settingsKey(userId)
    let set = listeners.get(key)
    if (!set) listeners.set(key, (set = new Set()))
    const listener: Listener = (next) => setSettings(next)
    set.add(listener)
    return () => {
      active = false
      set!.delete(listener)
      if (!set!.size) listeners.delete(key)
    }
  }, [userId])
  const update = useCallback((patch: Partial<UserSettings>) => {
    setSettings(updateSettings(userId, patch))
  }, [userId])
  return { settings, update }
}

export interface OnboardingState {
  visited: string[]
}

export function loadOnboarding(userId?: string | null): OnboardingState {
  try {
    const raw = JSON.parse(localStorage.getItem(onboardingKey(userId)) ?? 'null') as { visited?: unknown } | null
    const visited = Array.isArray(raw?.visited)
      ? raw!.visited.filter((item): item is string => typeof item === 'string').slice(0, 40)
      : []
    return { visited }
  } catch {
    return { visited: [] }
  }
}

export function saveOnboarding(userId: string | null | undefined, state: OnboardingState): OnboardingState {
  const normalized: OnboardingState = {
    visited: [...new Set(state.visited.filter((item) => typeof item === 'string'))].slice(0, 40),
  }
  try { localStorage.setItem(onboardingKey(userId), JSON.stringify(normalized)) } catch { /* storage unavailable */ }
  syncDesktopUiPrefs(userId)
  return normalized
}

/** Pull desktop preferences from the main process into localStorage before rendering. */
export async function hydrateSettings(userId: string | null | undefined): Promise<boolean> {
  return hydrateDesktopUiPrefs(userId)
}

export function recordOnboardingVisit(userId: string | null | undefined, visit: string): void {
  if (!userId || !visit) return
  const state = loadOnboarding(userId)
  if (state.visited.includes(visit)) return
  saveOnboarding(userId, { visited: [...state.visited, visit] })
}
