/* Adapted from Tasihi89/vibe-learning (MIT License).
   Copyright (c) 2026 Tasihi89. */
import { createElement, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Bookmark } from 'lucide-react'
import { RichMarkdown } from '../../components/RichMarkdown'
import { katexReady, loadKatex, renderMath } from '../../editor/math'
import { locate, type VibeBlock, type VibeMark } from './parser'
import { sanitizeSvg } from './sanitizeSvg'

type View = Extract<VibeBlock, { t: 'view' }> & {
  svg?: string
  kept?: string
  steps?: Array<{ say?: string; md?: string; svg?: string }>
  items?: Array<{ name?: string; value?: number; label?: string }>
  rows?: Array<{ aspect?: string; values?: string[]; label?: string; value?: string }>
  bottom?: string
  tex?: string
  parts?: Array<{ sym?: string; means?: string }>
  read?: string
  code?: string
  marks?: Array<{ line?: number; note?: string }>
  root?: { name?: string; note?: string; children?: View['root'][]; mark?: boolean | string; id?: string }
  center?: { name?: string; note?: string }
  links?: Array<{ name?: string; rel?: string; note?: string }>
  actors?: Array<{ id?: string; name?: string }>
  chain?: Array<{ text?: string }>
  flip?: string
  pairs?: Array<{ real?: string; like?: string }>
  source?: string
  breaks?: string
  layers?: Array<{ name?: string; note?: string }>
  label?: string
  events?: Array<{ when?: string; what?: string; note?: string }>
  log?: boolean
  unit?: string
}

const REL: Record<string, string> = {
  contains: '包含', partOf: '属于', isa: '是一种', kind: '它的一种', needs: '依赖',
  usedBy: '被依赖', causes: '导致', because: '起因', contrast: '对比', extends: '延伸', example: '例子',
}
const SVG_NS = 'http://www.w3.org/2000/svg'

export type ProseAnchor = VibeMark & { t: string; color?: string | null }

function SafeSvg({ svg }: { svg: string }) {
  const html = useMemo(() => sanitizeSvg(svg), [svg])
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = ref.current?.querySelector('svg')
    if (!node) return
    const vb = (node.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number)
    if (vb.length === 4 && vb[2] > 0) node.style.maxWidth = vb[2] + 'px'
    node.removeAttribute('width')
    node.removeAttribute('height')
  }, [html])
  if (!html) return null
  return <div className="vibe-dw" ref={ref} dangerouslySetInnerHTML={{ __html: html }} />
}

function wrap(root: ParentNode, start: number, end: number, make: (svg: boolean) => Element) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text)
  let pos = 0
  for (const n of nodes) {
    const len = n.data.length
    const a = Math.max(start, pos) - pos
    const b = Math.min(end, pos + len) - pos
    pos += len
    if (b <= a || !n.data.slice(a, b).trim()) continue
    let t = n
    if (a > 0) t = t.splitText(a)
    if (b - a < t.data.length) t.splitText(b - a)
    const parent = t.parentNode
    if (!(parent instanceof Element)) continue
    const el = make(parent.namespaceURI === SVG_NS)
    parent.insertBefore(el, t)
    el.appendChild(t)
  }
}

type PaintedMark = VibeMark & { sourceIndex?: number }

function paintMarks(root: ParentNode, full: string, marks: PaintedMark[], part: 'a' | 'q') {
  marks.forEach((m, i) => {
    const range = locate(full, m)
    if (!range) return
    wrap(root, range[0], range[1], svg => {
      const el = svg ? document.createElementNS(SVG_NS, 'tspan') : document.createElement('mark')
      el.setAttribute('class', 'vibe-hl')
      el.setAttribute('data-m', String(m.sourceIndex ?? i))
      el.setAttribute('data-in', part)
      return el
    })
  })
}

