import { useEffect, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { studio, type OutlinePatch, type SlideLayout, type Work } from '../../api/v3_studio'
import { Button } from '../../components/ui'
import { useApp } from '../../state/app'
import { failText } from './read'

type OutlineSlide = {
  id: string; title: string; bullets: string[]; layout: SlideLayout
  visual_prompt: string; speaker_note: string
}
type SlidesOutline = { subtitle: string; slides: OutlineSlide[] }
type VideoScene = { id: string; title: string; visual_points: string[]; narration: string }
type VideoOutline = { summary: string; scenes: VideoScene[] }

const LAYOUT_OPTIONS: { id: SlideLayout; label: string }[] = [
  { id: 'cover', label: '封面' }, { id: 'agenda', label: '目录' }, { id: 'comparison', label: '对比' },
  { id: 'metrics', label: '指标' }, { id: 'process', label: '流程' }, { id: 'text_image', label: '图文' },
  { id: 'summary', label: '总结' },
]

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function str(value: unknown) {
  return typeof value === 'string' ? value : ''
}
function lines(value: unknown) {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : []
}

function defaultSlides(work: Work): SlidesOutline {
  const slides: OutlineSlide[] = Array.from({ length: 3 }, (_, i) => ({
    id: 's' + (i + 1),
    title: i === 0 ? work.title : ['核心概念', '要点回顾'][i - 1] || `第 ${i + 1} 页`,
    bullets: ['围绕来源提炼第一条要点', '用自己的话复述这一条'],
    layout: (['cover', 'text_image', 'summary'] as SlideLayout[])[i] ?? 'text_image',
    visual_prompt: '', speaker_note: '',
  }))
  return { subtitle: work.title, slides }
}

function defaultVideo(work: Work): VideoOutline {
  return {
    summary: work.title,
    scenes: Array.from({ length: 3 }, (_, i) => ({
      id: 'v' + (i + 1),
      title: ['开场问题', '核心拆解', '总结复述'][i] || `第 ${i + 1} 镜`,
      visual_points: ['关键画面与主题'],
      narration: '先用一句话说明这一镜要讲清什么。',
    })),
  }
}

function hydrateSlides(work: Work): SlidesOutline {
  const raw = rec(work.outline_json)
  const rows = Array.isArray(raw.slides) ? raw.slides : []
  if (!rows.length) return defaultSlides(work)
  const slides = rows.map((row, i) => {
    const r = rec(row)
    const layout = str(r.layout) as SlideLayout
    const valid = LAYOUT_OPTIONS.some((o) => o.id === layout)
    return {
      id: str(r.id) || 's' + (i + 1),
      title: str(r.title) || `第 ${i + 1} 页`,
      bullets: lines(r.bullets).length ? lines(r.bullets) : ['补充这一页的要点'],
      layout: valid ? layout : (i === 0 ? 'cover' as const : 'text_image' as const),
      visual_prompt: str(r.visual_prompt),
      speaker_note: str(r.speaker_note),
    }
  })
  return { subtitle: str(raw.subtitle) || work.title, slides }
}

function hydrateVideo(work: Work): VideoOutline {
  const raw = rec(work.outline_json)
  const rows = Array.isArray(raw.scenes) ? raw.scenes : []
  if (!rows.length) return defaultVideo(work)
  const scenes = rows.map((row, i) => {
    const r = rec(row)
    return {
      id: str(r.id) || 'v' + (i + 1),
      title: str(r.title) || `第 ${i + 1} 镜`,
      visual_points: lines(r.visual_points).length ? lines(r.visual_points) : ['关键画面'],
      narration: str(r.narration),
    }
  })
  return { summary: str(raw.summary) || work.title, scenes }
}

function cleanLines(value: string) {
  return value.split('\n').map((line) => line.trim()).filter(Boolean)
}

function nextId(prefix: string, rows: { id: string }[]) {
  const used = new Set(rows.map((row) => row.id))
  let max = 0
  for (const row of rows) {
    const match = new RegExp(`^${prefix}(\\d+)$`).exec(row.id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  let n = max + 1
  while (used.has(prefix + n)) n += 1
  return prefix + n
}

function slideError(outline: SlidesOutline) {
  if (outline.slides.length < 3 || outline.slides.length > 20) return '演示文稿大纲需要 3–20 页。'
  for (let i = 0; i < outline.slides.length; i++) {
    const slide = outline.slides[i]
    const bullets = cleanLines(slide.bullets.join('\n'))
    if (!slide.title.trim()) return `第 ${i + 1} 页需要标题。`
    if (!bullets.length || bullets.length > 8) return `第 ${i + 1} 页需要 1–8 条要点。`
    if (slide.speaker_note.length > 4000) return `第 ${i + 1} 页演讲备注超过 4000 字。`
    if (slide.visual_prompt.length > 500) return `第 ${i + 1} 页视觉提示超过 500 字。`
  }
  return null
}

function videoError(outline: VideoOutline) {
  if (outline.scenes.length < 3 || outline.scenes.length > 12) return '视频大纲需要 3–12 个分镜。'
  for (let i = 0; i < outline.scenes.length; i++) {
    const scene = outline.scenes[i]
    if (!scene.title.trim()) return `第 ${i + 1} 镜需要标题。`
    if (!cleanLines(scene.visual_points.join('\n')).length) return `第 ${i + 1} 镜需要视觉要点。`
  }
  return null
}

function cleanSlides(outline: SlidesOutline): SlidesOutline {
  return {
    subtitle: outline.subtitle.trim(),
    slides: outline.slides.map((s, i) => ({
      id: s.id || 's' + (i + 1),
      title: s.title.trim(),
      bullets: cleanLines(s.bullets.join('\n')).slice(0, 8),
      layout: s.layout,
      visual_prompt: s.visual_prompt.trim().slice(0, 500),
      speaker_note: s.speaker_note.trim().slice(0, 4000),
    })),
  }
}

function cleanVideo(outline: VideoOutline): VideoOutline {
  return {
    summary: outline.summary.trim(),
    scenes: outline.scenes.map((s, i) => ({
      id: s.id || 'v' + (i + 1),
      title: s.title.trim(),
      visual_points: cleanLines(s.visual_points.join('\n')),
      narration: s.narration.trim(),
    })),
  }
}

export function OutlineEditor({ work, onSaved, onRendered }: {
  work: Work
  onSaved?: (work: Work) => void
  onRendered?: (work: Work) => void
}) {
  const { toast } = useApp()
  const isVideo = work.studio_kind === 'video'
  const [slides, setSlides] = useState<SlidesOutline>(() => hydrateSlides(work))
  const [video, setVideo] = useState<VideoOutline>(() => hydrateVideo(work))
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState<'save' | 'render' | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (isVideo) setVideo(hydrateVideo(work))
    else setSlides(hydrateSlides(work))
    setDirty(false)
    setError(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [work.id, work.rev])

  function editSlides(update: (prev: SlidesOutline) => SlidesOutline) {
    setSlides((prev) => update(prev))
    setDirty(true)
    setError(null)
  }
  function editVideo(update: (prev: VideoOutline) => VideoOutline) {
    setVideo((prev) => update(prev))
    setDirty(true)
    setError(null)
  }

  function currentOutline() {
    return isVideo ? cleanVideo(video) : cleanSlides(slides)
  }

  async function save(showToast = true) {
    const problem = isVideo ? videoError(video) : slideError(slides)
    if (problem) { setError(problem); return null }
    const patch: OutlinePatch = { base_rev: work.rev, outline: currentOutline() }
    const updated = await studio.patchOutline(work.id, patch)
    setDirty(false)
    if (showToast) toast('大纲已保存')
    return updated
  }

  async function onSave() {
    if (busy) return
    setBusy('save')
    setError(null)
    try {
      const updated = await save()
      if (updated) onSaved?.(updated)
    } catch (err) {
      const text = failText(err)
      setError(text)
      toast(text)
    } finally { setBusy(null) }
  }

  async function onRender() {
    if (busy) return
    setBusy('render')
    setError(null)
    try {
      const base = dirty ? await save(false) : work
      if (!base) return
      const rendered = await studio.render(work.id, { base_rev: base.rev })
      toast('已开始正式渲染')
      onRendered?.(rendered)
    } catch (err) {
      const text = failText(err)
      setError(text)
      toast(text)
    } finally { setBusy(null) }
  }

  if (work.studio_kind !== 'slides' && !isVideo) {
    return <p className="studio-muted">这份作品不支持大纲审核。</p>
  }

  return (
    <div className="outline-editor" data-kind={work.studio_kind}>
      <header className="outline-head">
        <div>
          <p className="studio-kicker">大纲审核 · {isVideo ? `${video.scenes.length} 镜` : `${slides.slides.length} 页`}</p>
          <strong>先改好分镜与备注，再开始正式生成</strong>
          <small>保存与修改大纲不消耗 AI；确认渲染后会按正式流程计费与生成。</small>
        </div>
      </header>

      {isVideo ? (
        <>
          <label className="outline-field">
            <span>视频概要</span>
            <textarea
              aria-label="视频概要"
              rows={2}
              value={video.summary}
              onChange={(e) => editVideo((prev) => ({ ...prev, summary: e.target.value }))}
            />
          </label>
          <ol className="outline-list">
            {video.scenes.map((scene, i) => (
              <li key={scene.id + i} className="outline-card" data-index={i}>
                <header>
                  <strong>第 {i + 1} 镜</strong>
                  <button type="button" className="outline-remove" aria-label={`删除第 ${i + 1} 镜`}
                    disabled={video.scenes.length <= 3}
                    onClick={() => editVideo((prev) => ({ ...prev, scenes: prev.scenes.filter((_, n) => n !== i) }))}>
                    <Trash2 size={14} />
                  </button>
                </header>
                <label className="outline-field">
                  <span>分镜标题</span>
                  <input aria-label={`第 ${i + 1} 镜标题`} value={scene.title} maxLength={120}
                    onChange={(e) => editVideo((prev) => ({
                      ...prev, scenes: prev.scenes.map((s, n) => n === i ? { ...s, title: e.target.value } : s),
                    }))} />
                </label>
                <label className="outline-field">
                  <span>视觉要点（每行一条）</span>
                  <textarea aria-label={`第 ${i + 1} 镜视觉要点`} rows={2} value={scene.visual_points.join('\n')}
                    onChange={(e) => editVideo((prev) => ({
                      ...prev, scenes: prev.scenes.map((s, n) => n === i ? { ...s, visual_points: e.target.value.split('\n') } : s),
                    }))} />
                </label>
                <label className="outline-field">
                  <span>旁白</span>
                  <textarea aria-label={`第 ${i + 1} 镜旁白`} rows={2} value={scene.narration}
                    onChange={(e) => editVideo((prev) => ({
                      ...prev, scenes: prev.scenes.map((s, n) => n === i ? { ...s, narration: e.target.value } : s),
                    }))} />
                </label>
              </li>
            ))}
          </ol>
          <Button type="button" variant="ghost" icon={<Plus size={15} />} disabled={video.scenes.length >= 12}
            onClick={() => editVideo((prev) => ({
              ...prev,
              scenes: [...prev.scenes, {
                id: nextId('v', prev.scenes), title: `第 ${prev.scenes.length + 1} 镜`,
                visual_points: ['补充这一镜的关键画面'], narration: '',
              }],
            }))}>添加一镜</Button>
        </>
      ) : (
        <>
          <label className="outline-field">
            <span>副标题</span>
            <input aria-label="副标题" value={slides.subtitle} maxLength={160}
              onChange={(e) => editSlides((prev) => ({ ...prev, subtitle: e.target.value }))} />
          </label>
          <ol className="outline-list">
            {slides.slides.map((slide, i) => (
              <li key={slide.id + i} className="outline-card" data-index={i}>
                <header>
                  <strong>第 {i + 1} 页</strong>
                  <label className="outline-layout">
                    <span>版式</span>
                    <select aria-label={`第 ${i + 1} 页版式`} value={slide.layout}
                      onChange={(e) => editSlides((prev) => ({
                        ...prev, slides: prev.slides.map((s, n) => n === i ? { ...s, layout: e.target.value as SlideLayout } : s),
                      }))}>
                      {LAYOUT_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                    </select>
                  </label>
                  <button type="button" className="outline-remove" aria-label={`删除第 ${i + 1} 页`}
                    disabled={slides.slides.length <= 3}
                    onClick={() => editSlides((prev) => ({ ...prev, slides: prev.slides.filter((_, n) => n !== i) }))}>
                    <Trash2 size={14} />
                  </button>
                </header>
                <label className="outline-field">
                  <span>标题</span>
                  <input aria-label={`第 ${i + 1} 页标题`} value={slide.title} maxLength={200}
                    onChange={(e) => editSlides((prev) => ({
                      ...prev, slides: prev.slides.map((s, n) => n === i ? { ...s, title: e.target.value } : s),
                    }))} />
                </label>
                <div className="outline-grid">
                  <label className="outline-field">
                    <span>要点（每行一条，1–8 条）</span>
                    <textarea aria-label={`第 ${i + 1} 页要点`} rows={3} value={slide.bullets.join('\n')}
                      onChange={(e) => editSlides((prev) => ({
                        ...prev, slides: prev.slides.map((s, n) => n === i ? { ...s, bullets: e.target.value.split('\n') } : s),
                      }))} />
                  </label>
                  <div className="outline-side">
                    <label className="outline-field">
                      <span>演讲备注</span>
                      <textarea aria-label={`第 ${i + 1} 页演讲备注`} rows={2} maxLength={4000} value={slide.speaker_note}
                        onChange={(e) => editSlides((prev) => ({
                          ...prev, slides: prev.slides.map((s, n) => n === i ? { ...s, speaker_note: e.target.value } : s),
                        }))} />
                    </label>
                    <label className="outline-field">
                      <span>视觉提示（不直接展示给读者）</span>
                      <input aria-label={`第 ${i + 1} 页视觉提示`} maxLength={500} value={slide.visual_prompt}
                        onChange={(e) => editSlides((prev) => ({
                          ...prev, slides: prev.slides.map((s, n) => n === i ? { ...s, visual_prompt: e.target.value } : s),
                        }))} />
                    </label>
                  </div>
                </div>
              </li>
            ))}
          </ol>
          <Button type="button" variant="ghost" icon={<Plus size={15} />} disabled={slides.slides.length >= 20}
            onClick={() => editSlides((prev) => ({
              ...prev,
              slides: [...prev.slides, {
                id: nextId('s', prev.slides), title: `第 ${prev.slides.length + 1} 页`,
                bullets: ['补充这一页的要点'], layout: 'text_image' as SlideLayout, visual_prompt: '', speaker_note: '',
              }],
            }))}>添加一页</Button>
        </>
      )}

      {error && <p className="outline-error" role="alert">{error}</p>}
      <footer className="outline-actions">
        <Button type="button" variant="soft" disabled={busy != null || !dirty} onClick={() => void onSave()}>
          {busy === 'save' ? '保存中…' : '保存大纲'}
        </Button>
        <Button type="button" variant="primary" disabled={busy != null} onClick={() => void onRender()}>
          {busy === 'render' ? '开始渲染中…' : '确认并开始正式渲染'}
        </Button>
      </footer>
    </div>
  )
}
