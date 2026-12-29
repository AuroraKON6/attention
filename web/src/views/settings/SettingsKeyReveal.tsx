import {
  useCallback, useEffect, useRef, useState,
  type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent,
} from 'react'
import { Check, Copy, Eye, EyeOff, KeyRound, X } from 'lucide-react'

/** Hold-to-reveal secret field matching the shared KeyReveal look and IPC behaviour. */
export function SettingsKeyReveal({
  value, onReveal, maskedPreview, label, hideAfter = 5000, copyable = true,
}: {
  value?: string
  onReveal?: () => Promise<string>
  maskedPreview?: string
  label: string
  hideAfter?: number
  copyable?: boolean
}) {
  const duration = Math.max(800, Number.isFinite(hideAfter) ? hideAfter : 5000)
  const [plain, setPlain] = useState<string | null>(null)
  const [active, setActive] = useState(false)
  const [pending, setPending] = useState(false)
  const [holding, setHolding] = useState(false)
  const [failed, setFailed] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle')
  const [timerKey, setTimerKey] = useState(0)
  const genRef = useRef(0)
  const activeRef = useRef(false)
  const holdingRef = useRef(false)
  const hideTimerRef = useRef<number | undefined>(undefined)
  const copyTimerRef = useRef<number | undefined>(undefined)

  const hide = useCallback(() => {
    genRef.current += 1
    activeRef.current = false
    holdingRef.current = false
    if (hideTimerRef.current !== undefined) window.clearTimeout(hideTimerRef.current)
    hideTimerRef.current = undefined
    setPlain(null)
    setActive(false)
    setPending(false)
    setHolding(false)
    setFailed(false)
  }, [])

  const releaseHold = useCallback(() => {
    if (!holdingRef.current) return
    holdingRef.current = false
    hide()
  }, [hide])

  const beginReveal = (source: 'hold' | 'toggle') => {
    if (value === undefined && !onReveal) return
    const generation = ++genRef.current
    activeRef.current = true
    holdingRef.current = source === 'hold'
    setActive(true)
    setHolding(source === 'hold')
    setPending(false)
    setFailed(false)
    if (hideTimerRef.current !== undefined) window.clearTimeout(hideTimerRef.current)
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = undefined
      hide()
    }, duration)
    setTimerKey((key) => key + 1)
    if (value !== undefined) return
    setPending(true)
    void onReveal!().then((secret) => {
      if (generation !== genRef.current) return
      if (!secret) {
        hide()
        setFailed(true)
        return
      }
      setPending(false)
      setPlain(secret)
    }, () => {
      if (generation !== genRef.current) return
      hide()
      setFailed(true)
    })
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    if (holdingRef.current) return
    beginReveal('hold')
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ' && event.key !== 'Enter') return
    event.preventDefault()
    if (event.repeat || holdingRef.current) return
    beginReveal('hold')
  }
  const onKeyUp = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ' && event.key !== 'Enter') return
    event.preventDefault()
    releaseHold()
  }

  const copy = async () => {
    if (!copyable) return
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
    let secret: string | null = value !== undefined ? value : null
    if (secret === null && onReveal) {
      try { secret = await onReveal() } catch { secret = null }
    }
    let ok = false
    if (secret) {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(secret)
          ok = true
        }
      } catch { ok = false }
      if (!ok) {
        try {
          const area = document.createElement('textarea')
          area.value = secret
          area.setAttribute('readonly', '')
          area.style.position = 'fixed'
          area.style.top = '-1000px'
          area.style.opacity = '0'
          document.body.appendChild(area)
          area.select()
          ok = document.execCommand('copy')
          area.remove()
        } catch { ok = false }
      }
    }
    setCopyState(ok ? 'ok' : 'fail')
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = undefined
      setCopyState('idle')
    }, 1400)
  }

  useEffect(() => {
    const onBlur = () => { if (activeRef.current) hide() }
    const onVisibility = () => { if (document.hidden && activeRef.current) hide() }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !activeRef.current) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      hide()
    }
    const onUp = () => releaseHold()
    const onKeyUpWindow = (event: KeyboardEvent) => {
      if (event.key === ' ' || event.key === 'Enter') releaseHold()
    }
    window.addEventListener('blur', onBlur)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    window.addEventListener('keyup', onKeyUpWindow)
    window.addEventListener('keydown', onEscape, true)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      genRef.current += 1
      if (hideTimerRef.current !== undefined) window.clearTimeout(hideTimerRef.current)
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      window.removeEventListener('keyup', onKeyUpWindow)
      window.removeEventListener('keydown', onEscape, true)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [hide, releaseHold])

  const secretText = plain ?? (value !== undefined ? value : '')
  const showSecret = active && !pending && secretText.length > 0
  const masked = maskedPreview || '••••••••'
  const state = active ? (showSecret ? 'revealed' : 'revealing') : failed ? 'error' : 'hidden'
  const characters = Array.from(secretText)
  const hint = failed
    ? '读取失败，请重试'
    : state === 'revealing' ? '正在读取…' : active ? '松开隐藏' : '按住查看'

  return (
    <div
      className="key-reveal"
      data-key-reveal=""
      data-key-reveal-label={label}
      data-state={state}
      data-mode="hold"
      data-holding={holding ? '' : undefined}
      style={{ '--key-reveal-duration': `${duration}ms` } as CSSProperties}
    >
      {active && (
        <svg key={timerKey} className="key-reveal__timer" aria-hidden="true">
          <rect
            className="key-reveal__timer-rect"
            x="0.75" y="0.75" width="100%" height="100%" rx="12" ry="12"
            pathLength={100} strokeDasharray="100" strokeDashoffset="0"
          />
        </svg>
      )}
      <div className="key-reveal__head">
        <span className="key-reveal__label"><KeyRound size={13} strokeWidth={2} aria-hidden="true" />{label}</span>
        <span className="key-reveal__hint" data-hint={hint}>{hint}</span>
      </div>
      <div className="key-reveal__row">
        <button
          type="button"
          className="key-reveal__reveal"
          aria-label={`按住查看${label}`}
          aria-pressed={active}
          onPointerDown={onPointerDown}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onBlur={() => { if (activeRef.current) hide() }}
          onDragStart={(event) => event.preventDefault()}
          onContextMenu={(event) => event.preventDefault()}
        >
          {active ? <EyeOff size={15} strokeWidth={1.9} aria-hidden="true" /> : <Eye size={15} strokeWidth={1.9} aria-hidden="true" />}
          <span className="key-reveal__value">
            {showSecret ? (
              characters.map((character, index) => (
                <span key={`${timerKey}-${index}`} className="key-reveal__char" style={{ animationDelay: `${Math.min(index * 16, 300)}ms` }}>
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
            data-copy-state={copyState}
            aria-label={`复制${label}`}
            title="复制"
            onClick={() => void copy()}
          >
            {copyState === 'ok' ? <Check size={15} strokeWidth={2.2} aria-hidden="true" /> : copyState === 'fail' ? <X size={15} strokeWidth={2.2} aria-hidden="true" /> : <Copy size={15} strokeWidth={1.9} aria-hidden="true" />}
          </button>
        )}
      </div>
      {copyState !== 'idle' && (
        <span className={`key-reveal__toast is-${copyState}`} role="status" aria-live="polite" data-copy-state={copyState}>
          {copyState === 'ok' ? '已复制' : '复制失败'}
        </span>
      )}
    </div>
  )
}
