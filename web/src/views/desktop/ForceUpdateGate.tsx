import { useEffect, useState } from 'react'
import '../../styles/force-update.css'

export interface ForceUpdateState {
  phase: 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error'
  currentVersion: string
  latestVersion?: string
  notes?: string
  pubDate?: string
  percent?: number
  transferred?: number
  total?: number
  error?: string
  mandatory?: boolean
  minVersion?: string
  mandatoryReason?: string
  downloadUrl?: string
}

interface ForceUpdateBridge {
  downloadUpdate?: () => Promise<ForceUpdateState>
  installAndRestart?: () => Promise<{ ok: boolean; error?: string }>
}

const FALLBACK_URL = 'https://github.com/AuroraKON6/attention-releases/releases/latest'

function formatBytes(bytes = 0) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function bridge(): ForceUpdateBridge | undefined {
  return (window as unknown as { attentionDesktop?: ForceUpdateBridge }).attentionDesktop
}

function PeakMark() {
  return (
    <svg className="force-update-mark" viewBox="0 0 201 259" width="54" height="70" fill="none"
      role="img" aria-label="01-Peak">
      <defs>
        <linearGradient id="fu-prism-left" x1="42" y1="254" x2="85" y2="201" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F8BCB8" /><stop offset="50%" stopColor="#B8EAF7" />
          <stop offset="100%" stopColor="#F9CBC7" />
        </linearGradient>
        <linearGradient id="fu-prism-high" x1="85" y1="177" x2="135" y2="97" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F8BCB8" /><stop offset="50%" stopColor="#B8EAF7" />
          <stop offset="100%" stopColor="#F9CBC7" />
        </linearGradient>
      </defs>
      <path fill="url(#fu-prism-left)" fillRule="evenodd" d="M43 213V258.6L71.7 235.3V187Z" />
      <path fill="url(#fu-prism-high)" fillRule="evenodd" d="M86 114V183.1L114.8 159.65V91Z" />
      <path fill="currentColor" fillRule="evenodd"
        d="M0 136L28.7 112.6V203.6L0 227ZM43 79.65L71.7 56.2V191.5L43 215.2ZM86 23.6L114.8 0V93.8L86 117.25ZM129 56.25L157.7 79.6V258.6L129 235.2ZM172 112.6L200.7 136V227L172 203.6Z" />
    </svg>
  )
}

