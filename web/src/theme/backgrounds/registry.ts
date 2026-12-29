import type { SkinPageKey, SkinPageScopes } from './types'

export type { SkinPageKey, SkinPageScopes }

export interface ScifiSkinMeta {
  id: string
  name: string
  subtitle: string
  codename: string
  /** Lightweight CSS gradient for picker preview cards — never mounts WebGL. */
  swatchCss: string
  defaultOverlay: number
}

export const SCIFI_SKINS = [
  {
    id: 'default',
    name: '静谧原纸',
    subtitle: '默认暖纸与墨色 · 无动效',
    codename: 'OriginalPaper',
    swatchCss: 'linear-gradient(145deg, #faf9f5 0%, #f3ede2 55%, #ece2d2 100%)',
    defaultOverlay: 0,
  },
  {
    id: 'quantum-glitch',
    name: '量子编码瀑',
    subtitle: '字符脉冲矩阵 · MatrixCascade',
    codename: 'MatrixCascade',
    swatchCss: 'radial-gradient(70% 60% at 20% 18%, #f3d7b8 0%, transparent 62%), radial-gradient(55% 50% at 82% 78%, #9fc3bd 0%, transparent 66%), linear-gradient(150deg, #faf9f5 0%, #eadfce 55%, #3a2b22 100%)',
    defaultOverlay: 0.28,
  },
  {
    id: 'faulty-terminal',
    name: '异常终端信号',
    subtitle: '复古 CRT 故障频段 · SignalGrid',
    codename: 'SignalGrid',
    swatchCss: 'radial-gradient(72% 60% at 50% 48%, #edd6bb 0%, transparent 64%), repeating-linear-gradient(0deg, rgba(138, 75, 50, 0.22) 0 1px, transparent 1px 4px), linear-gradient(160deg, #faf9f5 0%, #dec7ae 100%)',
    defaultOverlay: 0.3,
  },
  {
    id: 'gravity-dots',
    name: '引力透镜点阵',
    subtitle: '指针重力畸变 · OrbitalDots',
    codename: 'OrbitalDots',
    swatchCss: 'radial-gradient(circle at 34% 38%, #d99a6c 0 9%, transparent 10%), radial-gradient(circle at 66% 60%, #7b9d97 0 12%, transparent 13%), linear-gradient(145deg, #faf9f5 0%, #ecd9c8 52%, #2b2438 100%)',
    defaultOverlay: 0.32,
  },
  {
    id: 'gravity-contour',
    name: '引力等高线',
    subtitle: '深空星图脉冲波纹 · ContourLines',
    codename: 'ContourLines',
    swatchCss: 'repeating-radial-gradient(circle at 50% 60%, rgba(182, 107, 78, 0.45) 0 2px, transparent 2px 14px), radial-gradient(62% 52% at 50% 58%, #e7b591 0%, transparent 68%), linear-gradient(160deg, #faf9f5 0%, #e3cdb7 58%, #1d1a22 100%)',
    defaultOverlay: 0.28,
  },
  {
    id: 'aurora-waves',
    name: '深空极光波',
    subtitle: '流体光线涟漪海 · AuroraVeil',
    codename: 'AuroraVeil',
    swatchCss: 'radial-gradient(70% 55% at 24% 62%, #e0a079 0%, transparent 66%), radial-gradient(65% 50% at 78% 36%, #6ea39d 0%, transparent 68%), linear-gradient(150deg, #faf9f5 0%, #e8d6c6 48%, #2c2a5e 100%)',
    defaultOverlay: 0.32,
  },
  {
    id: 'ghost-fibers',
    name: '幽灵光丝网络',
    subtitle: '神经突触意识脉络 · SilkFibers',
    codename: 'SilkFibers',
    swatchCss: 'radial-gradient(55% 48% at 42% 46%, #d3916f 0%, transparent 66%), radial-gradient(50% 45% at 72% 60%, #d9b07a 0%, transparent 68%), linear-gradient(145deg, #faf9f5 0%, #e9d7c6 46%, #322a4c 100%)',
    defaultOverlay: 0.34,
  },
  {
    id: 'dimension-waves',
    name: '维度几何波',
    subtitle: '多维几何谐振场 · PrismWaves',
    codename: 'PrismWaves',
    swatchCss: 'repeating-conic-gradient(from 30deg at 50% 52%, rgba(201, 126, 90, 0.5) 0 12deg, transparent 12deg 30deg), radial-gradient(58% 50% at 50% 54%, #e8c29a 0%, transparent 68%), linear-gradient(160deg, #faf9f5 0%, #e4d0bb 52%, #27243a 100%)',
    defaultOverlay: 0.3,
  },
  {
    id: 'harmonic-waves',
    name: '共振谐波纹',
    subtitle: '声学驻波干涉场 · HarmonicGrid',
    codename: 'HarmonicGrid',
    swatchCss: 'repeating-radial-gradient(circle at 46% 52%, rgba(166, 93, 67, 0.42) 0 2px, transparent 2px 12px), radial-gradient(60% 55% at 46% 52%, #e2b58a 0%, transparent 68%), linear-gradient(155deg, #faf9f5 0%, #e6d3c0 58%, #28221e 100%)',
    defaultOverlay: 0.3,
  },
  {
    id: 'hyper-slats',
    name: '超维光栅阵',
    subtitle: '微型光栅精密律动 · LightSlats',
    codename: 'LightSlats',
    swatchCss: 'repeating-linear-gradient(90deg, rgba(182, 116, 85, 0.52) 0 9px, transparent 9px 16px), radial-gradient(58% 52% at 52% 50%, #edc59c 0%, transparent 68%), linear-gradient(160deg, #faf9f5 0%, #e7d3bf 56%, #2a2334 100%)',
    defaultOverlay: 0.32,
  },
  {
    id: 'nebula-ascii',
    name: '星云字符场',
    subtitle: '字符渐变星云矩阵 · StarfieldText',
    codename: 'StarfieldText',
    swatchCss: 'radial-gradient(62% 55% at 50% 60%, #e3a66e 0%, transparent 66%), radial-gradient(52% 45% at 30% 28%, #7c9f99 0%, transparent 68%), linear-gradient(150deg, #faf9f5 0%, #e4d2bf 50%, #232546 100%)',
    defaultOverlay: 0.3,
  },
] as const satisfies readonly ScifiSkinMeta[]

