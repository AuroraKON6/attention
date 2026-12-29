import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { VibeQA } from '../../api/v3_vibe'
import { isTag, layoutMap, TAG_COLORS, TAG_LABELS, type TagColor } from './vibeTree'

export function VibeMap({ qas, page, title, onJump, onColor, onClose }: {
  qas: VibeQA[]
  page: string
  title: string
  onJump: (thread: string, qa?: string) => void
  onColor: (thread: string, color: string | null) => void
  onClose: () => void
}) {
  const layout = useMemo(() => layoutMap(qas, page, title), [qas, page, title])
  const sc = useRef<HTMLDivElement>(null)
  const [paint, setPaint] = useState<string | null>(null)
  useLayoutEffect(() => {
    sc.current?.querySelector('.cur')?.scrollIntoView({ block: 'center', inline: 'center' })
  }, [page])
  useEffect(() => {
    const el = sc.current
    if (!el) return
    let pan: { x: number; y: number; l: number; t: number } | null = null
    const down = (e: PointerEvent) => {
      const onButton = (e.target as Element).closest?.('button')
      if (e.button === 0 && onButton) return
      if (e.button !== 0 && e.button !== 2) return
      if (e.button === 2) e.preventDefault()
      pan = { x: e.clientX, y: e.clientY, l: el.scrollLeft, t: el.scrollTop }
      el.classList.add('panning')
      try { el.setPointerCapture(e.pointerId) } catch { /* the pointer can leave the window */ }
    }
    const move = (e: PointerEvent) => {
      if (!pan) return
      if ((e.buttons & 3) === 0) { pan = null; el.classList.remove('panning'); return }
      el.scrollLeft = pan.l - (e.clientX - pan.x)
      el.scrollTop = pan.t - (e.clientY - pan.y)
    }
    const stop = () => { pan = null; el.classList.remove('panning') }
    const menu = (e: Event) => e.preventDefault()
    el.addEventListener('contextmenu', menu)
    el.addEventListener('pointerdown', down)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', stop)
    el.addEventListener('pointercancel', stop)
    return () => {
      el.removeEventListener('contextmenu', menu)
      el.removeEventListener('pointerdown', down)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', stop)
      el.removeEventListener('pointercancel', stop)
    }
  }, [])
  const painting = layout.nodes.find(n => n.kind === 'page' && n.thread === paint)
  return <div className="vibe-map" role="dialog" aria-label="学习地图">
    <header>
      <b>地图</b>
      <button type="button" onClick={onClose}>关闭</button>
    </header>
    <div className="vibe-map-scroll" ref={sc} onScroll={() => setPaint(null)}>
      {qas.length === 0 ? <p className="vibe-hint">还没有问题。</p> : <div className="vibe-map-canvas" style={{ width: layout.width, height: layout.height }}>
        <svg width={layout.width} height={layout.height} aria-hidden>
          {layout.paths.map((p, i) => <path key={i} d={p.d} className={p.mark ? 'mark' : ''} />)}
        </svg>
        {layout.nodes.map(n => n.kind === 'mark' ? <button key={n.id} type="button" className="vibe-map-mark" style={{ left: n.x, top: n.y, width: n.w, height: n.h }}
          onClick={() => onJump(n.thread, n.qa)}>{n.title}</button> : <article key={n.id} className={'vibe-map-page' + (n.current ? ' cur' : '')} data-tag={n.color || undefined} style={{ left: n.x, top: n.y, width: n.w }}>
          <button type="button" className="vibe-map-h" onClick={() => onJump(n.thread)}>{n.title}</button>
          {n.thread && <button type="button" className="vibe-map-dot" data-tag={n.color || 'slate'} aria-label="给这一页标颜色" onClick={() => setPaint(paint === n.thread ? null : n.thread)} />}
          {n.lines.map(line => <button key={line.qa} type="button" className="vibe-map-q" onClick={() => onJump(n.thread, line.qa)}>{line.text}</button>)}
          {!n.lines.length && <p className="vibe-map-q">还没有问题</p>}
        </article>)}
        {painting && <div className="vibe-swatches" style={{ left: painting.x + 12, top: painting.y + 40 }}>
          {TAG_COLORS.map(c => <button key={c} type="button" data-tag={c} className={painting.color === c ? 'on' : ''} aria-label={TAG_LABELS[c as TagColor]}
            onClick={() => { onColor(painting.thread, painting.color === c ? null : c); setPaint(null) }} />)}
          {isTag(painting.color) && <button type="button" className="vibe-swatch-clear" onClick={() => { onColor(painting.thread, null); setPaint(null) }}>不标</button>}
        </div>}
      </div>}
    </div>
  </div>
}
