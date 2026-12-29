import { ApiError } from '../../api/http'
import type { SlideLayout, SlideVisual } from '../../api/v3_studio'

export function failText(error: unknown): string {
  if (typeof error === 'string') return failText(new ApiError(502, error))
  if (error instanceof ApiError) {
    if (error.status === 401) return '登录已过期，请重新登录。'
    if (error.isQuota) return error.code === 'storage_quota' ? '存储空间不足，请先释放空间。' : '今日额度已用完。'
    const code = typeof error.detail === 'string' ? error.detail : error.code
    const known: Record<string, string> = {
      source_not_found: '有来源不存在或没有权限。',
      upstream_failed: '生成服务暂不可用，请稍后重试。',
      invalid_indices: '没有可加入复习的条目。',
      cards_or_quiz_required: '只有闪卡和测验可以加入复习。',
      user_required: '请先写下一句问题。',
      artifact_not_found: '这个作品已经不在了。',
      file_not_found: '还没有可播放的音频。',
      revision_conflict: '作品已在别处更新，请刷新后重试。',
      invalid_state: '作品状态已经变化，请刷新列表。',
      outline_required: '请先开启大纲检查，再生成大纲。',
      outline_unsupported: '只有演示文稿和视频概览支持大纲审核。',
      image_unconfigured: '图像服务尚未配置，请关闭 AI 配图后重试。',
      insufficient_material: '可用材料不足：闪卡和测验至少需要两个独立事实。请补充来源，或改用本地摘录重试。',
    }
    if (code && known[code]) return known[code]
  }
  if (error instanceof Error && error.name === 'AbortError') return ''
  return '操作没有完成，请稍后重试。'
}

export function stamp(iso: string) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.replace('T', ' ').slice(0, 16)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
function str(v: unknown) {
  return typeof v === 'string' ? v : ''
}
function num(v: unknown) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}
function rows(v: unknown) {
  return Array.isArray(v) ? v.map(rec) : []
}
function texts(v: unknown) {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []
}

export type SpeechLine = { speaker: string; text: string }
export function readAudio(content: unknown) {
  const c = rec(content)
  return {
    summary: str(c.summary),
    has_audio: c.has_audio === true,
    duration_est_sec: num(c.duration_est_sec),
    dialogue: rows(c.dialogue).map((d) => ({ speaker: str(d.speaker) || '讲述', text: str(d.text) })).filter((d) => d.text),
  }
}

export type Scene = {
  index: number
  title: string
  visual_points: string[]
  narration: string
  start_sec: number
  end_sec: number
  accent: string
}
export function readVideo(content: unknown) {
  const c = rec(content)
  return {
    summary: str(c.summary),
    has_audio: c.has_audio === true,
    scenes: rows(c.scenes).map((s, i) => ({
      index: num(s.index) || i,
      title: str(s.title) || '分镜',
      visual_points: texts(s.visual_points),
      narration: str(s.narration),
      start_sec: num(s.start_sec),
      end_sec: num(s.end_sec),
      accent: str(s.accent) || 'forest',
    })),
  }
}

export type Slide = {
  title: string; bullets: string[]; visual_note: string; speaker_note: string
  id?: string; layout?: SlideLayout; visual_prompt?: string; visual?: SlideVisual | null
}
const LAYOUTS: SlideLayout[] = ['cover', 'agenda', 'comparison', 'metrics', 'process', 'text_image', 'summary']
function readVisual(raw: unknown): SlideVisual | null {
  const v = rec(raw)
  const kind = v.kind === 'image' || v.kind === 'diagram' ? v.kind : null
  const imageUrl = str(v.image_url) || str(v.url)
  const assetId = str(v.asset_id)
  if (!kind && !imageUrl && !assetId && !v.diagram) return null
  return {
    kind: kind ?? (imageUrl || assetId ? 'image' : 'diagram'),
    asset_id: assetId || null,
    image_url: imageUrl || null,
    diagram: v.diagram ?? null,
  }
}
export function readSlides(content: unknown) {
  const c = rec(content)
  return {
    subtitle: str(c.subtitle),
    slides: rows(c.slides).map((s, i): Slide => {
      const layout = typeof s.layout === 'string' && LAYOUTS.includes(s.layout as SlideLayout) ? s.layout as SlideLayout : undefined
      return {
        id: str(s.id) || 'slide-' + (i + 1),
        title: str(s.title) || '未命名',
        bullets: texts(s.bullets),
        visual_note: str(s.visual_note),
        speaker_note: str(s.speaker_note),
        layout,
        visual_prompt: str(s.visual_prompt),
        visual: readVisual(s.visual),
      }
    }),
  }
}

export type Branch = { id: string; label: string; note: string; children: Branch[] }
export function readMind(content: unknown): Branch | null {
  const root = rec(rec(content).root)
  if (!str(root.label)) return null
  const walk = (n: Record<string, unknown>, id: string): Branch => ({
    id: str(n.id) || id,
    label: str(n.label) || '节点',
    note: str(n.note),
    children: rows(n.children).map((c, i) => walk(c, id + '-' + i)),
  })
  return walk(root, 'root')
}

