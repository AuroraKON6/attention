import type { JobMode, StudioKind, WorkStatus } from '../../../api/v3_studio'

export type QuestionType = 'single' | 'multiple' | 'fill' | 'short'
export type Difficulty = 'easy' | 'medium' | 'hard'
export type AudioOptions = { format: 'deep' | 'summary' | 'immersive'; duration: 'short' | 'default' | 'long'; language: string }
export type SlidesOptions = {
  format: 'detailed' | 'presentation'; visual_mode: 'editorial' | 'illustrated'
  theme: 'warm_paper' | 'charcoal' | 'academic' | 'mint'; page_count: number
  duration_minutes: number | null; review_outline: boolean; use_image_model: boolean; language: string
}
export type VideoOptions = {
  format: 'brief' | 'explainer'; visual_style: 'auto' | 'custom' | 'classic' | 'whiteboard' | 'cute' | 'anime'
  review_notes: boolean; language: string
}
export type MindmapOptions = { language: string }
export type ReportOptions = {
  format: 'interactive' | 'document'
  template: 'learning_overview' | 'custom' | 'brief' | 'guide' | 'blog' | 'technical_spec' | 'runbook' | 'concept' | 'problem_solving'
  language: string
}
export type FlashcardsOptions = { count: 'less' | 'standard' | 'more'; difficulty: Difficulty; include_images: boolean; language: string }
export type QuizOptions = {
  count: 'less' | 'standard' | 'more'; difficulty: Difficulty; include_images: boolean
  question_types: QuestionType[]; language: string
}
export type InfographicOptions = {
  orientation: 'landscape' | 'portrait' | 'square'
  visual_style: 'auto' | 'cute' | 'clay' | 'sketch' | 'anime'
  detail: 'concise' | 'standard' | 'detailed'; use_image_model: boolean; language: string
}
export type WebsiteOptions = { language: string }
export type ComicOptions = { style: 'auto' | 'watercolor' | 'manga' | 'flat' | 'clay'; panels: number; language: string }

export type StudioOptionsMap = {
  audio: AudioOptions; slides: SlidesOptions; video: VideoOptions; mindmap: MindmapOptions; report: ReportOptions
  flashcards: FlashcardsOptions; quiz: QuizOptions; infographic: InfographicOptions; website: WebsiteOptions; comic: ComicOptions
}
export type StudioOptions = StudioOptionsMap[StudioKind]

export const LANGUAGES = [
  { id: 'zh-CN', label: '中文（简体）' }, { id: 'zh-TW', label: '中文（繁體）' }, { id: 'en', label: 'English' },
  { id: 'ja', label: '日本語' }, { id: 'ko', label: '한국어' }, { id: 'fr', label: 'Français' }, { id: 'de', label: 'Deutsch' },
  { id: 'es', label: 'Español' },
] as const

export const THEMES = [
  { id: 'warm_paper', label: '暖羊皮纸', hint: '暖纸底与赤陶线条' }, { id: 'charcoal', label: '暖炭黑', hint: '深色舞台与暖金重点' },
  { id: 'academic', label: '学术', hint: '清晰衬线与大标题' }, { id: 'mint', label: '薄荷', hint: '清爽冷绿与细网格' },
] as const

export const VIDEO_STYLES = [
  { id: 'auto', label: '自动选择' }, { id: 'custom', label: '自定义' }, { id: 'classic', label: '经典' },
  { id: 'whiteboard', label: '白板' }, { id: 'cute', label: '可爱' }, { id: 'anime', label: '动漫' },
] as const

export const INFO_STYLES = [
  { id: 'auto', label: '自动选择' }, { id: 'cute', label: '可爱' }, { id: 'clay', label: '泥塑风' },
  { id: 'sketch', label: '手绘笔记' }, { id: 'anime', label: '动漫' },
] as const

export const COMIC_STYLES = [
  { id: 'auto', label: '自动选择' }, { id: 'watercolor', label: '水彩' }, { id: 'manga', label: '漫画' },
  { id: 'flat', label: '扁平' }, { id: 'clay', label: '泥塑' },
] as const