export default function ForceUpdateGate({ state }: { state: ForceUpdateState }) {
  const [current, setCurrent] = useState(state)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState('')

  useEffect(() => { setCurrent(state) }, [state])

  // Mandatory gate is non-dismissable: swallow Escape before any dialog/shortcut handler can react.
  useEffect(() => {
    const block = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    window.addEventListener('keydown', block, true)
    return () => window.removeEventListener('keydown', block, true)
  }, [])

  async function download() {
    const api = bridge()
    if (!api?.downloadUpdate) {
      setActionError('当前环境不支持自动更新，请使用备用官方下载链接。')
      return
    }
    setActionError('')
    setBusy(true)
    try {
      const next = await api.downloadUpdate()
      if (next?.phase) setCurrent(next)
      if (next?.phase === 'error') setActionError(next.error || '下载失败，请重试')
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : '下载失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  async function install() {
    const api = bridge()
    if (!api?.installAndRestart) {
      setActionError('当前环境不支持自动安装，请使用备用官方下载链接。')
      return
    }
    setActionError('')
    setBusy(true)
    try {
      const result = await api.installAndRestart()
      if (!result?.ok) throw Error(result?.error || '安装失败，请重试')
      setCurrent((value) => ({ ...value, phase: 'installing' }))
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : '安装失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  async function copyLink() {
    const url = current.downloadUrl || FALLBACK_URL
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setCopyError('')
      window.setTimeout(() => setCopied(false), 2200)
    } catch {
      setCopied(false)
      setCopyError('复制失败，请手动复制下方链接')
    }
  }

  const phase = current.phase
  const targetVersion = current.latestVersion || current.minVersion || ''
  const percent = phase === 'ready' || phase === 'installing'
    ? 100
    : Math.max(0, Math.min(100, Math.floor(current.percent ?? 0)))
  const showProgress = ['downloading', 'verifying', 'ready', 'installing'].includes(phase)
  const errorText = actionError || current.error || ''
  const fallbackUrl = current.downloadUrl || FALLBACK_URL

  return (
    <div className="force-update-gate" role="dialog" aria-modal="true" aria-label="强制更新" data-force-update-gate>
      <div className="force-update-card">
        <div className="force-update-brand">
          <PeakMark />
          <div className="force-update-brand-text">
            <span className="force-update-peak">01-Peak</span>
            <span className="force-update-tagline">attention is all we need</span>
          </div>
        </div>

        <div className="force-update-heading">
          <span className="force-update-kicker">必须更新后才能继续使用</span>
          <h1>发现重要新版本</h1>
          <p className="force-update-versions">
            <span>当前 v{current.currentVersion}</span>
            <span aria-hidden="true">→</span>
            <strong>{targetVersion ? `必须升级至 v${targetVersion}` : '需要升级到最新版本'}</strong>
          </p>
        </div>

        {current.mandatoryReason && (
          <p className="force-update-reason" role="note">{current.mandatoryReason}</p>
        )}

        {current.notes && (
          <div className="force-update-notes">
            <strong>更新说明</strong>
            <p>{current.notes}</p>
          </div>
        )}

        {showProgress && (
          <div className="force-update-progress">
            <div className="force-update-progress-head">
              <span>{phase === 'verifying' ? '正在校验 SHA-256…' : phase === 'ready' ? '校验通过，准备安装' : phase === 'installing' ? '正在安装并重启…' : '正在下载更新包'}</span>
              <b>{percent}%</b>
            </div>
            <div className="force-update-bar" role="progressbar" aria-label="强制更新下载进度"
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
              <div style={{ width: `${percent}%` }} />
            </div>
            <p className="force-update-bytes">
              已下载 {formatBytes(current.transferred ?? 0)}
              {current.total ? ` / ${formatBytes(current.total)}` : ''} · {percent}%
            </p>
          </div>
        )}

        {errorText && (
          <div className="force-update-error" role="alert">
            <strong>更新未完成</strong>
            <p>{errorText}</p>
            <p className="force-update-fallback">
              可点击下方按钮重试，或复制备用官方下载链接：
              <code>{fallbackUrl}</code>
            </p>
            <div className="force-update-copy-row">
              <button type="button" className="force-update-btn force-update-btn--ghost" onClick={copyLink}
                data-copy-state={copied ? 'ok' : copyError ? 'fail' : 'idle'}>
                {copied ? '已复制备用链接' : '复制备用下载链接'}
              </button>
              {copied && <span className="force-update-copied" role="status">已复制到剪贴板</span>}
              {copyError && <span className="force-update-copied is-error" role="status">{copyError}</span>}
            </div>
          </div>
        )}

        <div className="force-update-actions">
          {phase === 'ready' ? (
            <button type="button" className="force-update-btn force-update-btn--primary" disabled={busy} onClick={install}>
              立即安装并重启
            </button>
          ) : phase === 'downloading' ? (
            <button type="button" className="force-update-btn force-update-btn--primary" disabled>
              正在下载 {percent}%
            </button>
          ) : phase === 'verifying' ? (
            <button type="button" className="force-update-btn force-update-btn--primary" disabled>
              正在校验 SHA-256…
            </button>
          ) : phase === 'installing' ? (
            <button type="button" className="force-update-btn force-update-btn--primary" disabled>
              正在安装并重启…
            </button>
          ) : phase === 'error' ? (
            <button type="button" className="force-update-btn force-update-btn--primary" disabled={busy} onClick={download}>
              {busy ? '正在重新检查…' : '重试下载'}
            </button>
          ) : (
            <button type="button" className="force-update-btn force-update-btn--primary" disabled={busy} onClick={download}>
              {busy ? '正在准备下载…' : '立即下载并更新'}
            </button>
          )}
          <p className="force-update-hint">此版本包含必须安装的兼容性与安全修复，完成更新前暂时无法使用工作台。</p>
        </div>
      </div>
    </div>
  )
}
