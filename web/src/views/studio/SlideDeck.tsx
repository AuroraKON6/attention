import { useEffect, useMemo, useRef, useState } from 'react'
import { Download, Maximize2, Minimize2 } from 'lucide-react'
import { Button } from '../../components/ui'
import { RichText } from '../../components/RichText'
import type { ExportFile } from '../../api/v3_studio'
import { StudioAssetImage } from './StudioAssetImage'
import type { Slide } from './read'
import '../../styles/studio-slides.css'

const LAYOUTS = ['cover', 'agenda', 'comparison', 'metrics', 'process', 'text_image', 'summary'] as const
const THEMES = ['warm_paper', 'charcoal', 'academic', 'mint'] as const

function hash(text: string) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) }
  return Math.abs(h)
}

function splitBullet(text: string): [string, string] {
  const m = text.trim().match(/^(.{1,18}?)[：:]\s*(.+)$/)
  if (m) return [m[1], m[2]]
  const words = text.trim().split(/[。！？.!?]\s*/).filter(Boolean)
  if (words.length > 1) return [words[0], words.slice(1).join('。')]
  return ['', text.trim()]
}

function asRec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function asRows(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
function asText(value: unknown) {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
}

function DecorativeMotif({ seed = 1, full = false }: { seed?: number | string; full?: boolean }) {
  const s = typeof seed === 'number' ? seed : hash(seed)
  const c1 = 58 + (s % 90)
  const c2 = 210 + (s % 70)
  const r1 = 44 + (s % 34)
  const heights = [0, 1, 2, 3, 4].map((i) => 28 + ((s >> (i * 3)) % 72))
  return (
    <svg className={`slide-motif${full ? ' is-full' : ''}`} viewBox="0 0 320 200" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <rect className="motif-bg" width="320" height="200" />
      <circle className="motif-soft" cx={c2} cy={52 + (s % 40)} r={r1 + 26} />
      <circle className="motif-accent" cx={c1} cy={r1 + 18} r={r1} />
      <path className="motif-arc" d={`M${c1 - 60} ${150 - (s % 20)} C ${c1 - 10} ${70 + (s % 30)}, ${c2 - 20} ${100 - (s % 24)}, ${c2 + 40} ${46 + (s % 30)}`} />
      <g className="motif-bars">
        {heights.map((h, i) => <rect key={i} x={38 + i * 34} y={176 - h} width="18" height={h} rx="6" />)}
      </g>
      <ellipse className="motif-ring" cx={c2 - 20} cy={142 - (s % 18)} rx="44" ry="18" transform={`rotate(${-14 + (s % 24)} ${c2 - 20} ${142 - (s % 18)})`} />
      <circle className="motif-dot" cx={260 - (s % 46)} cy={38 + (s % 24)} r="5" />
    </svg>
  )
}

function DiagramView({ diagram, slide, title }: { diagram: unknown; slide: Slide; title?: string }) {
  const d = asRec(diagram)
  const items = asRows(d.items ?? d.metrics ?? d.steps ?? d.values ?? d.points)
  const plainPoints = asRows(d.points ?? d.highlights).map(asText).filter(Boolean)
  const type = asText(d.type)
  const left = asRec(d.left)
  const right = asRec(d.right)
  if (!items.length && !plainPoints.length && !asText(d.headline) &&
      !Object.keys(left).length && !Object.keys(right).length) return null

  if (type === 'cover') {
    const headline = asText(d.headline) || asText(d.subtitle)
    if (headline || plainPoints.length) {
      return (
        <div className="slide-diagram sd-cover" role="group" aria-label={title || '封面图'}>
          {headline && <strong>{headline}</strong>}
          {plainPoints.length > 0 && <ul>{plainPoints.map((p, i) => <li key={i}><RichText text={p} /></li>)}</ul>}
        </div>
      )
    }
  }

  if (type === 'comparison' || Object.keys(left).length || Object.keys(right).length) {
    const cols = [
      { head: asText(left.title) || asText(left.label) || asText(d.left_title) || '一侧', points: asRows(left.points ?? left.items).map(asText).filter(Boolean) },
      { head: asText(right.title) || asText(right.label) || asText(d.right_title) || '另一侧', points: asRows(right.points ?? right.items).map(asText).filter(Boolean) },
    ].filter((c) => c.points.length)
    if (cols.length) {
      return (
        <div className="slide-diagram sd-compare" role="group" aria-label={title || '对比图'}>
          {cols.map((col, i) => (
            <div key={i} className="sd-col">
              <strong>{col.head}</strong>
              <ul>{col.points.map((p, j) => <li key={j}><RichText text={p} /></li>)}</ul>
            </div>
          ))}
        </div>
      )
    }
  }

  if (type === 'agenda' && items.length) {
    const rows = items.map((item, i) => {
      if (typeof item === 'object' && item) {
        const r = item as Record<string, unknown>
        return { n: asText(r.index ?? r.order) || String(i + 1).padStart(2, '0'), title: asText(r.title ?? r.label) }
      }
      return { n: String(i + 1).padStart(2, '0'), title: asText(item) }
    }).filter((row) => row.title)
    if (rows.length) {
      return (
        <ol className="slide-diagram sd-agenda" aria-label={title || '目录图'}>
          {rows.map((row, i) => (
            <li key={i}><i aria-hidden>{row.n}</i><span><RichText text={row.title} /></span></li>
          ))}
        </ol>
      )
    }
  }

  if ((type === 'summary' || type === 'text_image') && plainPoints.length) {
    return (
      <ul className="slide-diagram sd-points" aria-label={title || '要点图'}>
        {plainPoints.map((p, i) => <li key={i}><RichText text={p} /></li>)}
      </ul>
    )
  }

  const looksMetric = type === 'metrics' || type === 'stats' || d.metrics !== undefined ||
    items.some((item) => typeof item === 'object' && item !== null && ('value' in (item as Record<string, unknown>)))
  if (looksMetric) {
    const metrics = items.map((item, i) => {
      if (typeof item === 'object' && item) {
        const r = item as Record<string, unknown>
        return { label: asText(r.label ?? r.name ?? r.title) || slide.bullets[i] || '', value: asText(r.value ?? r.number) || String(i + 1), note: asText(r.note ?? r.detail) }
      }
      return { label: asText(item), value: String(i + 1), note: '' }
    }).filter((m) => m.label || m.value)
    if (metrics.length) {
      return (
        <div className="slide-diagram sd-metrics" role="group" aria-label={title || '指标图'}>
          {metrics.map((m, i) => (
            <div key={i} className="sd-metric">
              <b>{m.value}</b>
              <span>{m.label}</span>
              {m.note && <small>{m.note}</small>}
            </div>
          ))}
        </div>
      )
    }
  }

  const looksFlow = type === 'process' || type === 'steps' || type === 'flow' || type === 'cycle' ||
    items.some((item) => typeof item === 'object' && item !== null && ('title' in (item as Record<string, unknown>) || 'step' in (item as Record<string, unknown>)))
  if (looksFlow) {
    const steps = items.map((item, i) => {
      if (typeof item === 'object' && item) {
        const r = item as Record<string, unknown>
        const order = Number(r.order)
        return { order: Number.isFinite(order) && order > 0 ? order : i + 1, title: asText(r.title ?? r.label ?? r.step ?? r.name) || `第 ${i + 1} 步`, detail: asText(r.detail ?? r.desc ?? r.note ?? r.text) }
      }
      return { order: i + 1, title: asText(item), detail: '' }
    }).filter((s) => s.title)
    if (steps.length) {
      return (
        <ol className="slide-diagram sd-flow" aria-label={title || '流程图'}>
          {steps.map((s, i) => (
            <li key={i}>
              <i aria-hidden>{s.order}</i>
              <span><strong>{s.title}</strong>{s.detail && <small>{s.detail}</small>}</span>
            </li>
          ))}
        </ol>
      )
    }
  }

  // Structured bars: numeric items or strings.
  const bars = items.map((item, i) => {
    if (typeof item === 'object' && item) {
      const r = item as Record<string, unknown>
      return { label: asText(r.label ?? r.name ?? r.title) || slide.bullets[i] || '', value: Number(r.value ?? r.amount ?? r.score ?? 0) || 0 }
    }
    if (typeof item === 'number') return { label: slide.bullets[i] || `项目 ${i + 1}`, value: item }
    const text = asText(item)
    const m = text.match(/(-?\d+(?:\.\d+)?)\s*%?/)
    return { label: text.replace(/[-]?\d+(?:\.\d+)?\s*%?/, '').trim() || text, value: m ? Number(m[1]) : i + 1 }
  }).filter((b) => b.label)
  if (!bars.length) return null
  const max = Math.max(1, ...bars.map((b) => Math.abs(b.value)))
  return (
    <div className="slide-diagram sd-bars" role="group" aria-label={title || '数据图'}>
      {bars.map((b, i) => (
        <div key={i} className="sd-bar-row">
          <span>{b.label}</span>
          <i aria-hidden><b style={{ width: `${Math.max(6, Math.round((Math.abs(b.value) / max) * 100))}%` }} /></i>
          <em>{b.value}</em>
        </div>
      ))}
    </div>
  )
}

function visualUrl(slide: Slide) {
  const v = slide.visual
  if (!v) return ''
  if (v.image_url) return v.image_url
  if (v.asset_id) return '/v3/studio/assets/' + encodeURIComponent(v.asset_id)
  return ''
}

function SlideVisualView({ slide, full = false }: { slide: Slide; full?: boolean }) {
  const v = slide.visual
  const url = visualUrl(slide)
  if (v && (v.kind === 'image' || url) && url) {
    return <StudioAssetImage url={url} alt={slide.title} className="slide-photo"
      fallback={<DecorativeMotif seed={slide.title + slide.id} full={full} />} />
  }
  if (v && v.diagram) {
    const rendered = <DiagramView diagram={v.diagram} slide={slide} title={slide.title} />
    return rendered ? <div className="slide-diagram-wrap">{rendered}</div> : <DecorativeMotif seed={slide.title + slide.id} full={full} />
  }
  return <DecorativeMotif seed={slide.title + (slide.id ?? '')} full={full} />
}

function effectiveLayout(slide: Slide, index: number, total: number): (typeof LAYOUTS)[number] {
  if (slide.layout && LAYOUTS.includes(slide.layout)) return slide.layout
  if (index === 0) return 'cover'
  if (index === total - 1) return 'summary'
  return 'text_image'
}

function BulletList({ bullets, check = false }: { bullets: string[]; check?: boolean }) {
  if (!bullets.length) return null
  return (
    <ul className={`sl-points${check ? ' is-check' : ''}`}>
      {bullets.map((b, i) => (
        <li key={i}>{check && <i aria-hidden>✓</i>}<span><RichText text={b} /></span></li>
      ))}
    </ul>
  )
}

function EditorialBody({ slide, layout, index, total, deckSubtitle }: {
  slide: Slide; layout: (typeof LAYOUTS)[number]; index: number; total: number; deckSubtitle: string
}) {
  const kicker = <span className="sl-kicker">{String(index + 1).padStart(2, '0')} / {String(total).padStart(2, '0')}</span>
  const heading = <h3 className="sl-title"><RichText text={slide.title} /></h3>
  const visual = <SlideVisualView slide={slide} />

  if (layout === 'cover') {
    return (
      <div className="sl-layout sl-cover">
        <div className="sl-copy">
          {kicker}
          {heading}
          {deckSubtitle && <p className="sl-lead">{deckSubtitle}</p>}
          <BulletList bullets={slide.bullets} />
        </div>
        <div className="sl-visual">{visual}</div>
      </div>
    )
  }
  if (layout === 'agenda') {
    return (
      <div className="sl-layout sl-agenda">
        <div className="sl-agenda-head">{kicker}{heading}</div>
        <ol className="sl-agenda-list">
          {slide.bullets.map((b, i) => (
            <li key={i}><b aria-hidden>{String(i + 1).padStart(2, '0')}</b><span><RichText text={b} /></span></li>
          ))}
        </ol>
        <div className="sl-agenda-motif" aria-hidden><DecorativeMotif seed={slide.title} /></div>
      </div>
    )
  }
  if (layout === 'comparison') {
    const bullets = slide.bullets
    const half = Math.max(1, Math.ceil(bullets.length / 2))
    const cols = [bullets.slice(0, half), bullets.slice(half)].filter((list) => list.length)
    return (
      <div className="sl-layout sl-comparison">
        <div className="sl-head">{kicker}{heading}</div>
        <div className="sl-compare-grid">
          <div className={`sl-compare-cols cols-${cols.length}`}>
            {cols.map((col, ci) => (
              <div key={ci} className="sl-col">
                <strong>{ci === 0 ? '对照 A' : '对照 B'}</strong>
                <ul>
                  {col.map((b, i) => {
                    const [h, detail] = splitBullet(b)
                    return <li key={i}>{h && <b>{h}</b>}<span><RichText text={detail} /></span></li>
                  })}
                </ul>
              </div>
            ))}
          </div>
          <div className="sl-compare-visual">{visual}</div>
        </div>
      </div>
    )
  }
  if (layout === 'metrics') {
    const diagram = slide.visual?.diagram
    const metricSource = asRec(diagram)
    const rawItems = asRows(metricSource.metrics ?? metricSource.items)
    const extracted = slide.bullets.map((b, i) => {
      const item = rawItems[i]
      const r = item && typeof item === 'object' ? item as Record<string, unknown> : {}
      const m = b.match(/(-?\d+(?:\.\d+)?\s*%?|[一二三四五六七八九十]+成)/)
      return { value: asText(r.value ?? r.number) || m?.[0] || String(i + 1).padStart(2, '0'), label: b }
    })
    return (
      <div className="sl-layout sl-metrics">
        <div className="sl-head">{kicker}{heading}</div>
        <div className="sl-metrics-grid">
          {extracted.map((m, i) => (
            <div key={i} className="sl-metric-card">
              <b>{m.value}</b>
              <span><RichText text={m.label} /></span>
            </div>
          ))}
        </div>
        <div className="sl-metrics-visual">{visual}</div>
      </div>
    )
  }
  if (layout === 'process') {
    return (
      <div className="sl-layout sl-process">
        <div className="sl-head">{kicker}{heading}</div>
        <ol className="sl-steps">
          {slide.bullets.map((b, i) => {
            const [h, detail] = splitBullet(b)
            return (
              <li key={i}>
                <i aria-hidden>{i + 1}</i>
                <strong>{h || `步骤 ${i + 1}`}</strong>
                <span><RichText text={h ? detail : b} /></span>
              </li>
            )
          })}
        </ol>
        <div className="sl-process-visual">{visual}</div>
      </div>
    )
  }
  if (layout === 'summary') {
    return (
      <div className="sl-layout sl-summary">
        <div className="sl-copy">
          {kicker}
          {heading}
          <BulletList bullets={slide.bullets} check />
        </div>
        <div className="sl-visual">{visual}</div>
      </div>
    )
  }
  return (
    <div className="sl-layout sl-text-image">
      <div className="sl-copy">
        {kicker}
        {heading}
        <BulletList bullets={slide.bullets} />
      </div>
      <div className="sl-visual">{visual}</div>
    </div>
  )
}

function IllustratedBody({ slide, index, total }: { slide: Slide; index: number; total: number }) {
  return (
    <div className="sl-layout sl-illustrated">
      <div className="sl-illus-art"><SlideVisualView slide={slide} full /></div>
      <div className="sl-illus-copy">
        <span className="sl-kicker">第 {index + 1} / {total} 页</span>
        <h3 className="sl-title"><RichText text={slide.title} /></h3>
        <ul className="sl-points">
          {slide.bullets.map((b, i) => <li key={i}><span><RichText text={b} /></span></li>)}
        </ul>
      </div>
    </div>
  )
}

function saveFile(file: ExportFile, fallback: string) {
  const url = URL.createObjectURL(file.blob)
  const a = document.createElement('a')
  a.href = url
  a.download = file.filename || fallback
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 4000)
}