/** Markdown or plain text painted outside React's tree, so highlights never split a React text node. */
export function VibeProse({ text, marks = [], anchors = [], active, part = 'a', plain = false, epoch = '' }: {
  text: string
  marks?: VibeMark[]
  anchors?: ProseAnchor[]
  active?: string | null
  part?: 'a' | 'q'
  plain?: boolean
  epoch?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const painted = useRef<{ sig: string; box: HTMLElement } | null>(null)
  const sig = text + '\n' + part + '\n' + (active ?? '') + '\n' + JSON.stringify(marks) + JSON.stringify(anchors) + (plain ? 'p' : 'm') + epoch
  useLayoutEffect(() => {
    const host = ref.current
    if (!host) return
    const cached = painted.current
    if (cached?.sig === sig) {
      if (cached.box.parentNode !== host) host.replaceChildren(cached.box)
      return
    }
    let cancel = false
    let root: ReturnType<typeof createRoot> | null = null
    const draw = () => {
      if (cancel || !ref.current) return
      const box = document.createElement('div')
      if (plain) box.textContent = text
      else {
        const scratch = document.createElement('div')
        root = createRoot(scratch)
        flushSync(() => { root?.render(createElement(RichMarkdown, { text })) })
        const clone = scratch.cloneNode(true) as HTMLElement
        root.unmount()
        root = null
        while (clone.firstChild) box.appendChild(clone.firstChild)
      }
      const full = box.textContent ?? ''
      paintMarks(box, full, marks, part)
      const again = box.textContent ?? ''
      for (const a of anchors) {
        const range = locate(again, a)
        if (!range) continue
        wrap(box, range[0], range[1], svg => {
          const el = svg ? document.createElementNS(SVG_NS, 'tspan') : document.createElement('span')
          el.setAttribute('class', 'vibe-cm' + (active === a.t ? ' on' : ''))
          el.setAttribute('data-t', a.t)
          if (a.color) el.setAttribute('data-tag', a.color)
          return el
        })
      }
      painted.current = { sig, box }
      ref.current.replaceChildren(box)
      ref.current.dispatchEvent(new Event('vibe-painted', { bubbles: true }))
    }
    if (!plain && /[$\\]/.test(text) && !katexReady()) void loadKatex().then(draw)
    else queueMicrotask(draw)
    return () => { cancel = true; root?.unmount() }
  }, [sig])
  return <div ref={ref} className={plain ? 'vibe-plain' : 'vibe-prose'} data-vibe-text="" />
}

function sliceRange<T extends VibeMark>(full: string, start: number, len: number, items: T[]): T[] {
  const out: T[] = []
  for (const [sourceIndex, item] of items.entries()) {
    const range = locate(full, item)
    if (!range) continue
    const a = Math.max(range[0], start)
    const b = Math.min(range[1], start + len)
    if (b > a) out.push({ ...item, sourceIndex, start: a - start, end: b - start, text: full.slice(a, b) })
  }
  return out
}

export function VibeAnswer({ blocks, marks = [], anchors = [], active, recall, stepAt, onStep, onKeep }: {
  blocks: VibeBlock[]
  marks?: VibeMark[]
  anchors?: ProseAnchor[]
  active?: string | null
  recall?: boolean
  stepAt?: Record<number, number>
  onStep?: (index: number, n: number) => void
  onKeep?: (index: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [cuts, setCuts] = useState<Array<{ start: number; len: number; full: string }>>([])
  const textKey = blocks.map(b => (b.t === 'text' ? b.md : b.kind)).join('\u0001')
  useLayoutEffect(() => {
    const host = ref.current
    if (!host) return
    const measure = () => {
      const roots = [...host.querySelectorAll<HTMLElement>('[data-vibe-text]')]
      const full = roots.map(r => r.textContent ?? '').join('')
      let pos = 0
      const next = roots.map(r => {
        const len = (r.textContent ?? '').length
        const cut = { start: pos, len, full }
        pos += len
        return cut
      })
      setCuts(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
    }
    measure()
    host.addEventListener('vibe-painted', measure)
    return () => host.removeEventListener('vibe-painted', measure)
  }, [textKey])
  let seen = 0
  return <div ref={ref} className={recall ? 'vibe-answer vibe-recall' : 'vibe-answer'}>
    {blocks.map((b, i) => {
      if (b.t !== 'text') {
        return <VibeBlockView key={i} block={b} step={stepAt?.[i] ?? 0} onStep={n => onStep?.(i, n)}
          kept={Boolean((b as { kept?: string }).kept)} onKeep={onKeep && b.kind === 'draw' ? () => onKeep(i) : undefined} />
      }
      const cut = cuts[seen++]
      const localMarks = cut ? sliceRange(cut.full, cut.start, cut.len, marks) : []
      const localAnchors = cut ? sliceRange(cut.full, cut.start, cut.len, anchors) : []
      return <VibeProse key={i} text={b.md} marks={localMarks} anchors={localAnchors} active={active} />
    })}
  </div>
}

function Steps({ block, step, onStep }: { block: View; step: number; onStep?: (n: number) => void }) {
  const steps = (block.steps ?? []).filter(s => s && (s.md || s.say || s.svg)).slice(0, 16)
  const layer = Boolean(block.svg) || !steps.some(s => s.svg)
  const says = layer && steps.length > 0 && steps.every(s => !s.md)
  const pic = useRef<HTMLDivElement>(null)
  const page = Math.max(0, Math.min(step, Math.max(steps.length - 1, 0)))
  useLayoutEffect(() => {
    const root = pic.current
    if (!root) return
    const at = page + 1
    root.querySelectorAll<HTMLElement>('[data-step]').forEach(el => {
      const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(el.getAttribute('data-step') || '')
      el.classList.remove('vibe-halo')
      if (!m) return
      const a = Number(m[1])
      const b = m[2] != null ? Number(m[2]) : Number.POSITIVE_INFINITY
      el.classList.toggle('vibe-st-off', at < a || at > b)
      if (m[2] != null && a === b && at === a) {
        void el.getBoundingClientRect()
        el.classList.add('vibe-halo')
      }
    })
    root.querySelectorAll<HTMLElement>('[data-say]').forEach(el => {
      const n = Number.parseInt(el.getAttribute('data-say') || '', 10)
      if (!n) return
      el.classList.toggle('vibe-st-off', at < n)
      el.classList.toggle('vibe-said', at > n)
    })
  }, [page, block.svg])
  if (layer && !steps.length) return <SafeSvg svg={block.svg || ''} />
  return <div className={'vibe-st' + (layer ? ' layer' : '') + (says ? ' says' : '')}>
    {steps.map((s, i) => <div key={i} className={'vibe-st-frame' + (i === page ? ' on' : '')}>
      {s.md ? <RichMarkdown text={s.md} /> : !says && s.say}
      {!layer && s.svg ? <SafeSvg svg={s.svg} /> : null}
    </div>)}
    {layer ? <div className="vibe-st-pic" ref={pic}><SafeSvg svg={block.svg || ''} /></div> : null}
    {says && <p className="vibe-narration" aria-live="polite">{steps[page].say}</p>}
    <div className="vibe-st-bar">
      <button type="button" disabled={page <= 0} onClick={() => onStep?.(page - 1)}>上一步</button>
      <span className="vibe-st-dots">{steps.map((_, i) =>
        <button key={i} type="button" className={'vibe-st-dot' + (i === page ? ' on' : '')} aria-label={'第 ' + (i + 1) + ' 步'} onClick={() => onStep?.(i)} />)}</span>
      <button type="button" disabled={page >= steps.length - 1} onClick={() => onStep?.(page + 1)}>下一步</button>
    </div>
  </div>
}

function Formula({ block }: { block: View }) {
  const ref = useRef<HTMLDivElement>(null)
  const tex = block.tex || ''
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    let cancel = false
    const draw = () => { if (!cancel && ref.current) renderMath(ref.current, tex, true) }
    el.textContent = tex
    if (katexReady()) draw()
    else void loadKatex().then(draw)
    return () => { cancel = true }
  }, [tex])
  return <>
    <div className="vibe-fm" ref={ref} />
    {(block.parts ?? []).length > 0 && <dl className="vibe-parts">{block.parts?.map((p, i) =>
      <div key={i}><dt>{p.sym}</dt><dd>{p.means}</dd></div>)}</dl>}
    {block.read && <p className="vibe-bottom">{block.read}</p>}
  </>
}

function Tree({ node, depth, mark }: { node?: View['root']; depth: number; mark?: string | boolean }) {
  if (!node || depth > 4) return null
  const on = node.mark === true || (node.id != null && node.id === mark)
  return <li>
    <span className={on ? 'vibe-mark' : ''}><b>{node.name}</b>{node.note && <small>{node.note}</small>}</span>
    {(node.children ?? []).length > 0 && <ul>{node.children?.slice(0, 8).map((kid, i) => <Tree key={i} node={kid} depth={depth + 1} mark={mark} />)}</ul>}
  </li>
}

function Extra({ block }: { block: View }) {
  const k = block.kind
  if (k === 'tree') return <div className="vibe-tree"><ul><Tree node={block.root} depth={0} mark={block.root?.mark} /></ul></div>
  if (k === 'web') {
    const links = (block.links ?? []).slice(0, 10)
    const n = links.length || 1
    return <div className="vibe-web">
      <div className="vibe-web-graph">
        <svg viewBox="0 0 100 100" aria-hidden>{links.map((l, i) => {
          const a = -Math.PI / 2 + (i * 2 * Math.PI) / n
          return <line key={i} x1="50" y1="50" x2={50 + 38 * Math.cos(a)} y2={50 + 39 * Math.sin(a)} className={'vibe-rel vibe-rel-' + (l.rel || 'example')} />
        })}</svg>
        <b className="vibe-web-center">{block.center?.name}</b>
        {links.map((l, i) => {
          const a = -Math.PI / 2 + (i * 2 * Math.PI) / n
          return <span key={i} className="vibe-web-node" style={{ left: (50 + 38 * Math.cos(a)) + '%', top: (50 + 39 * Math.sin(a)) + '%' }}>{l.name}</span>
        })}
      </div>
      <p>{links.map(l => (REL[l.rel || ''] || '相关') + ' ' + (l.name || '')).join(' · ')}</p>
    </div>
  }
  if (k === 'flow') {
    const steps = ((block.steps ?? []) as Array<{ title?: string; body?: string }>).slice(0, 8)
    return <ol className="vibe-flow">{steps.map((s, i) => <li key={i}><span>{i + 1}</span><div><b>{s.title}</b>{s.body && <RichMarkdown text={s.body} />}</div></li>)}</ol>
  }
  if (k === 'cause') return <div className="vibe-cause">{(block.chain ?? []).slice(0, 8).map((c, i) =>
    <div key={i}>{i > 0 && <div className="vibe-cause-arrow">所以</div>}<p>{c.text}</p></div>)}{block.flip && <p className="vibe-bottom">{block.flip}</p>}</div>
  if (k === 'analogy') return <div className="vibe-an">{(block.pairs ?? []).slice(0, 8).map((p, i) =>
    <div key={i} className="vibe-an-row"><span>{p.real}</span><i>⟷</i><span>{p.like}</span></div>)}{block.breaks && <p className="vibe-bottom">哪里不像：{block.breaks}</p>}</div>
  if (k === 'layers') return <div className="vibe-layers">{(block.layers ?? []).slice(0, 6).map((l, i) =>
    <div key={i} className="vibe-layer"><b>{l.name}</b>{l.note && <small>{l.note}</small>}</div>)}</div>
  if (k === 'timeline') return <ol className="vibe-tl">{(block.events ?? []).slice(0, 12).map((e, i) =>
    <li key={i}><span>{e.when}</span><div><b>{e.what}</b>{e.note && <small>{e.note}</small>}</div></li>)}</ol>
  if (k === 'scale') {
    const items = (block.items ?? []).slice(0, 10).map(it => ({ ...it, value: Number(it.value) || 0 }))
    const vals = items.map(it => block.log ? Math.log10(Math.max(it.value, 1e-12)) : it.value)
    const max = Math.max(...vals, 0)
    const min = block.log ? Math.min(...vals) : 0
    return <div className="vibe-scale">{items.map((it, i) => {
      const w = max === min ? 100 : 6 + ((vals[i] - min) / (max - min)) * 94
      return <div key={i} className="vibe-scale-row"><span>{it.name}</span><i><b style={{ width: w + '%' }} /></i><em>{it.label || String(it.value)}{block.unit ? ' ' + block.unit : ''}</em></div>
    })}</div>
  }
  return null
}

function Body({ block, step, onStep }: { block: View; step: number; onStep?: (n: number) => void }) {
  if (block.kind === 'draw') return <SafeSvg svg={block.svg || ''} />
  if (block.kind === 'steps') return <Steps block={block} step={step} onStep={onStep} />
  if (block.kind === 'compare') {
    const items = (block.items ?? []).slice(0, 4)
    const rows = (block.rows ?? []).slice(0, 8)
    return <>
      <div className="vibe-compare" style={{ gridTemplateColumns: `minmax(72px,.8fr) repeat(${Math.max(items.length, 1)}, minmax(0,1fr))` }}>
        <b />
        {items.map((it, i) => <b key={'h' + i}>{it.name}</b>)}
        {rows.flatMap((r, i) => [<b key={'a' + i}>{r.aspect}</b>, ...items.map((_, j) => <span key={i + '-' + j}>{r.values?.[j] ?? ''}</span>)])}
      </div>
      {block.bottom && <p className="vibe-bottom">{block.bottom}</p>}
    </>
  }
  if (block.kind === 'instance' && block.code) {
    const lines = block.code.replace(/\n$/, '').split('\n').slice(0, 40)
    const at = new Set((block.marks ?? []).map(m => m.line))
    return <>
      <pre className="vibe-code">{lines.map((ln, i) => <span key={i} className={at.has(i + 1) ? 'on' : ''}><i>{i + 1}</i>{ln + '\n'}</span>)}</pre>
      <ol>{(block.marks ?? []).map((m, i) => <li key={i}>第 {m.line} 行：{m.note}</li>)}</ol>
    </>
  }
  if (block.kind === 'instance') return <dl className="vibe-rows">{(block.rows ?? []).slice(0, 12).map((r, i) => <div key={i}><dt>{r.label}</dt><dd>{r.value}</dd></div>)}</dl>
  if (block.kind === 'formula') return <Formula block={block} />
  return <Extra block={block} />
}

export function VibeBlockView({ block, step = 0, onStep, kept, onKeep }: {
  block: VibeBlock
  step?: number
  onStep?: (n: number) => void
  kept?: boolean
  onKeep?: () => void
}) {
  if (block.t === 'text') return <VibeProse text={block.md} />
  const view = block as View
  return <figure className={'vibe-fig vibe-k-' + view.kind} aria-label={view.alt || view.title || '图解'}>
    {(view.title || onKeep) && <figcaption>
      <span>{view.title}</span>
      {onKeep && view.kind === 'draw' && <button type="button" className={kept ? 'vibe-keep on' : 'vibe-keep'} aria-pressed={!!kept} aria-label={kept ? '移出思维模型' : '收进思维模型'} onClick={onKeep}><Bookmark size={16} /></button>}
    </figcaption>}
    <Body block={view} step={step} onStep={onStep} />
  </figure>
}

export function VibeStreamBlocks({ blocks, stepAt, onStep, onKeep }: {
  blocks: VibeBlock[]
  stepAt?: Record<number, number>
  onStep?: (index: number, n: number) => void
  onKeep?: (index: number) => void
}) {
  return <>{blocks.map((b, i) => <VibeBlockView key={i} block={b} step={stepAt?.[i] ?? 0}
    onStep={n => onStep?.(i, n)} kept={b.t === 'view' && Boolean((b as View).kept)}
    onKeep={onKeep && b.t === 'view' && b.kind === 'draw' ? () => onKeep(i) : undefined} />)}</>
}

export function useStepMemory() {
  const [stepAt, setStepAt] = useState<Record<string, number>>({})
  function finishPending(id?: string) {
    setStepAt(prev => {
      const next = { ...prev }
      for (const key of Object.keys(prev)) {
        if (!key.startsWith('pending:')) continue
        if (id) next[id + key.slice('pending'.length)] = prev[key]
        delete next[key]
      }
      return next
    })
  }
  return { stepAt, finishPending, set: (key: string, n: number) => setStepAt(prev => ({ ...prev, [key]: n })) }
}
