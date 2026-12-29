import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { Check, Copy, Eye, EyeOff, KeyRound, X } from 'lucide-react'
import '../styles/key-reveal.css'

export type KeyRevealMode = 'hold' | 'toggle'

export interface KeyRevealProps {
  /** Plaintext value shown only while the user is actively revealing or editing. */
  value?: string
  /** Fetches the saved secret on demand; the result is cleared as soon as reveal ends. */
  onReveal?: () => Promise<string>
  maskedPreview?: string
  label: string
  mode?: KeyRevealMode
  hideAfter?: number
  prefix?: number
  suffix?: number
  stagger?: number
  copyable?: boolean
  className?: string
}

export function maskSecret(secret: string, prefix = 3, suffix = 4): string {
  const chars = Array.from(secret ?? '')
  if (!chars.length) return ''
  if (chars.length <= 8) return '••••••••'
  const lead = Math.max(0, Math.min(prefix, chars.length - suffix - 1))
  const tail = Math.max(0, Math.min(suffix, chars.length - lead - 1))
  return chars.slice(0, lead).join('') + '••••••' + (tail ? chars.slice(-tail).join('') : '')
}

function copyViaTextarea(text: string): boolean {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.setAttribute('aria-hidden', 'true')
  area.style.position = 'fixed'
  area.style.top = '-1000px'
  area.style.opacity = '0'
  document.body.appendChild(area)
  try {
    area.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    area.value = ''
    area.remove()
  }
}

type CopyStatus = 'idle' | 'ok' | 'fail'