export function SlideDeck({
  subtitle, slides, theme = 'warm_paper', visualMode = 'editorial', onExportPptx,
}: {
  subtitle: string
  slides: Slide[]
  theme?: string
  visualMode?: string
  onExportPptx?: () => Promise<ExportFile>
}) {
  const [index, setIndex] = useState(0)
  const [full, setFull] = useState(false)
  const [notesOpen, setNotesOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const stage = useRef<HTMLDivElement>(null)
  const safeTheme = (THEMES as readonly string[]).includes(theme) ? theme : 'warm_paper'
  const mode = visualMode === 'illustrated' ? 'illustrated' : 'editorial'
  const slide = slides[index]
  const layout = useMemo(() => (slide ? effectiveLayout(slide, index, slides.length) : 'text_image'), [slide, index, slides.length])

  useEffect(() => { if (index >= slides.length && slides.length) setIndex(slides.length - 1) }, [slides.length, index])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable="true"]')) return
      if (e.key === 'ArrowRight') { e.preventDefault(); setIndex((n) => Math.min(slides.length - 1, n + 1)) }
      if (e.key === 'ArrowLeft') { e.preventDefault(); setIndex((n) => Math.max(0, n - 1)) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [slides.length])
  useEffect(() => {
    const sync = () => setFull(document.fullscreenElement === stage.current)
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])

  async function exportPptx() {
    if (!onExportPptx || exporting) return
    setExporting(true)
    setExportError(null)
    try {
      const file = await onExportPptx()
      if (file) saveFile(file, 'attention-slides.pptx')
    } catch {
      setExportError('PPTX 导出失败，请稍后重试。')
    } finally { setExporting(false) }
  }

  if (!slide) return <p className="studio-muted">这份文稿还没有页面。</p>
  return (
    <div className="studio-deck slide-deck">
      {subtitle && <p className="studio-muted slide-subtitle">{subtitle}</p>}
      <div
        className="studio-stage slide-stage"
        ref={stage}
        data-theme={safeTheme}
        data-layout={layout}
        data-visual-mode={mode}
        aria-label={`第 ${index + 1} / ${slides.length} 页 · ${slide.title}`}
      >
        <div className="slide-canvas" key={`${slide.id ?? index}-${mode}`}>
          {mode === 'illustrated'
            ? <IllustratedBody slide={slide} index={index} total={slides.length} />
            : <EditorialBody slide={slide} layout={layout} index={index} total={slides.length} deckSubtitle={subtitle} />}
        </div>
        <span className="slide-page-no" aria-hidden>{String(index + 1).padStart(2, '0')} / {String(slides.length).padStart(2, '0')}</span>
      </div>
      {slide.speaker_note && (
        <details className="studio-notes slide-notes" open={notesOpen} onToggle={(e) => setNotesOpen(e.currentTarget.open)}>
          <summary>演讲备注</summary>
          <RichText text={slide.speaker_note} />
        </details>
      )}
      <div className="studio-toolbar slide-toolbar">
        <Button type="button" disabled={index === 0} onClick={() => setIndex((n) => n - 1)}>上一页</Button>
        <span className="slide-counter" aria-live="polite">第 {index + 1} / {slides.length} 页</span>
        <Button type="button" disabled={index === slides.length - 1} onClick={() => setIndex((n) => n + 1)}>下一页</Button>
        <div className="studio-thumbs slide-thumbs" role="group" aria-label="页面列表">
          {slides.map((s, i) => (
            <button key={(s.id ?? s.title) + i} type="button" aria-label={`第 ${i + 1} 页`} aria-current={i === index ? 'true' : undefined} onClick={() => setIndex(i)}>{i + 1}</button>
          ))}
        </div>
        {slide.speaker_note && (
          <Button type="button" variant="ghost" aria-expanded={notesOpen} onClick={() => setNotesOpen((v) => !v)}>
            {notesOpen ? '隐藏演讲备注' : '显示演讲备注'}
          </Button>
        )}
        {onExportPptx && (
          <Button type="button" variant="soft" icon={<Download size={15} />} disabled={exporting} onClick={() => void exportPptx()}>
            {exporting ? '导出中…' : '导出 PPTX'}
          </Button>
        )}
        <Button type="button" variant="ghost" icon={full ? <Minimize2 size={15} /> : <Maximize2 size={15} />} onClick={() => {
          const el = stage.current
          if (!el) return
          if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
          else void el.requestFullscreen().catch(() => {})
        }}>{full ? '退出全屏' : '全屏放映'}</Button>
      </div>
      {exportError && <p className="slide-export-error" role="alert">{exportError}</p>}
    </div>
  )
}
