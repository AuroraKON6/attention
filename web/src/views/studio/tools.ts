import {
  AudioLines, Clapperboard, FileText, Globe, Layers, LayoutTemplate, ListChecks, Presentation, Smile, Workflow,
  type LucideIcon,
} from 'lucide-react'
import { KIND_LABEL, type ReportStyle, type StudioKind } from '../../api/v3_studio'

export const TOOLS: { kind: StudioKind; hint: string; icon: LucideIcon; tint: string }[] = [
  { kind: 'audio', hint: '双人播客', icon: AudioLines, tint: '#3d7a8c' },
  { kind: 'slides', hint: '可放映幻灯片', icon: Presentation, tint: '#3f6f9a' },
  { kind: 'video', hint: '分镜配音', icon: Clapperboard, tint: '#6a5a9a' },
  { kind: 'mindmap', hint: '可折叠知识树', icon: Workflow, tint: '#2f7d6d' },
  { kind: 'report', hint: '讲义与易错点', icon: FileText, tint: '#8a6232' },
  { kind: 'flashcards', hint: '翻转抽认卡', icon: Layers, tint: '#3d6b58' },
  { kind: 'quiz', hint: '互动刷题', icon: ListChecks, tint: '#8a4d3a' },
  { kind: 'infographic', hint: '速查海报', icon: LayoutTemplate, tint: '#2f6f86' },
  { kind: 'website', hint: '互动网站', icon: Globe, tint: '#5b6a9a' },
  { kind: 'comic', hint: '四格科普', icon: Smile, tint: '#8a5270' },
]

/** Legacy report styles kept for old artifact compatibility. */
export const REPORT_STYLES: { id: ReportStyle; label: string }[] = [
  { id: 'guide', label: '讲义' },
  { id: 'cheatsheet', label: '急救宝典' },
  { id: 'traps', label: '易错点' },
  { id: 'outline', label: '提纲' },
]

export function kindMeta(kind: StudioKind) {
  return TOOLS.find((t) => t.kind === kind) ?? TOOLS[0]
}

export function kindLabel(kind: StudioKind) {
  return KIND_LABEL[kind] ?? '作品'
}

/** V14-27: shared capability catalog; both MembershipModal and settings derive copy from TOOLS + caps. */
export const FREE_FEATURE_LINES = [
  '无限本地 Markdown 笔记与双链',
  'PDF / 网页 / 视频资料导入',
  '全库关键词索引与检索',
  '2D / 3D 知识图谱',
  '番茄钟与年度热力图',
  'FSRS-6 基础复习与复习日历',
  '永久免费离线出口：已确认闪卡 / 测验可导出单文件自测 HTML 与 Anki TSV',
  'BYOK 一次性解锁：仅放开自有 API Key 文本直连，不含 Pro、云额度与中转',
]

/** TOOLS registry order is preserved; claims follow the actual capabilities (free/offline/BYOK/cloud separate). */
export function membershipFeatureLines(caps?: { configured?: boolean } | null): string[] {
  const cloud = caps?.configured
    ? '8 款云端旗舰模型（qwen4-max / deepseek-v4-pro 等）'
    : '云端 AI 当前未配置：配置后可解锁 8 款云端旗舰模型'
  return [
    cloud,
    '全库 AI 图解学习（Vibe Learning）',
    `Studio ${TOOLS.length} 类作品生成（${TOOLS.map((tool) => kindLabel(tool.kind)).join(' / ')}）`,
    '6 万字笔记 AI 助手与划词即懂',
    '智能提炼知识点',
    'AI 语音伴学',
  ]
}

/** One-line summary of the 10 Studio tools for badges and headings. */
export function studioToolsSummary(): string {
  return `${TOOLS.length} 类作品（${TOOLS.map((tool) => kindLabel(tool.kind)).join(' / ')}）`
}