export type ReportTemplate = ReportOptions['template']
export const REPORT_TEMPLATES: { id: ReportTemplate; label: string; desc: string; icon: string }[] = [
  { id: 'learning_overview', label: '学习概览', desc: '结合 Studio 内容总结关键概念，帮助学习', icon: '◎' },
  { id: 'guide', label: '学习指南', desc: '把零散笔记串成可执行的复习路径', icon: '➜' },
  { id: 'blog', label: '博客文章', desc: '用叙事口吻讲清一个主题与启示', icon: '✎' },
  { id: 'technical_spec', label: '技术规范', desc: '定义、边界与验收标准分条列清', icon: '⌘' },
  { id: 'runbook', label: '运行手册', desc: '按步骤给出排障与操作清单', icon: '☰' },
  { id: 'brief', label: '简报', desc: '一页以内的结论与建议', icon: '◇' },
  { id: 'concept', label: '概念卡片', desc: '逐条拆解定义、类比和易错点', icon: '❖' },
  { id: 'problem_solving', label: '解题思路', desc: '从题型识别到验证的完整推理', icon: '∑' },
  { id: 'custom', label: '自定义', desc: '按你的主题与资料自由组织', icon: '✧' },
]
export const REPORT_COMMON: ReportTemplate[] = ['guide', 'blog', 'technical_spec', 'runbook']
export const REPORT_MORE: ReportTemplate[] = ['brief', 'concept', 'problem_solving', 'custom']
export const REPORT_INTERACTIVE: ReportTemplate[] = ['learning_overview', 'custom']

