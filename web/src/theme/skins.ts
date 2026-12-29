import type { CSSProperties } from 'react'
import '../styles/skins.css'
import { loadSettings, updateSettings } from '../views/settings/settingsStore'
import {
  DEFAULT_SCIFI_SKIN_ID, DEFAULT_SKIN_PAGES, SCIFI_SKINS, findScifiSkin, isScifiSkinId, normalizePageScopes,
  type SkinPageKey, type SkinPageScopes,
} from './backgrounds/registry'
import { SKIN_CHANGED_EVENT } from './skinEvents'
import { hydrateDesktopUiPrefs, syncDesktopUiPrefs } from './prefsBridge'

export type SkinKind = 'default' | 'scifi' | 'image'

export interface SkinPreset {
  id: string
  name: string
  subtitle: string
  codename?: string
  kind: SkinKind
  swatchCss: string
  previewStyle: CSSProperties
  defaultOverlay: number
  defaultBlur: number
  imageUrl?: string
}

export interface SkinSettings {
  skinId: string
  overlay: number
  blur: number
  customImage?: string
  customName?: string
  pageScopes: SkinPageScopes
}

export const DEFAULT_SKIN_ID = DEFAULT_SCIFI_SKIN_ID
export const CUSTOM_SKIN_ID = 'custom'
export const SKIN_STORAGE_PREFIX = 'attention_skin_v1:'
export { SKIN_CHANGED_EVENT }
export { DEFAULT_SKIN_PAGES }
export type { SkinPageKey, SkinPageScopes }
export const MAX_BG_DATA_URL = 1.8 * 1024 * 1024
export const MAX_CUSTOM_DATA_URL_LENGTH = 2_500_000
export const CUSTOM_IMAGE_DATA_URL = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/
export const MAX_OVERLAY = 0.85
export const MAX_BLUR = 16

/** Strict CSS-safe data URL check shared by storage normalization and background rendering. */
export function validCustomImageDataUrl(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_CUSTOM_DATA_URL_LENGTH &&
    !/[\r\n]/.test(value) && CUSTOM_IMAGE_DATA_URL.test(value)
}

export const CUSTOM_SKIN_DEFAULTS = { defaultOverlay: 0.42, defaultBlur: 2 }

/** Default 静谧原纸 + 10 sci-fi dynamic backgrounds, all previewed with pure CSS swatches. */
export const SKINS: SkinPreset[] = SCIFI_SKINS.map((skin) => ({
  id: skin.id,
  name: skin.name,
  subtitle: skin.subtitle,
  codename: skin.codename,
  kind: skin.id === DEFAULT_SKIN_ID ? 'default' : 'scifi',
  swatchCss: skin.swatchCss,
  previewStyle: { background: skin.swatchCss },
  defaultOverlay: skin.defaultOverlay,
  defaultBlur: 0,
}))

export function defaultSkinSettings(): SkinSettings {
  return {
    skinId: DEFAULT_SKIN_ID,
    overlay: 0,
    blur: 0,
    pageScopes: { ...DEFAULT_SKIN_PAGES },
  }
}

export function findSkin(id: string): SkinPreset | undefined {
  return SKINS.find((skin) => skin.id === id)
}

export function storageKey(userId: string): string {
  return SKIN_STORAGE_PREFIX + userId
}

function validImage(value: unknown): value is string {
  return validCustomImageDataUrl(value)
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(max, Math.max(min, n))
}

