import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, PenLine } from 'lucide-react'
import { Button } from '../../components/ui'
import { useEscape } from '../../lib/shortcuts'
import type { ArticleLocator, Unit } from '../../api/v3_reader'
import { InkToolbar, useInkTools, type InkController } from '../InkCanvas'
import { selection, useSelection, type ReaderProps } from '../shared'
import { blockSpan, type Span } from './highlight'
import { ArticlePage } from './ArticlePage'
import { useArticleWindow } from './useArticleWindow'

export default function ArticleReader({ source, units, annotations, target, select, progress }: ReaderProps) {
  const [mode, setMode] = useState<'select' | 'ink'>('select')
  const [zoom, setZoom] = useState<{ url: string; alt: string }>()
  const inkTools = useInkTools()
  const controllers = useRef(new Map<number, InkController>())
  const [activeCtrl, setActiveCtrl] = useState<InkController | null>(null)
  const activePageRef = useRef(1)

  const win = useArticleWindow({
    source, units, target, onProgress: progress,
    onActivePage: (page) => { activePageRef.current = page },
  })
  const { activePage, blockUnits } = win

  const registerInk = useCallback((page: number, controller: InkController | null) => {
    if (controller) controllers.current.set(page, controller)
    else controllers.current.delete(page)
    if (page === activePageRef.current) setActiveCtrl(controller)
  }, [])
  useEffect(() => {
    activePageRef.current = activePage
    setActiveCtrl(controllers.current.get(activePage) ?? null)
  }, [activePage])
  useEffect(() => {
    if (mode !== 'ink') return
    const current = window.getSelection()
    if (current && !current.isCollapsed) current.removeAllRanges()
  }, [mode])
  useEscape(Boolean(zoom), () => setZoom(undefined))
  useEscape(mode === 'ink' && !zoom, () => setMode('select'))

  const marks = useMemo(() => {
    const map = new Map<string, Span[]>()
    const goal = win.goal?.locator
    for (const loc of [...annotations.map((annotation) => annotation.anchor), goal]) {
      if (loc?.type !== 'article' || loc.from == null || loc.to == null) continue
      const list = map.get(loc.block_id) ?? []
      list.push({ from: loc.from, to: loc.to, active: loc === goal })
      map.set(loc.block_id, list)
    }
    return map
  }, [annotations, win.goal])

  useSelection(win.root, (range) => {
    if (mode !== 'select') return
    const root = win.root.current
    if (!root) return
    const parts = Array.from(root.querySelectorAll<HTMLElement>('[data-block]')).flatMap((block) => {
      const unit = blockUnits.get(block.dataset.block ?? '')
      if (!unit || unit.kind === 'image' || unit.locator.type !== 'article') return []
      const hit = blockSpan(range, block, unit.body)
      if (!hit) return []
      const { from, to, quote } = hit
      return [selection(source, unit.node_id, { ...unit.locator, from, to }, quote)]
    })
    if (parts.length) select(parts)
  })

  const first = units.find((unit) => unit.ordinal === 0) ?? units[0]
  const total = source.unit_count || units.length
  const showTitle = !(first?.kind === 'heading' && (first.level === 1 || first.body === source.title))

  return <>
    <div className="reader-tools">
      <span>正文快照 · {total} 段</span>
      {source.url && /^https?:\/\//i.test(source.url) && <a href={source.url} target="_blank" rel="noopener noreferrer">
        打开原站 <ArrowUpRight size={14} /></a>}
      <Button variant={mode === 'ink' ? 'primary' : 'soft'} size="sm" aria-pressed={mode === 'ink'}
        onClick={() => setMode(m => m === 'ink' ? 'select' : 'ink')} icon={<PenLine size={15} />}>
        {mode === 'ink' ? '退出画笔' : '画笔标注'}
      </Button>
    </div>
    {mode === 'ink' && <InkToolbar tool={inkTools.tool} onTool={inkTools.chooseTool}
      color={inkTools.color} onColor={inkTools.setColor} size={inkTools.size} onSize={inkTools.setSize}
      canUndo={activeCtrl?.canUndo ?? false} canClear={activeCtrl?.canClear ?? false}
      onUndo={() => activeCtrl?.undo()} onClear={() => activeCtrl?.clear()} />}
    <div className={'pane-scroll' + (mode === 'ink' ? ' is-inking' : '')} ref={win.root} onScroll={win.onScroll}>
      <article className={'reader-article' + (mode === 'ink' ? ' is-inking' : '')}>
        {showTitle && <h1>{source.title}</h1>}
        <div className="article-window" style={{ height: win.totalHeight }}>
          {win.mounted.map((spec) => (
            <ArticlePage key={spec.page} spec={spec} source={source} marks={marks}
              goalNodeId={win.goal?.nodeId} mode={mode} showHeads={win.showHeads}
              tool={inkTools.tool} color={inkTools.color} size={inkTools.size}
              onInkPage={win.setActivePage} onRegisterInk={registerInk} inkSlices={win.inkSlices}
              onImageAsk={(unit: Unit, blob: Blob) => {
                if (mode === 'ink' || unit.locator.type !== 'article') return
                select([selection(source, unit.node_id, unit.locator as ArticleLocator, '', blob)])
              }}
              onZoom={(url, alt) => setZoom({ url, alt })}
              onMeasure={win.measure} />
          ))}
        </div>
      </article>
    </div>
    {zoom && <div className="article-image-zoom" role="dialog" aria-modal="true" aria-label="查看图片"
      onMouseDown={e => { if (e.target === e.currentTarget) setZoom(undefined) }}>
      <img src={zoom.url} alt={zoom.alt} />
      <button type="button" onClick={() => setZoom(undefined)}>关闭大图</button>
    </div>}
  </>
}