export type ScifiSkinId = (typeof SCIFI_SKINS)[number]['id']

export const DEFAULT_SCIFI_SKIN_ID: ScifiSkinId = 'default'
export const SCIFI_SKIN_IDS: ScifiSkinId[] = SCIFI_SKINS.map((skin) => skin.id)

export const SKIN_PAGE_KEYS: SkinPageKey[] = ['index', 'learn', 'graph', 'today', 'review']

export const DEFAULT_SKIN_PAGES: Record<SkinPageKey, boolean> = {
  index: true,
  learn: false,
  graph: false,
  today: false,
  review: false,
}

export function findScifiSkin(id: string): (typeof SCIFI_SKINS)[number] | undefined {
  return SCIFI_SKINS.find((skin) => skin.id === id)
}

export function isScifiSkinId(id: string): id is ScifiSkinId {
  return SCIFI_SKIN_IDS.includes(id as ScifiSkinId)
}

export function normalizePageScopes(scopes?: Partial<Record<SkinPageKey, unknown>>): SkinPageScopes {
  const pick = (key: SkinPageKey): boolean =>
    typeof scopes?.[key] === 'boolean' ? scopes[key] === true : DEFAULT_SKIN_PAGES[key]
  return { index: pick('index'), learn: pick('learn'), graph: pick('graph'), today: pick('today'), review: pick('review') }
}

export function swatchForSkin(id: string): string {
  return findScifiSkin(id)?.swatchCss ?? SCIFI_SKINS[0].swatchCss
}

export function scifiSkinOptions(): ScifiSkinMeta[] {
  return SCIFI_SKINS.map((skin) => ({ ...skin }))
}
