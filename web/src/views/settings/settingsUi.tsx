import type { ReactNode } from 'react'
import { cx } from '../../lib/format'

export function Switch({
  checked, onChange, label, disabled, testId,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  testId?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      data-setting-switch={testId}
      className={cx('sc-switch', checked && 'is-on')}
      onClick={() => onChange(!checked)}
    >
      <span className="sc-switch-thumb" aria-hidden />
    </button>
  )
}

export function Card({
  title, desc, icon, actions, children, className, testId, id,
}: {
  title?: ReactNode
  desc?: ReactNode
  icon?: ReactNode
  actions?: ReactNode
  children: ReactNode
  className?: string
  testId?: string
  id?: string
}) {
  return (
    <section id={id} className={cx('sc-card', className)} data-settings-card={testId}>
      {(title || desc || actions) && (
        <header className="sc-card-head">
          <div className="sc-card-heading">
            {icon && <span className="sc-card-icon" aria-hidden>{icon}</span>}
            <div className="sc-card-titles">
              {title && <h2>{title}</h2>}
              {desc && <p>{desc}</p>}
            </div>
          </div>
          {actions && <div className="sc-card-actions">{actions}</div>}
        </header>
      )}
      <div className="sc-card-body">{children}</div>
    </section>
  )
}

export function SettingRow({
  title, desc, children, stacked, className, testId,
}: {
  title: ReactNode
  desc?: ReactNode
  children?: ReactNode
  stacked?: boolean
  className?: string
  testId?: string
}) {
  return (
    <div className={cx('sc-row', stacked && 'is-stacked', className)} data-setting-row={testId}>
      <div className="sc-row-text">
        <div className="sc-row-title">{title}</div>
        {desc && <div className="sc-row-desc">{desc}</div>}
      </div>
      {children != null && <div className="sc-row-control">{children}</div>}
    </div>
  )
}

export function Choice<T extends string>({
  value, options, onChange, label, className,
}: {
  value: T
  options: { value: T; label: ReactNode; icon?: ReactNode }[]
  onChange: (value: T) => void
  label: string
  className?: string
}) {
  return (
    <div className={cx('sc-choice', className)} role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          className={cx('sc-choice-item', option.value === value && 'is-active')}
          onClick={() => onChange(option.value)}
        >
          {option.icon}
          {option.label}
        </button>
      ))}
    </div>
  )
}

export function Badge({ children, tone = 'neutral', className }: { children: ReactNode; tone?: 'neutral' | 'accent' | 'green' | 'danger'; className?: string }) {
  return <span className={cx('sc-badge', `is-${tone}`, className)}>{children}</span>
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* fall through to legacy copy */ }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

export function formatBytes(value = 0): string {
  if (value >= 1024 ** 3) return (value / 1024 ** 3).toFixed(1) + ' GiB'
  if (value >= 1024 ** 2) return (value / 1024 ** 2).toFixed(value >= 10 * 1024 ** 2 ? 0 : 1) + ' MiB'
  if (value >= 1024) return Math.round(value / 1024) + ' KiB'
  return Math.max(0, Math.round(value)) + ' B'
}

export function ProgressRing({ value, total, size = 28, stroke = 3 }: { value: number; total: number; size?: number; stroke?: number }) {
  const ratio = total > 0 ? Math.max(0, Math.min(1, value / total)) : 0
  const radius = (size - stroke) / 2
  const circumference = 2 * Math.PI * radius
  return (
    <svg className="sc-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--line-strong)" strokeWidth={stroke} />
      <circle
        cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--accent)" strokeWidth={stroke}
        strokeLinecap="round" strokeDasharray={`${circumference * ratio} ${circumference}`}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  )
}
