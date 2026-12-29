import { useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { AlertCircle, AlertTriangle, Info, X } from 'lucide-react'
import { cx } from '../lib/format'
import { BrandLoader } from './BrandLoader'
import type { Health } from '../api/types'
import { useEscape } from '../lib/shortcuts'

type BtnVariant = 'primary' | 'secondary' | 'ghost' | 'soft'

export function Button({
  variant = 'secondary',
  size,
  icon,
  loading,
  disabled,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: BtnVariant
  size?: 'sm' | 'lg'
  icon?: ReactNode
  loading?: boolean
}) {
  return (
    <button
      className={cx('btn', `btn-${variant}`, size && `btn-${size}`, !children && 'btn-icon', className)}
      {...rest}
      disabled={disabled || loading}
    >
      {loading ? <BrandLoader variant="inline" /> : icon}
      {children}
    </button>
  )
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size,
  label,
  className,
}: {
  value: T
  options: { value: T; label: ReactNode; icon?: ReactNode; disabled?: boolean; title?: string }[]
  onChange: (v: T) => void
  size?: 'sm'
  label: string
  className?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [thumb, setThumb] = useState<{ x: number; w: number } | null>(null)

  useLayoutEffect(() => {
    const el = ref.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
    if (!el) return
    const measure = () => setThumb({ x: el.offsetLeft, w: el.offsetWidth })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [value, options.length])

  return (
    <div ref={ref} role="group" aria-label={label} className={cx('seg', size === 'sm' && 'seg-sm', className)}>
      {thumb && <span className="seg-thumb" style={{ width: thumb.w, transform: `translateX(${thumb.x - 2}px)`, left: 2 }} />}
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className="seg-item"
          aria-pressed={o.value === value}
          disabled={o.disabled}
          title={o.title}
          onClick={() => onChange(o.value)}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Skeleton({ w, h = 12, r, className }: { w?: number | string; h?: number; r?: number; className?: string }) {
  return <span className={cx('skel', className)} style={{ width: w ?? '100%', height: h, borderRadius: r }} />
}

export function HealthPill({ health, children }: { health: Health; children?: ReactNode }) {
  const label = { solid: '已掌握', fading: '渐忘', blindspot: '盲区' }[health]
  return (
    <span className={`pill pill-${health}`}>
      <span className={`dot dot-${health}`} />
      {children ?? label}
    </span>
  )
}

export function Banner({
  tone = 'info',
  title,
  children,
  action,
  onClose,
}: {
  tone?: 'info' | 'warn' | 'danger'
  title: ReactNode
  children?: ReactNode
  action?: ReactNode
  onClose?: () => void
}) {
  const Icon = tone === 'danger' ? AlertCircle : tone === 'warn' ? AlertTriangle : Info
  return (
    <div className={`banner banner-${tone}`} role={tone === 'danger' ? 'alert' : 'status'}>
      <Icon size={15} strokeWidth={1.8} />
      <div className="banner-body">
        <div className="banner-title">{title}</div>
        {children && <div className="banner-desc">{children}</div>}
      </div>
      {action}
      {onClose && <Button variant="ghost" size="sm" icon={<X size={14} />} aria-label="关闭" onClick={onClose} />}
    </div>
  )
}

export function Empty({
  icon,
  title,
  children,
  actions,
}: {
  icon: ReactNode
  title: ReactNode
  children?: ReactNode
  actions?: ReactNode
}) {
  return (
    <div className="empty">
      <div className="empty-mark">{icon}</div>
      <div className="empty-title">{title}</div>
      {children && <div className="empty-desc">{children}</div>}
      {actions && <div className="empty-actions">{actions}</div>}
    </div>
  )
}

export function Dialog({
  title,
  onClose,
  children,
  footer,
  wide,
}: {
  title: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
}) {
  useEscape(true, onClose)
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={cx('dialog', wide && 'is-wide')} role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-title">{title}</div>
          <Button variant="ghost" size="sm" icon={<X size={15} />} aria-label="关闭" onClick={onClose} />
        </div>
        <div className="dialog-body">{children}</div>
        {footer && <div className="dialog-foot">{footer}</div>}
      </div>
    </div>
  )
}