export function normalizeSkinSettings(raw: unknown, pageScopes?: Partial<Record<SkinPageKey, unknown>>): SkinSettings {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const customImage = validImage(value.customImage) ? value.customImage : undefined
  let skinId = typeof value.skinId === 'string' ? value.skinId : DEFAULT_SKIN_ID
  if (skinId === CUSTOM_SKIN_ID && !customImage) skinId = DEFAULT_SKIN_ID
  if (skinId !== CUSTOM_SKIN_ID && !isScifiSkinId(skinId)) skinId = DEFAULT_SKIN_ID
  const meta = skinId === CUSTOM_SKIN_ID ? CUSTOM_SKIN_DEFAULTS : findScifiSkin(skinId) ?? findScifiSkin(DEFAULT_SKIN_ID)!
  const defaultBlur = skinId === CUSTOM_SKIN_ID ? CUSTOM_SKIN_DEFAULTS.defaultBlur : 0
  const isDefault = skinId === DEFAULT_SKIN_ID
  return {
    skinId,
    overlay: isDefault ? 0 : clamp(value.overlay, 0, MAX_OVERLAY, meta.defaultOverlay),
    blur: isDefault ? 0 : clamp(value.blur, 0, MAX_BLUR, defaultBlur),
    pageScopes: normalizePageScopes(pageScopes),
    ...(customImage ? { customImage } : {}),
    ...(customImage && typeof value.customName === 'string' && value.customName.trim()
      ? { customName: value.customName.trim().slice(0, 80) } : {}),
  }
}

function storedScopes(userId: string | null): SkinPageScopes {
  if (!userId) return { ...DEFAULT_SKIN_PAGES }
  try {
    return normalizePageScopes(loadSettings(userId).skinScopes)
  } catch {
    return { ...DEFAULT_SKIN_PAGES }
  }
}

export function loadSkin(userId: string | null): SkinSettings {
  const pageScopes = storedScopes(userId)
  if (!userId) return { ...defaultSkinSettings(), pageScopes }
  try {
    const raw = localStorage.getItem(storageKey(userId))
    if (!raw) return { ...defaultSkinSettings(), pageScopes }
    return normalizeSkinSettings(JSON.parse(raw), pageScopes)
  } catch {
    return { ...defaultSkinSettings(), pageScopes }
  }
}

export function saveSkin(userId: string | null, settings: SkinSettings): SkinSettings {
  if (!userId) throw Error('请先登录后再保存外观设置')
  const currentScopes = storedScopes(userId)
  const normalized = normalizeSkinSettings(settings, settings.pageScopes ?? currentScopes)
  const persisted = {
    skinId: normalized.skinId,
    overlay: normalized.overlay,
    blur: normalized.blur,
    ...(normalized.customImage ? { customImage: normalized.customImage } : {}),
    ...(normalized.customName ? { customName: normalized.customName } : {}),
  }
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(persisted))
  } catch {
    throw Error('本地存储空间不足，无法保存背景图，请换用更小的图片')
  }
  // Page scopes live exclusively in settingsStore's per-user record (single source of truth).
  if (JSON.stringify(currentScopes) !== JSON.stringify(normalized.pageScopes)) {
    updateSettings(userId, { skinScopes: normalized.pageScopes })
  }
  syncDesktopUiPrefs(userId)
  return normalized
}

/** Pull desktop UI preferences (skin record) from the main process before rendering. */
export async function hydrateSkin(userId: string | null): Promise<boolean> {
  return hydrateDesktopUiPrefs(userId)
}

export function defaultsForSkin(skinId: string): Pick<SkinSettings, 'overlay' | 'blur'> {
  if (skinId === CUSTOM_SKIN_ID) {
    return { overlay: CUSTOM_SKIN_DEFAULTS.defaultOverlay, blur: CUSTOM_SKIN_DEFAULTS.defaultBlur }
  }
  if (skinId === DEFAULT_SKIN_ID) return { overlay: 0, blur: 0 }
  return { overlay: findScifiSkin(skinId)?.defaultOverlay ?? 0.3, blur: 0 }
}

