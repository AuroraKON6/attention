import { useEffect, useRef, useState } from 'react'
import { reader, type Cue, type VideoLocator } from '../../api/v3_reader'
import { clock } from '../../lib/format'
import { useAsync } from '../../lib/hooks'
import { Button } from '../../components/ui'
import { selection, useSelection, type ReaderProps } from '../shared'

export const timestamp = (ms: number) => clock(ms / 1000) + '.' + String(ms % 1000).padStart(3, '0')

function locator(cue: Cue): VideoLocator {
  const { start_ms, end_ms, cue_index } = cue
  return { type: 'video', clock: 'cue', start_ms, end_ms: end_ms ?? undefined, cue_index }
}

export function Timeline({ source, annotations, target, select, seek, ms, supplement }:
  Pick<ReaderProps, 'source' | 'annotations' | 'target' | 'select'> & {
    seek: (loc: VideoLocator) => void; ms: number; supplement: () => void
  }) {
  const [input, setInput] = useState('')
  const [q, setQuery] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const timeline = useAsync(() => reader.timeline(source.source_id, q), [source.source_id, q])
  const cues = timeline.data ?? []

  useEffect(() => {
    const id = setTimeout(() => setQuery(input.trim()), 220)
    return () => clearTimeout(id)
  }, [input])
  useEffect(() => { setInput(''); setQuery('') }, [target])
  useEffect(() => {
    const loc = target?.locator
    if (loc?.type !== 'video') return
    const cue = cues.find(c => c.cue_index === loc.cue_index) ?? cues.slice().reverse().find(c => c.start_ms <= loc.start_ms)
    if (cue && root.current) {
      const el = root.current.querySelector<HTMLElement>('[data-cue="' + cue.cue_index + '"]')
      if (el) root.current.scrollTop = el.offsetTop - 15
    }
  }, [target, timeline.data])

  const excerpt = (cue: Cue) => selection(source, cue.node_id, locator(cue), cue.text)
  useSelection(root, range => {
    const selected = Array.from(root.current!.querySelectorAll('.cue-text')).flatMap((span, i) =>
      range.intersectsNode(span) ? [excerpt(cues[i])] : [])
    if (selected.length) select(selected, '按完整字幕摘录')
  })
  const marked = new Set(annotations.flatMap(a => a.anchor.type === 'video' ? [a.anchor.cue_index] : []))

  return <section className="reader-timeline">
    <div className="reader-tools">
      <input type="search" className="input" value={input} aria-label="搜索字幕" placeholder="搜索字幕"
        onChange={e => setInput(e.target.value)} />
      <Button variant="ghost" onClick={supplement}>补交字幕</Button>
    </div>
    <div ref={root} className="cue-list">
      {timeline.error != null ? <button onClick={timeline.reload}>字幕加载失败，点此重试</button> :
        timeline.loading ? <p>查找字幕中…</p> : !cues.length ? <p>{q ? '没有匹配的字幕' : '暂无字幕，可补交字幕或手动记录时间点。'}</p> :
        cues.map(c => <div key={c.cue_index} data-cue={c.cue_index}
          className={'cue' + (ms >= c.start_ms && (c.end_ms == null || ms < c.end_ms) ? ' is-current' : '')}>
          <button className="mono" onClick={() => seek(locator(c))} title={'跳至 ' + timestamp(c.start_ms)}>
            {timestamp(c.start_ms)}{c.precision === 'second' && <small>秒级</small>}
          </button>
          <span className="cue-text" data-mark={marked.has(c.cue_index)} onClick={() => {
            if (window.getSelection()?.isCollapsed) seek(locator(c))
          }}>{c.text}</span>
          <button onClick={() => select([excerpt(c)])}>摘录</button>
        </div>)}
    </div>
  </section>
}
