import { useId, type CSSProperties } from 'react'
import { cx } from '../lib/format'
import '../styles/brand-loader.css'

export type BrandLoaderVariant = 'splash' | 'panel' | 'inline'

export interface BrandLoaderProps {
  variant?: BrandLoaderVariant
  label?: string
  className?: string
}

const STOPS = [
  ['0%', '#F8BCB8'],
  ['25%', '#CABAF9'],
  ['55%', '#B8EAF7'],
  ['75%', '#D2F6DF'],
  ['90%', '#FCEDB4'],
  ['100%', '#F9CBC7'],
] as const

// 01-Peak geometry is shared verbatim with Shell.tsx LogoMark.
const BARS = [
  'M0 136L28.7 112.6V203.6L0 227Z',
  'M43 79.65L71.7 56.2V191.5L43 215.2Z',
  'M86 23.6L114.8 0V93.8L86 117.25Z',
  'M129 56.25L157.7 79.6V258.6L129 235.2Z',
  'M172 112.6L200.7 136V227L172 203.6Z',
]

function Stops() {
  return <>{STOPS.map(([offset, color]) => <stop key={offset} offset={offset} stopColor={color} />)}</>
}

function Peak({ left, high, inline }: { left: string; high: string; inline?: boolean }) {
  return (
    <>
      <defs>
        <linearGradient id={left} x1="42" y1="254" x2="85" y2="201" gradientUnits="userSpaceOnUse"><Stops /></linearGradient>
        <linearGradient id={high} x1="85" y1="177" x2="135" y2="97" gradientUnits="userSpaceOnUse"><Stops /></linearGradient>
      </defs>
      <g transform={inline ? undefined : 'translate(49.65 52)'}>
        {BARS.map((d, i) => (
          <g key={d} className="brand-loader__bar" style={{ '--d': `${Math.abs(i - 2) * 120}ms` } as CSSProperties}>
            {i === 1 && <path fill={`url(#${left})`} fillRule="evenodd" d="M43 213V258.6L71.7 235.3V187Z" />}
            {i === 2 && <path fill={`url(#${high})`} fillRule="evenodd" d="M86 114V183.1L114.8 159.65V91Z" />}
            <path fill="currentColor" fillRule="evenodd" d={d} />
          </g>
        ))}
      </g>
    </>
  )
}

function Orbit() {
  return (
    <svg className="brand-loader__orbit" viewBox="0 0 300 320" fill="none" aria-hidden="true">
      <path className="brand-loader__ring" d="M52.4 257.6A138 138 0 1 1 247.6 257.6" stroke="currentColor" strokeWidth="5.4" strokeLinecap="round" />
      <circle cx="150" cy="160" r="128" stroke="currentColor" strokeWidth="1.4" strokeDasharray="1.5 6.5" opacity=".5" />
      <circle cx="150" cy="160" r="121" stroke="currentColor" strokeWidth="1.2" opacity=".28" />
      <ellipse cx="150" cy="160" rx="137" ry="52" stroke="currentColor" strokeWidth="1.3" opacity=".42" transform="rotate(-24 150 160)" />
      <ellipse cx="150" cy="160" rx="137" ry="46" stroke="currentColor" strokeWidth="1.1" opacity=".34" transform="rotate(38 150 160)" />
      <ellipse cx="150" cy="160" rx="56" ry="137" stroke="currentColor" strokeWidth="1.2" opacity=".36" transform="rotate(14 150 160)" />
      <circle cx="86" cy="232" r="4.4" fill="currentColor" opacity=".72" />
      <circle className="brand-loader__node" cx="226" cy="103" r="7.6" stroke="currentColor" strokeWidth="2" />
    </svg>
  )
}

export function BrandLoader({ variant = 'panel', label, className }: BrandLoaderProps) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const left = `bl-l-${uid}`
  const high = `bl-h-${uid}`
  const statusLabel = label ?? (variant === 'inline' ? '正在加载' : '正在加载 Attention')

  if (variant === 'inline') {
    return (
      <span className={cx('brand-loader brand-loader--inline', className)} data-brand-loader="inline"
        data-brand="01-Peak" role="status" aria-label={statusLabel}>
        <svg viewBox="0 0 201 259" fill="none" aria-hidden="true"><Peak left={left} high={high} inline /></svg>
      </span>
    )
  }

  return (
    <div className={cx('brand-loader', `brand-loader--${variant}`, className)} data-brand-loader={variant}
      data-brand="01-Peak" role="status" aria-live="polite" aria-label={statusLabel}>
      <div className="brand-loader__mark">
        <Orbit />
        <svg className="brand-loader__peak" viewBox="0 0 300 320" fill="none" aria-hidden="true"><Peak left={left} high={high} /></svg>
      </div>
      {variant === 'splash' && (
        <>
          <div className="brand-loader__word">attention</div>
          <div className="brand-loader__tag">attention is all we need</div>
        </>
      )}
      {label && <p className="brand-loader__label">{label}</p>}
    </div>
  )
}

export default BrandLoader
