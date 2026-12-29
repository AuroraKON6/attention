import { useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronLeft, ChevronRight, Search } from 'lucide-react'
import type { StudioSource } from '../../../api/v3_studio'
import { INFO_STYLES, THEMES, VIDEO_STYLES, recommendedChips } from './options'

export function Field({ label, hint, children, className }: {
  label: string; hint?: string; children: ReactNode; className?: string
}) {
  return (
    <div className={`sc-field${className ? ' ' + className : ''}`}>
      <span className="sc-field-label">{label}{hint && <small>{hint}</small>}</span>
      {children}
    </div>
  )
}

export function OptionSelect<T extends string>({ label, value, options, onChange, disabled }: {
  label: string
  value: T
  options: readonly { id: T; label: string }[]
  onChange: (value: T) => void
  disabled?: boolean
}) {
  return (
    <label className="sc-select-wrap">
      <span className="sc-field-label">{label}</span>
      <span className="sc-select-pill">
        <select aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as T)}>
          {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
        <ChevronDown size={14} aria-hidden />
      </span>
    </label>
  )
}

export function FormatCards({ label, value, options, onChange }: {
  label: string
  value: string
  options: readonly { id: string; title: string; desc: string; badge?: string }[]
  onChange: (id: string) => void
}) {
  return (
    <div className="sc-field">
      <span className="sc-field-label">{label}</span>
      <div className={`sc-format-cards${options.length > 2 ? ' is-three' : ''}`} role="group" aria-label={label}>
        {options.map((o) => {
          const on = o.id === value
          return (
            <button
              key={o.id}
              type="button"
              className={`sc-format-card${on ? ' is-on' : ''}`}
              aria-pressed={on}
              aria-label={o.title}
              onClick={() => onChange(o.id)}
            >
              <span className="sc-format-top">
                <strong>{o.title}{o.badge && <em className="sc-badge">{o.badge}</em>}</strong>
                <i className="sc-radio" aria-hidden>{on && <Check size={12} />}</i>
              </span>
              <span className="sc-format-desc">{o.desc}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function SwitchRow({ label, desc, checked, onChange }: {
  label: string; desc?: string; checked: boolean; onChange: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="sc-switch-row"
      onClick={() => onChange(!checked)}
    >
      <span className="sc-switch-copy">
        <strong>{label}</strong>
        {desc && <small>{desc}</small>}
      </span>
      <i className="sc-switch" aria-hidden><b /></i>
    </button>
  )
}

export function ThemeCards({ label, value, onChange }: {
  label: string; value: string; onChange: (id: string) => void
}) {
  return (
    <div className="sc-field">
      <span className="sc-field-label">{label}</span>
      <div className="sc-theme-cards" role="group" aria-label={label}>
        {THEMES.map((t) => {
          const on = t.id === value
          return (
            <button
              key={t.id}
              type="button"
              className={`sc-theme-card${on ? ' is-on' : ''}`}
              aria-pressed={on}
              aria-label={t.label}
              title={t.hint}
              data-theme-swatch={t.id}
              onClick={() => onChange(t.id)}
            >
              <span className="sc-theme-swatch" data-swatch={t.id} aria-hidden>
                <i /><i /><i />
              </span>
              <span>{t.label}{on && <Check size={12} />}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function StyleCarousel({ label, kind, value, onChange }: {
  label: string
  kind: 'video' | 'infographic'
  value: string
  onChange: (id: string) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const styles = kind === 'video' ? VIDEO_STYLES : INFO_STYLES
  const [atStart, setAtStart] = useState(true)
  const [atEnd, setAtEnd] = useState(false)
  function sync() {
    const el = ref.current
    if (!el) return
    setAtStart(el.scrollLeft <= 2)
    setAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 2)
  }
  function slide(dir: -1 | 1) {
    ref.current?.scrollBy({ left: dir * 240, behavior: 'smooth' })
  }
  return (
    <div className="sc-field">
      <span className="sc-field-label">{label}</span>
      <div className="sc-carousel" role="group" aria-label={label} data-kind={kind}>
        <button type="button" className="sc-carousel-arrow is-left" aria-label="向左查看更多风格" disabled={atStart} onClick={() => slide(-1)}>
          <ChevronLeft size={16} />
        </button>
        <div className="sc-carousel-track" ref={ref} onScroll={sync}>
          {styles.map((s, i) => {
            const on = s.id === value
            return (
              <button
                key={s.id}
                type="button"
                className={`sc-style-card${on ? ' is-on' : ''}`}
                aria-pressed={on}
                aria-label={s.label}
                data-style-id={s.id}
                onClick={() => onChange(s.id)}
              >
                <span className={`sc-style-thumb is-${kind}`} data-style={s.id} data-variant={i} aria-hidden>
                  <i /><b /><em />
                  {on && <span className="sc-style-check"><Check size={13} /></span>}
                </span>
                <span className="sc-style-name">{s.label}</span>
              </button>
            )
          })}
        </div>
        <button type="button" className="sc-carousel-arrow is-right" aria-label="向右查看更多风格" disabled={atEnd} onClick={() => slide(1)}>
          <ChevronRight size={16} />
        </button>
      </div>
    </div>
  )
}

export function SuggestionChips({ kind, sources, onPick, label = '推荐侧重' }: {
  kind: string
  sources: StudioSource[]
  onPick: (text: string) => void
  label?: string
}) {
  const chips = useMemo(() => recommendedChips(sources), [sources])
  return (
    <div className="sc-chips" role="group" aria-label={label} data-kind={kind}>
      {chips.map((chip, i) => (
        <button key={chip + i} type="button" className="sc-chip" onClick={() => onPick(chip)}>
          <span aria-hidden>＋</span>{chip}
        </button>
      ))}
    </div>
  )
}

export function SourceField({ items, loading, picked, onChange, error }: {
  items: StudioSource[]
  loading: boolean
  picked: Set<string>
  onChange: (next: Set<string>) => void
  error?: string | null
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const q = query.trim().toLocaleLowerCase()
  const shown = useMemo(() => items.filter((s) => !q || s.title.toLocaleLowerCase().includes(q)), [items, q])
  const allOn = shown.length > 0 && shown.every((s) => picked.has(s.ref))

  function paint(refs: StudioSource[], on: boolean) {
    const next = new Set(picked)
    for (const s of refs) {
      if (!on) next.delete(s.ref)
      else if (next.size < 50) next.add(s.ref)
    }
    onChange(next)
  }

  return (
    <div className="sc-source-field">
      <span className="sc-field-label">来源<small>1–50 份</small></span>
      <button
        type="button"
        className={`sc-select-pill is-button${open ? ' is-open' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`选择来源，已选 ${picked.size} 份`}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{picked.size} 份来源</span>
        <ChevronRight size={14} aria-hidden />
      </button>
      {error && !open && <span className="sc-error" role="alert">{error}</span>}
      {open && (
        <div
          className="sc-source-panel"
          role="dialog"
          aria-label="选择来源"
          onKeyDownCapture={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) } }}
        >
          <div className="sc-source-search">
            <Search size={14} aria-hidden />
            <input autoFocus aria-label="搜索来源" placeholder="搜索来源标题" value={query} onChange={(e) => setQuery(e.target.value)} />
            <button type="button" aria-label="关闭来源选择" onClick={() => setOpen(false)}>完成</button>
          </div>
          <div className="sc-source-bar">
            <button type="button" disabled={!shown.length || allOn || picked.size >= 50} onClick={() => paint(shown, true)}>全选当前结果</button>
            <button type="button" disabled={!picked.size} onClick={() => paint(items, false)}>清空</button>
            <span>已选 {picked.size} 份{query ? ` · 当前结果 ${shown.length}` : ''}</span>
          </div>
          <div className="sc-source-list">
            {loading && <p className="sc-muted">正在读取来源…</p>}
            {!loading && !shown.length && <p className="sc-muted">{items.length ? '没有匹配的来源' : '还没有来源，请先在工作台导入或新建笔记。'}</p>}
            {shown.map((s) => {
              const on = picked.has(s.ref)
              return (
                <label key={s.ref} className={`sc-source-row${on ? ' is-on' : ''}`}>
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={!on && picked.size >= 50}
                    aria-label={s.title}
                    onChange={() => paint([s], !on)}
                  />
                  <span>
                    <strong>{s.title}</strong>
                    <small>{s.chars.toLocaleString('zh-CN')} 字 · {s.ref.split(':')[0] === 'doc' ? '笔记' : '资料'}</small>
                  </span>
                </label>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

export function NumberField({ label, value, min, max, onChange, suffix, allowEmpty, placeholder }: {
  label: string
  value: number | null
  min: number
  max: number
  onChange: (next: number | null) => void
  suffix?: string
  allowEmpty?: boolean
  placeholder?: string
}) {
  return (
    <label className="sc-select-wrap">
      <span className="sc-field-label">{label}</span>
      <span className="sc-number-pill">
        <input
          type="number"
          aria-label={label}
          min={min}
          max={max}
          value={value ?? ''}
          placeholder={placeholder}
          onChange={(e) => {
            const raw = e.target.value.trim()
            if (!raw) { onChange(allowEmpty ? null : min); return }
            const n = Number(raw)
            if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, Math.round(n))))
          }}
        />
        {suffix && <span>{suffix}</span>}
      </span>
    </label>
  )
}
