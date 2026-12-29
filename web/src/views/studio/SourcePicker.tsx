import { useEffect, useRef, useState } from 'react'
import { AlignLeft, Clapperboard, FileText, Globe, NotebookPen, PanelLeftClose, Plus, type LucideIcon } from 'lucide-react'
import type { SourceKind, StudioSource } from '../../api/v3_studio'
import { Button } from '../../components/ui'
import { BrandLoader } from '../../components/BrandLoader'
import { navigate } from '../../lib/hooks'

const ICONS: Record<SourceKind, LucideIcon> = {
  note: NotebookPen,
  pdf: FileText,
  article: Globe,
  video: Clapperboard,
  text: AlignLeft,
}
const NAMES: Record<SourceKind, string> = { note: '笔记', pdf: 'PDF', article: '网页', video: '视频', text: '文本' }

export function SourcePicker({
  items, loading, picked, onChange,   collapsed, onCollapse, focusRef, active,
}: {
  items: StudioSource[]
  loading: boolean
  picked: Set<string>
  onChange: (next: Set<string>) => void
  collapsed: boolean
  onCollapse: (() => void) | null
  focusRef: string | null
  active: boolean
}) {
  const [query, setQuery] = useState('')
  const list = useRef<HTMLDivElement>(null)
  const q = query.trim().toLocaleLowerCase()
  const shown = items.filter((s) => !q || s.title.toLocaleLowerCase().includes(q))
  const chosen = items.filter((s) => picked.has(s.ref))
  const chars = chosen.reduce((n, s) => n + s.chars, 0)
  const allOn = shown.length > 0 && shown.every((s) => picked.has(s.ref))

  useEffect(() => {
    if (!focusRef || !list.current) return
    list.current.querySelector<HTMLElement>(`[data-ref="${CSS.escape(focusRef)}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [focusRef, active])

  function paint(refs: StudioSource[], on: boolean) {
    const next = new Set(picked)
    for (const s of refs) {
      if (!on) next.delete(s.ref)
      else if (next.size < 50) next.add(s.ref)
    }
    onChange(next)
  }

  return (
    <section className={`studio-sources${active ? ' is-on' : ''}${collapsed ? ' is-collapsed' : ''}`} aria-label="来源">
      <header className="studio-pane-head">
        <h2>来源</h2>
        <Button type="button" size="sm" variant="soft" icon={<Plus size={15} />} onClick={() => navigate('learn')}>导入/新建</Button>
        {onCollapse && <Button type="button" size="sm" variant="ghost" aria-label="折叠来源" title="折叠来源" onClick={onCollapse} icon={<PanelLeftClose size={16} />} />}
      </header>
      <label className="studio-search">
        <span className="sr-only">筛选来源</span>
        <input value={query} placeholder="筛选来源" aria-label="筛选来源" onChange={(e) => setQuery(e.target.value)} />
      </label>
      <div className="studio-capability-note" data-byok-boundary role="note">
        <p><strong>能力边界</strong> · 自带 Key 是文本模型直连：文本问答与文本 Studio 在端点可用时消耗自己的服务商额度。</p>
        <p>文件、目录、联网 Agent 在 v1.3.0 的 BYOK 模式不可用，不提供第二套 Agent；Agent 图片文件工具只给元数据，不等于图片理解，只有 capabilities 明确 vision_enabled 的既有直连视觉路径才可用。Agent PDF 上限 64 页，主阅读器上限 1000 页，两者不混写。</p>
        <p>BYOK 不免会员、不绕过 plan 到期和中心功能门槛；中转服务与 BYOK 的可用能力分别展示，按各自实际能力使用。</p>
      </div>
      <div className="studio-selectbar">
        <button type="button" onClick={() => paint(shown, true)} disabled={!shown.length || allOn || picked.size >= 50}>全选</button>
        <button type="button" onClick={() => paint(shown, false)} disabled={!chosen.length}>取消全选</button>
        <span>已选 {chosen.length} 份来源{picked.size >= 50 && '（已达上限）'} · {chars.toLocaleString('zh-CN')} 字</span>
      </div>
      <div className="studio-source-list" ref={list}>
        {loading && <p className="studio-muted"><BrandLoader variant="inline" /> 正在读取来源…</p>}
        {!loading && shown.length === 0 && <p className="studio-muted">{items.length ? '没有匹配的来源' : '还没有来源。到工作台导入或新建。'}</p>}
        {shown.map((s) => {
          const Icon = ICONS[s.kind] ?? FileText
          const on = picked.has(s.ref)
          return (
            <label key={s.ref} className={`studio-source${on ? ' is-on' : ''}${focusRef === s.ref ? ' is-focus' : ''}`} data-ref={s.ref}>
              <input type="checkbox" checked={on} disabled={!on && picked.size >= 50} onChange={() => paint([s], !on)} aria-label={s.title} />
              <Icon size={16} aria-hidden />
              <span>
                <strong title={s.title}>{s.title}</strong>
                <small>{NAMES[s.kind] ?? '资料'} · {s.chars.toLocaleString('zh-CN')} 字</small>
              </span>
            </label>
          )
        })}
      </div>
    </section>
  )
}