export function resolvePreset(settings: SkinSettings): SkinPreset {
  const customImage = validCustomImageDataUrl(settings.customImage) ? settings.customImage : undefined
  if (settings.skinId === CUSTOM_SKIN_ID && customImage) {
    return {
      id: CUSTOM_SKIN_ID,
      name: '自定义背景图',
      subtitle: '本地图片 · 已等比压缩至 1920px 内',
      kind: 'image',
      swatchCss: `center / cover no-repeat url("${customImage}")`,
      previewStyle: { background: `center / cover no-repeat url("${customImage}")` },
      defaultOverlay: CUSTOM_SKIN_DEFAULTS.defaultOverlay,
      defaultBlur: CUSTOM_SKIN_DEFAULTS.defaultBlur,
      imageUrl: customImage,
    }
  }
  return findSkin(settings.skinId) ?? SKINS[0]
}

function veil(theme: 'light' | 'dark', overlay: number): string {
  const rgb = theme === 'dark' ? '26, 25, 23' : '250, 249, 245'
  return `rgba(${rgb}, ${Math.round(clamp(overlay, 0, MAX_OVERLAY, 0) * 100) / 100})`
}

const SKIN_PROPS = ['--skin-backdrop', '--skin-base', '--skin-veil', '--skin-blur']

export function clearSkin(root: HTMLElement = document.documentElement): void {
  delete root.dataset.skin
  for (const prop of SKIN_PROPS) root.style.removeProperty(prop)
}

/** Legacy CSS-var helper kept for older callers; sci-fi backgrounds mount via SkinStage instead. */
export function applyStoredSkin(userId: string | null, theme: 'light' | 'dark'): void {
  const root = document.documentElement
  clearSkin(root)
  if (!userId) return
  const settings = loadSkin(userId)
  const image = validCustomImageDataUrl(settings.customImage) ? settings.customImage : undefined
  if (settings.skinId !== CUSTOM_SKIN_ID || !image) return
  root.dataset.skin = CUSTOM_SKIN_ID
  root.style.setProperty('--skin-backdrop', `url("${image}")`)
  root.style.setProperty('--skin-base', theme === 'dark' ? '#1a1917' : '#faf9f5')
  root.style.setProperty('--skin-veil', veil(theme, settings.overlay))
  root.style.setProperty('--skin-blur', `${settings.blur}px`)
}

export const MAX_CUSTOM_FILE_BYTES = 30 * 1024 * 1024

/** Validate, downscale to <= 1920px wide and compress a local background image to a controlled data URL. */
export async function compressImageFile(file: File): Promise<{ dataUrl: string; name: string }> {
  if (!file || !/^image\/(?:png|jpeg|webp)$/.test(file.type)) {
    throw Error('仅支持 PNG / JPEG / WebP 图片，请更换文件')
  }
  if (file.size > MAX_CUSTOM_FILE_BYTES) {
    throw Error('图片文件过大，请选择 30 MB 以内的图片')
  }
  let objectUrl = ''
  try {
    objectUrl = URL.createObjectURL(file)
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(Error('无法读取这张图片，请更换文件'))
      el.src = objectUrl
    })
    const sourceWidth = image.naturalWidth || image.width
    const sourceHeight = image.naturalHeight || image.height
    if (!sourceWidth || !sourceHeight) throw Error('无法读取图片尺寸，请更换文件')
    const scale = Math.min(1, 1920 / sourceWidth)
    const width = Math.max(1, Math.round(sourceWidth * scale))
    const height = Math.max(1, Math.round(sourceHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw Error('当前环境不支持图片压缩')
    ctx.fillStyle = '#faf9f5'
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(image, 0, 0, width, height)
    for (const quality of [0.86, 0.76, 0.66, 0.56, 0.46, 0.36]) {
      const dataUrl = canvas.toDataURL('image/jpeg', quality)
      if (dataUrl.length < MAX_BG_DATA_URL) {
        return { dataUrl, name: (file.name || 'background.jpg').slice(0, 80) }
      }
    }
    throw Error('图片压缩后仍超过 1.8 MB，请更换更小的图片')
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl)
  }
}
