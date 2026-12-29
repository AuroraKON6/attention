import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { ArticleLocator, ArticlePageSpec, Place, Source, Unit } from '../../api/v3_reader'
import { InkCanvas, type InkActiveTool, type InkController } from '../InkCanvas'
import type { InkMapper } from '../ink'
import { SourceImage } from './SourceImage'
import { runs, type Span } from './highlight'

export function createArticleLiveState() {
  return {
    measured: new Map<number, number>(), width: 0, over: 1, overTimer: 0, raf: 0, lastScroll: 0,
    window: [] as number[], active: 1, layout: [] as ArticlePageSpec[], prev: [] as ArticlePageSpec[],
    forced: [] as number[], forceReveal: false, seq: 0, doneKey: 0, revealHold: 0, progress: { last: '' }, moreBusy: false,
    reveal: null as { key: number; nodeId: string; locator: ArticleLocator; page: number } | null,
  }
}

export type ArticlePageProps = {
  spec: ArticlePageSpec
  source: Source
  marks: Map<string, Span[]>
  goalNodeId?: string
  mode: 'select' | 'ink'
  showHeads: boolean
  tool: InkActiveTool
  color: string
  size: number
  onInkPage: (page: number) => void
  onRegisterInk: (page: number, controller: InkController | null) => void
  onImageAsk: (unit: Unit, blob: Blob) => void
  onZoom: (url: string, alt: string) => void
  inkSlices?: number
  onMeasure: (page: number, height: number) => void
}

export function findArticleTarget(root: HTMLElement, blockId: string): HTMLElement | null {
  for (const block of Array.from(root.querySelectorAll<HTMLElement>('[data-block]'))) {
    if (block.dataset.block === blockId) return block
  }
  return root.querySelector<HTMLElement>('mark.is-target') ?? root.querySelector<HTMLElement>('[data-target]')
}

/** Re-center after page measurements settle; layout anchoring must never leave the goal off-screen. */
export function settleArticleTarget(root: HTMLElement, blockId: string): void {
  findArticleTarget(root, blockId)?.scrollIntoView({ block: 'center' })
}

/** Record reading progress from mounted blocks only; never map DOM index to a hidden unit. */
export function recordArticleProgress(root: HTMLElement, blockUnits: Map<string, Unit>, state: { last: string }, report: (place: Place) => void): void {
  const line = root.getBoundingClientRect().top + Math.min(root.clientHeight * 0.25, 110)
  for (const block of Array.from(root.querySelectorAll<HTMLElement>('[data-block]'))) {
    const unit = blockUnits.get(block.dataset.block ?? '')
    if (!unit || block.getBoundingClientRect().bottom < line) continue
    if (unit.node_id !== state.last) {
      state.last = unit.node_id
      report({ node_id: unit.node_id, locator: unit.locator })
    }
    return
  }
}

function sliceInkMapper(canvas: HTMLCanvasElement, page: number, pages: number): InkMapper {
  const total = Math.max(1, pages), index = Math.max(0, Math.min(total - 1, page - 1))
  return {
    toNormalized(clientX, clientY, rect) {
      if (!rect.width || !rect.height) return null
      const x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
      const y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
      return [x, (index + y) / total]
    },
    toDisplay(x, y) {
      return [x * (canvas.clientWidth || 1), (y * total - index) * (canvas.clientHeight || 1)]
    },
    get widthScale() { return canvas.clientWidth || 1 },
  }
}

export function ArticlePage({
  spec, source, marks, goalNodeId, mode, showHeads, tool, color, size,
  onInkPage, onRegisterInk, onImageAsk, onZoom, inkSlices = 1, onMeasure,
}: ArticlePageProps) {
  const { page, top, height, units, loaded } = spec
  const ref = useRef<HTMLElement>(null)
  const registerInk = useCallback((_: number, controller: InkController | null) => onRegisterInk(page, controller), [onRegisterInk, page])
  const virtualMapper = useMemo(() => showHeads ? undefined : (canvas: HTMLCanvasElement) => sliceInkMapper(canvas, page, inkSlices), [showHeads, page, inkSlices])

  useEffect(() => {
    if (!loaded || !ref.current) return
    const el = ref.current
    let last = 0, ready = false
    const report = () => {
      const next = el.offsetHeight
      if (next > 0 && Math.abs(next - last) >= 1) {
        last = next
        onMeasure(page, next)
      }
    }
    const frame = requestAnimationFrame(() => { ready = true; report() })
    const observer = new ResizeObserver(() => { if (ready) report() })
    observer.observe(el)
    return () => { cancelAnimationFrame(frame); observer.disconnect() }
  }, [loaded, page, onMeasure, units])

  if (!loaded) {
    return <section className="article-page is-loading" data-page={page} aria-label={`第 ${page} 页`} aria-busy="true"
      style={{ position: 'absolute', top, left: 0, right: 0, height }}>
      <div className="article-page-loading" role="status">正在载入第 {page} 页…</div>
    </section>
  }

  const renderUnit = (unit: Unit) => {
    const { node_id, body, locator, kind, level, number } = unit
    if (locator.type !== 'article') return null
    if (kind === 'image' && unit.image_id) {
      return <SourceImage key={node_id} sourceId={source.source_id} imageId={unit.image_id}
        alt={unit.alt || '图片'} blockId={locator.block_id} target={node_id === goalNodeId}
        onAsk={blob => onImageAsk(unit, blob)} onZoom={onZoom} />
    }
    const headings = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const
    const Tag = kind === 'heading' ? headings[(level ?? 2) - 1]
      : kind === 'code' || kind === 'table' ? 'pre'
        : kind === 'quote' ? 'blockquote' : 'p'
    return <Tag key={node_id} data-block={locator.block_id} data-kind={kind}
      data-number={number} style={kind === 'list' ? { marginLeft: Math.min(level ?? 1, 5) * 1.4 + 'em' } : undefined}
      data-target={node_id === goalNodeId ? 'true' : undefined}>
      {runs(body, marks.get(locator.block_id) ?? []).map(r => r.marked
        ? <mark key={r.from} className={r.active ? 'is-target' : ''}>{r.text}</mark> : r.text)}
    </Tag>
  }

  const label = source.origin === 'pptx' ? `幻灯片 ${page}` : `第 ${page} 页`
  return (
    <section ref={ref} className="article-page" data-page={page} data-loaded="true" aria-label={label}
      style={{ position: 'absolute', top, left: 0, right: 0 }}>
      {showHeads && <div className="article-page-head" role="heading" aria-level={2}>{label}</div>}
      {units.map(renderUnit)}
      <InkCanvas sourceId={source.source_id} page={showHeads ? page : 1} initialRev={source.reader_rev}
        active={mode === 'ink'} tool={tool} color={color} size={size} mapper={virtualMapper}
        onInteract={() => onInkPage(page)} onRegister={registerInk} />
    </section>
  )
}

export default ArticlePage