export function KeyReveal({
  value,
  onReveal,
  maskedPreview,
  label,
  mode = 'hold',
  hideAfter = 5000,
  prefix = 3,
  suffix = 4,
  stagger = 16,
  copyable = true,
  className = '',
}: KeyRevealProps) {
  const duration = Math.max(800, Number.isFinite(hideAfter) ? hideAfter : 5000)
  const [secret, setSecret] = useState<string | null>(null)
  const [active, setActive] = useState(false)
  const [loading, setLoading] = useState(false)
  const [holding, setHolding] = useState(false)
  const [failed, setFailed] = useState(false)
  const [copyStatus, setCopyStatus] = useState<CopyStatus>('idle')
  const [cycle, setCycle] = useState(0)

  const generation = useRef(0)
  const activeRef = useRef(false)
  const holdingRef = useRef(false)
  const aliveRef = useRef(true)
  const hideTimer = useRef<number | undefined>(undefined)
  const copyTimer = useRef<number | undefined>(undefined)

  const hide = useCallback(() => {
    generation.current += 1
    activeRef.current = false
    holdingRef.current = false
    if (hideTimer.current !== undefined) {
      window.clearTimeout(hideTimer.current)
      hideTimer.current = undefined
    }
    setSecret(null)
    setActive(false)
    setLoading(false)
    setHolding(false)
    setFailed(false)
  }, [])

  const dropHold = useCallback(() => {
    if (!holdingRef.current) return
    holdingRef.current = false
    hide()
  }, [hide])

  const fetchSecret = async (): Promise<string | null> => {
    if (value !== undefined) return value
    if (!onReveal) return null
    try {
      const fetched = await onReveal()
      return typeof fetched === 'string' && fetched.length > 0 ? fetched : null
    } catch {
      return null
    }
  }

  const start = (source: 'hold' | 'toggle') => {
    if (value === undefined && !onReveal) return
    const token = ++generation.current
    activeRef.current = true
    holdingRef.current = source === 'hold'
    setActive(true)
    setHolding(source === 'hold')
    setLoading(false)
    setFailed(false)
    if (hideTimer.current !== undefined) window.clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = undefined
      hide()
    }, duration)
    setCycle((count) => count + 1)
    if (value !== undefined) return
    setLoading(true)
    void fetchSecret().then((result) => {
      if (token !== generation.current || !aliveRef.current) return
      if (!result) {
        hide()
        setFailed(true)
        return
      }
      setLoading(false)
      setSecret(result)
    })
  }

  const toggle = () => {
    if (mode !== 'toggle') return
    if (activeRef.current) hide()
    else start('toggle')
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (mode !== 'hold' || event.button !== 0) return
    event.preventDefault()
    if (holdingRef.current) return
    start('hold')
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (mode !== 'hold' || (event.key !== ' ' && event.key !== 'Enter')) return
    event.preventDefault()
    if (event.repeat || holdingRef.current) return
    start('hold')
  }

  const onKeyUp = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (mode !== 'hold' || (event.key !== ' ' && event.key !== 'Enter')) return
    event.preventDefault()
    dropHold()
  }

  const copy = async () => {
    if (!copyable) return
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    const plain = await fetchSecret()
    if (!aliveRef.current) return
    let copied = false
    if (plain) {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(plain)
          copied = true
        }
      } catch {
        copied = false
      }
      if (!copied) copied = copyViaTextarea(plain)
    }
    if (!aliveRef.current) return
    setCopyStatus(copied ? 'ok' : 'fail')
    copyTimer.current = window.setTimeout(() => {
      copyTimer.current = undefined
      if (aliveRef.current) setCopyStatus('idle')
    }, 1400)
  }

  useEffect(() => {
    aliveRef.current = true
    const onWindowBlur = () => { if (activeRef.current) hide() }
    const onVisibility = () => { if (document.hidden && activeRef.current) hide() }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !activeRef.current) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      hide()
    }
    const releasePointer = () => dropHold()
    const releaseKey = (event: KeyboardEvent) => {
      if (event.key === ' ' || event.key === 'Enter') dropHold()
    }
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener('pointerup', releasePointer)
    window.addEventListener('pointercancel', releasePointer)
    window.addEventListener('keyup', releaseKey)
    window.addEventListener('keydown', onEscape, true)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      aliveRef.current = false
      generation.current += 1
      if (hideTimer.current !== undefined) window.clearTimeout(hideTimer.current)
      if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener('pointerup', releasePointer)
      window.removeEventListener('pointercancel', releasePointer)
      window.removeEventListener('keyup', releaseKey)
      window.removeEventListener('keydown', onEscape, true)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [hide, dropHold])

  const plaintext = secret ?? (value !== undefined ? value : '')
  const visible = active && !loading && plaintext.length > 0
  const masked = maskedPreview || maskSecret(value ?? '', prefix, suffix) || '••••••••'
  const state = active ? (visible ? 'revealed' : 'revealing') : failed ? 'error' : 'hidden'
  const characters = Array.from(plaintext)
  const hint = failed
    ? '读取失败，请重试'
    : state === 'revealing'
      ? '正在读取…'
      : active
        ? mode === 'hold' ? '松开隐藏' : '到时自动隐藏'
        : mode === 'hold' ? '按住查看' : '点击查看'

  return (
    <div
      className={`key-reveal ${className}`.trim()}
      data-key-reveal=""
      data-key-reveal-label={label}
      data-state={state}
      data-mode={mode}
      data-holding={holding ? '' : undefined}
      style={{ '--key-reveal-duration': `${duration}ms` } as CSSProperties}
    >
      {active && (
        <svg key={cycle} className="key-reveal__timer" aria-hidden="true"
          style={{ '--key-reveal-duration': `${duration}ms` } as CSSProperties}>
          <rect
            className="key-reveal__timer-rect"
            x="0.75" y="0.75" width="100%" height="100%" rx="12" ry="12"
            pathLength={100} strokeDasharray="100" strokeDashoffset="0"
          />
        </svg>
      )}
      <div className="key-reveal__head">
        <span className="key-reveal__label">
          <KeyRound size={13} strokeWidth={2} aria-hidden="true" />
          {label}
        </span>
        <span className="key-reveal__hint" data-hint={hint}>{hint}</span>
      </div>
      <div className="key-reveal__row">
        <button
          type="button"
          className="key-reveal__reveal"
          aria-label={mode === 'hold' ? `按住查看${label}` : `${active ? '隐藏' : '显示'}${label}`}
          aria-pressed={active}
          onPointerDown={onPointerDown}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onClick={toggle}
          onBlur={() => { if (activeRef.current) hide() }}
          onDragStart={(event) => event.preventDefault()}
          onContextMenu={(event) => event.preventDefault()}
        >
          {active
            ? <EyeOff size={15} strokeWidth={1.9} aria-hidden="true" />
            : <Eye size={15} strokeWidth={1.9} aria-hidden="true" />}
          <span className="key-reveal__value">
            {visible ? (
              characters.map((character, index) => (
                <span
                  key={`${cycle}-${index}`}
                  className="key-reveal__char"
                  style={{ animationDelay: `${Math.min(index * stagger, 300)}ms` }}
                >
                  {character === ' ' ? ' ' : character}
                </span>
              ))
            ) : (
              <span className="key-reveal__masked">{masked}</span>
            )}
          </span>
        </button>
        {copyable && (
          <button
            type="button"
            className="key-reveal__copy"
            data-copy-state={copyStatus}
            aria-label={`复制${label}`}
            title="复制"
            onClick={() => void copy()}
          >
            {copyStatus === 'ok'
              ? <Check size={15} strokeWidth={2.2} aria-hidden="true" />
              : copyStatus === 'fail'
                ? <X size={15} strokeWidth={2.2} aria-hidden="true" />
                : <Copy size={15} strokeWidth={1.9} aria-hidden="true" />}
          </button>
        )}
      </div>
      {copyStatus !== 'idle' && (
        <span
          className={`key-reveal__toast is-${copyStatus}`}
          role="status"
          aria-live="polite"
          data-copy-state={copyStatus}
        >
          {copyStatus === 'ok' ? '已复制' : '复制失败'}
        </span>
      )}
    </div>
  )
}

export default KeyReveal
