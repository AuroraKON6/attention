import { useEffect, useState } from 'react'
import { CloudOff, RefreshCw } from 'lucide-react'
import {
  enterOffline, offlineEntryAllowed, type DesktopAuthStateLike,
} from '../../state/desktopAuth'
import { useApp } from '../../state/app'
import '../../styles/offline-v130.css'

export function OfflineEntry({ state, onEntered }: {
  state: DesktopAuthStateLike | null | undefined
  onEntered?: () => Promise<void> | void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!offlineEntryAllowed(state)) return null
  const reason = state?.offlineReason === 'timeout' ? '连接超时' : state?.offlineReason === 'server_5xx' ? '服务暂时不可用' : '网络不可用'
  const enter = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await enterOffline()
      if (result?.loggedIn && result.mode === 'offline') {
        await onEntered?.()
      } else {
        setError('无法进入离线模式，请联网后重试。')
      }
    } catch {
      setError('无法进入离线模式，请联网后重试。')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="offline-entry" data-offline-entry>
      <div className="offline-entry-copy">
        <strong><CloudOff size={15} />{reason}</strong>
        <span>本机已有有效登录快照，可显式进入离线模式阅读与学习本机数据。</span>
      </div>
      <button type="button" className="offline-entry-btn" data-offline-enter disabled={busy} aria-busy={busy} onClick={() => void enter()}>
        <CloudOff size={14} />{busy ? '正在进入…' : '离线进入本机数据'}
      </button>
      {error && <p className="offline-entry-error" role="alert">{error}</p>}
    </div>
  )
}

/** Keeps a visible offline status strip and blocks AI entry points without fake success. */
export function OfflineBanner() {
  const { offline, offlineReason, offlineSince, retryOnline } = useApp()
  const [retrying, setRetrying] = useState(false)
  const [note, setNote] = useState('')


  useEffect(() => { if (!offline) setNote('') }, [offline])
  if (!offline) return null

  const retry = async () => {
    if (retrying) return
    setRetrying(true)
    setNote('')
    try {
      const result = await retryOnline()
      if (result === 'offline') setNote('仍无法连接，继续使用本机数据。')
      else if (result === 'error') setNote('重试失败，继续使用本机数据。')
    } finally {
      setRetrying(false)
    }
  }
  const since = offlineSince && !Number.isNaN(Date.parse(offlineSince)) ? new Date(offlineSince).toLocaleString('zh-CN') : ''
  return (
    <div className="offline-banner" role="status" aria-live="polite" data-offline-banner data-offline-reason={offlineReason ?? ''}>
      <span className="offline-banner-text"><CloudOff size={15} />离线模式：正在使用本机数据{since ? ` · 自 ${since}` : ''}</span>
      {note && <span className="offline-banner-note" data-offline-note>{note}</span>}
      <button type="button" className="offline-banner-retry" data-offline-retry disabled={retrying} aria-busy={retrying} onClick={() => void retry()}>
        <RefreshCw size={14} className={retrying ? 'is-spinning' : undefined} />重试联网
      </button>
    </div>
  )
}

export default OfflineEntry