export type ReportSection = { title: string; body: string; points: string[]; icon: string }
export type ReportCheckpoint = { id: string; prompt: string; detail: string; options: string[] }
export function readReport(content: unknown) {
  const c = rec(content)
  return {
    style: str(c.style) || 'guide',
    markdown: str(c.markdown),
    format: c.format === 'interactive' || Array.isArray(c.sections) || Array.isArray(c.checkpoints) ? 'interactive' as const : 'document' as const,
    sections: rows(c.sections).map((s): ReportSection => ({
      title: str(s.title) || str(s.heading),
      body: str(s.body) || str(s.markdown) || str(s.summary),
      points: texts(s.points),
      icon: str(s.icon) || '◆',
    })).filter((s) => s.title || s.body || s.points.length),
    checkpoints: rows(c.checkpoints).map((cp, i): ReportCheckpoint => ({
      id: str(cp.id) || 'cp-' + (i + 1),
      prompt: str(cp.prompt) || str(cp.question) || str(cp.title) || str(cp.label),
      detail: str(cp.detail) || str(cp.desc) || str(cp.explanation) || str(cp.hint),
      options: texts(cp.options),
    })).filter((cp) => cp.prompt),
  }
}

export type Card = { front: string; back: string; tag: string; image_url?: string }
export function readCards(content: unknown): Card[] {
  return rows(rec(content).cards)
    .map((c) => ({ front: str(c.front), back: str(c.back), tag: str(c.tag), image_url: str(c.image_url) || undefined }))
    .filter((c) => c.front)
}

export type QuizType = 'single' | 'judge' | 'multiple' | 'fill' | 'short'
export type QuizQuestion = {
  id: string
  type: QuizType
  question: string
  options: string[]
  answer_index: number
  answer_indices: number[]
  accepted_answers: string[]
  rubric: string
  explanation: string
  trap_tag: string
  image_url?: string
}
export function readQuiz(content: unknown): QuizQuestion[] {
  return rows(rec(content).questions).flatMap((q, i) => {
    const options = texts(q.options)
    const rawType = str(q.type)
    const type: QuizType = rawType === 'judge' || rawType === 'multiple' || rawType === 'fill' || rawType === 'short'
      ? rawType : 'single'
    if (!str(q.question)) return []
    if ((type === 'single' || type === 'judge' || type === 'multiple') && options.length < 2) return []
    const answerIndices = Array.isArray(q.answer_indices)
      ? q.answer_indices.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0)
      : []
    const accepted = texts(q.accepted_answers)
    return [{
      id: str(q.id) || 'q' + (i + 1),
      type,
      question: str(q.question),
      options,
      answer_index: options.length ? Math.min(Math.max(0, num(q.answer_index)), options.length - 1) : 0,
      answer_indices: answerIndices,
      accepted_answers: accepted,
      rubric: str(q.rubric),
      explanation: str(q.explanation),
      trap_tag: str(q.trap_tag),
      image_url: str(q.image_url) || undefined,
    }]
  })
}

export function readInfo(content: unknown) {
  const c = rec(content)
  return {
    headline: str(c.headline),
    subtitle: str(c.subtitle),
    theme: str(c.theme) || 'forest',
    stats: rows(c.stats).map((s) => ({ label: str(s.label), value: str(s.value) })).filter((s) => s.label),
    sections: rows(c.sections).map((s) => ({
      title: str(s.title),
      icon: str(s.icon) || '◇',
      points: texts(s.points),
    })).filter((s) => s.title),
    takeaway: str(c.takeaway),
  }
}

export type ComicPanel = {
  index: number
  caption: string
  scene_desc: string
  dialogue: { speaker: string; line: string }[]
  image_url: string
}
export function readComic(content: unknown) {
  const c = rec(content)
  return {
    title: str(c.title),
    characters: texts(c.characters),
    panels: rows(c.panels).map((p, i) => ({
      index: num(p.index) || i,
      caption: str(p.caption),
      scene_desc: str(p.scene_desc),
      dialogue: rows(p.dialogue).map((d) => ({ speaker: str(d.speaker), line: str(d.line) })).filter((d) => d.line),
      image_url: str(p.image_url),
    })),
  }
}

export const CHANNEL_LABEL: Record<string, string> = { text: '文字', image: '图像', speech: '语音' }
export const CHANNEL_MODE_LABEL: Record<string, string> = { local: '本地', model: '云端', none: '未用', mixed: '混合' }

export type ChannelUsage = { channel: string; label: string; mode: string; modeLabel: string; calls: number }
/** V14-14 per-channel reconciliation rows; empty when an older backend omits the fields. */
export function readChannels(work: { mode_by_channel?: unknown; actual_calls_by_channel?: unknown }): ChannelUsage[] {
  const modes = rec(work.mode_by_channel)
  const calls = rec(work.actual_calls_by_channel)
  return (['text', 'image', 'speech'] as const)
    .filter((c) => modes[c] !== undefined || calls[c] !== undefined)
    .map((c) => {
      const mode = str(modes[c])
      return { channel: c, label: CHANNEL_LABEL[c], mode, modeLabel: CHANNEL_MODE_LABEL[mode] ?? mode, calls: num(calls[c]) }
    })
}

export function overallModeLabel(mode: unknown): string {
  const m = str(mode)
  return CHANNEL_MODE_LABEL[m] ?? m
}