export function defaultOptions<K extends StudioKind>(kind: K): StudioOptionsMap[K] {
  const language = 'zh-CN'
  const map: StudioOptionsMap = {
    audio: { format: 'deep', duration: 'default', language },
    slides: {
      format: 'detailed', visual_mode: 'editorial', theme: 'warm_paper', page_count: 8,
      duration_minutes: null, review_outline: false, use_image_model: true, language,
    },
    video: { format: 'brief', visual_style: 'auto', review_notes: false, language },
    mindmap: { language },
    report: { format: 'interactive', template: 'learning_overview', language },
    flashcards: { count: 'standard', difficulty: 'medium', include_images: false, language },
    quiz: { count: 'standard', difficulty: 'medium', include_images: false, question_types: ['single', 'multiple'], language },
    infographic: { orientation: 'landscape', visual_style: 'auto', detail: 'standard', use_image_model: true, language },
    website: { language },
    comic: { style: 'auto', panels: 4, language },
  }
  return map[kind] as StudioOptionsMap[K]
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Merge a persisted `config_json` back onto defaults before editing a draft. */
export function hydrateOptions<K extends StudioKind>(kind: K, raw: unknown): StudioOptionsMap[K] {
  const base = defaultOptions(kind) as unknown as Record<string, unknown>
  const saved = rec(raw)
  const next: Record<string, unknown> = { ...base }
  for (const key of Object.keys(base)) {
    if (saved[key] !== undefined && typeof saved[key] === typeof base[key]) next[key] = saved[key]
  }
  if (kind === 'slides') {
    next.page_count = clampInt(Number(next.page_count), 3, 20, 8)
    const dur = next.duration_minutes
    next.duration_minutes = dur === null || dur === undefined ? null : clampInt(Number(dur), 3, 60, 10)
  }
  if (kind === 'comic') next.panels = clampInt(Number(next.panels), 2, 8, 4)
  if (kind === 'quiz') {
    const rawTypes = Array.isArray(next.question_types) ? next.question_types.filter((t): t is QuestionType => ['single', 'multiple', 'fill', 'short'].includes(t as string)) : []
    const unique = [...new Set(rawTypes)]
    next.question_types = unique.length ? unique : ['single', 'multiple']
  }
  if (kind === 'report') {
    const tpl = String(next.template)
    if (next.format === 'interactive' && !REPORT_INTERACTIVE.includes(tpl as ReportTemplate)) next.template = 'learning_overview'
    else if (next.format === 'document' && tpl === 'learning_overview') next.template = 'guide'
  }
  return next as unknown as StudioOptionsMap[K]
}

export function clampInt(value: number, min: number, max: number, fallback: number) {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function countFor(kind: 'flashcards' | 'quiz', size: 'less' | 'standard' | 'more') {
  if (kind === 'flashcards') return size === 'less' ? 6 : size === 'more' ? 16 : 10
  return size === 'less' ? 5 : size === 'more' ? 15 : 10
}

/** Mirrors the server estimate in the contract §5.2; 0 AI for drafts/outlines/views. */
export function estimateCalls(
  kind: StudioKind,
  input: StudioOptions,
  ctx: { imageEnabled: boolean; textEnabled?: boolean; ttsEnabled?: boolean },
) {
  const o = input as unknown as Record<string, unknown>
  const outlinePhase = (kind === 'slides' && o.review_outline === true) || (kind === 'video' && o.review_notes === true)
  if (outlinePhase) return ctx.textEnabled === false ? 0 : 1
  const text = ctx.textEnabled === false ? 0 : 1
  let images = 0
  let speech = 0
  if (kind === 'slides') {
    const pages = clampInt(Number(o.page_count), 3, 20, 8)
    if (o.visual_mode === 'illustrated') images = pages
    else if (ctx.imageEnabled && o.use_image_model !== false) images = Math.min(4, pages)
  } else if (kind === 'flashcards') {
    if (ctx.imageEnabled && o.include_images === true) images = countFor('flashcards', (o.count ?? 'standard') as 'less' | 'standard' | 'more')
  } else if (kind === 'quiz') {
    if (ctx.imageEnabled && o.include_images === true) images = countFor('quiz', (o.count ?? 'standard') as 'less' | 'standard' | 'more')
  } else if (kind === 'infographic') {
    if (ctx.imageEnabled && o.use_image_model !== false) images = 1
  } else if (kind === 'comic') {
    if (ctx.imageEnabled) images = clampInt(Number(o.panels), 2, 8, 4)
  } else if ((kind === 'audio' || kind === 'video') && ctx.ttsEnabled !== false) {
    if (kind === 'audio') {
      speech = ({ short: 4, default: 8, long: 14 } as Record<string, number>)[String(o.duration ?? 'default')] ?? 8
    } else {
      speech = o.format === 'explainer' ? 6 : 4
    }
  }
  return text + images + speech
}

export function modeFor(kind: StudioKind, options: StudioOptions): JobMode {
  if (kind === 'slides' && (options as SlidesOptions).review_outline) return 'outline'
  if (kind === 'video' && (options as VideoOptions).review_notes) return 'outline'
  return 'generate'
}

export function statusLabel(status?: WorkStatus) {
  if (status === 'draft') return '草稿'
  if (status === 'outline_ready') return '大纲待审'
  if (status === 'running') return '生成中'
  if (status === 'failed') return '失败'
  return '已生成'
}

/** Local recommendation chips: only writes `instruction`, never calls a model. */
export function recommendedChips(sources: { title: string }[]): string[] {
  const titles = sources.map((s) => s.title.trim()).filter(Boolean).slice(0, 3)
  const short = (t: string) => Array.from(t).slice(0, 18).join('')
  if (!titles.length) return ['梳理核心概念与因果', '对比容易混淆的知识点', '用三道自测检验理解']
  const [first, second, third] = titles.map(short)
  return [
    `聚焦「${first}」的核心概念`,
    second ? `对比「${first}」与「${second}」的异同` : `梳理「${first}」的易错点`,
    third ? `用「${third}」做一组自测` : `把「${first}」讲成通俗例子`,
  ]
}

export function durationLabel(minutes: number | null) {
  if (minutes == null) return '默认'
  return `${minutes} 分钟`
}
