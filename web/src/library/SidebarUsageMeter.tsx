import { useCallback, useEffect, useRef, useState } from 'react'
import { Crown, HardDrive, RefreshCw, Sparkles, Wifi, WifiOff } from 'lucide-react'
import { createTransport } from '../api/http'
import { navigate } from '../lib/hooks'
import { cx } from '../lib/format'
import { openMembershipModal } from '../lib/paywall'
import { useApp } from '../state/app'
import { effectiveAiUnlimited } from '../state/authUser'

const base = import.meta.env.VITE_LUMINA_API_BASE ?? (import.meta.env.PROD ? '' : '/api')
const user = new URLSearchParams(location.search).get('user') ?? import.meta.env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)

interface Benefits {
  plan: string
  storage_bytes: number
  storage_limit_bytes: number
  ai_used: number
  ai_limit: number
  ai_unlimited?: boolean
}

interface Capabilities {
  configured: boolean
  chat_model: string | null
  chat_models?: { id: string; tag?: string }[]
}

function bytes(value = 0) {
  if (value >= 1024 ** 3) return (value / 1024 ** 3).toFixed(1) + ' GiB'
  if (value >= 1024 ** 2) return (value / 1024 ** 2).toFixed(value >= 10 * 1024 ** 2 ? 0 : 1) + ' MiB'
  if (value >= 1024) return Math.round(value / 1024) + ' KiB'
  return Math.max(0, Math.round(value)) + ' B'
}

function percent(used: number, limit: number) {
  if (!limit || limit <= 0) return 0
  return Math.min(100, Math.max(0, (used / limit) * 100))
}

function hasDesktop() {
  return typeof window !== 'undefined' && Boolean((window as Window & { attentionDesktop?: unknown }).attentionDesktop)
}

export function SidebarUsageMeter() {
  const { authUser } = useApp()
  const [benefits, setBenefits] = useState<Benefits>()
  const [caps, setCaps] = useState<Capabilities>()
  const [failed, setFailed] = useState(false)
  const [capsFailed, setCapsFailed] = useState(false)
  const current = useRef<AbortController | null>(null)

  const load = useCallback(() => {
    const next = new AbortController()
    current.current?.abort()
    current.current = next
    setFailed(false)
    setCapsFailed(false)
    transport.call<Benefits>('GET', '/v3/entitlements', undefined, undefined, next.signal).then(
      (data) => {
        if (!next.signal.aborted) setBenefits(data)
      },
      () => {
        if (!next.signal.aborted) setFailed(true)
      },
    )
    transport.call<Capabilities>('GET', '/v3/ai/capabilities', undefined, undefined, next.signal).then(
      (data) => {
        if (!next.signal.aborted) setCaps(data)
      },
      () => {
        if (!next.signal.aborted) setCapsFailed(true)
      },
    )
  }, [])

  useEffect(() => {
    load()
    const refresh = () => load()
    window.addEventListener('attention:desktop-restarted', refresh)
    return () => {
      window.removeEventListener('attention:desktop-restarted', refresh)
      current.current?.abort()
    }
  }, [load])

  const desktop = hasDesktop()
  const aiUnlimited = effectiveAiUnlimited(authUser, benefits)
  const aiUsed = benefits?.ai_used ?? 0
  const aiLimit = benefits?.ai_limit ?? 0
  const aiRatio = percent(aiUsed, aiLimit)
  const storageUsed = benefits?.storage_bytes ?? 0
  const storageLimit = benefits?.storage_limit_bytes ?? 0
  const storageRatio = percent(storageUsed, storageLimit)
  const aiTone = aiLimit > 0 && aiUsed >= aiLimit ? 'is-full' : aiRatio > 80 ? 'is-warn' : ''
  const models = caps?.chat_models?.filter((item) => item.id) ?? []
  const modelCount = models.length || (caps?.chat_model ? 1 : 0)
  const connected = Boolean(caps?.configured && modelCount > 0)
  const relayTone = caps ? (connected ? 'is-on' : 'is-off') : 'is-loading'
  const relayLabel = caps
    ? desktop
      ? connected ? `百炼中转已连 · ${modelCount} 模型` : '未配置 AI 中转 · 点击连接'
      : connected ? `云端 AI 已连接 · ${modelCount} 模型` : '未配置云端 AI · 去全库 AI'
    : capsFailed ? (desktop ? '未配置 AI 中转 · 点击连接' : '未配置云端 AI · 去全库 AI')
      : '正在检查 AI 中转…'

  function openRelay() {
    if (desktop) window.dispatchEvent(new CustomEvent('attention:open-desktop-settings'))
    else navigate('index')
  }

  return (
    <section className="sidebar-usage" aria-label="用量与 AI 状态">
      <div className="sidebar-usage__head">
        <span className="sidebar-usage__title"><Sparkles size={13} strokeWidth={1.8} aria-hidden />用量概览</span>
        <button type="button" className="sidebar-usage__refresh" aria-label="刷新用量" title="刷新用量" onClick={load}>
          <RefreshCw size={12} strokeWidth={1.8} />
        </button>
      </div>
      {failed && !benefits ? (
        <p className="sidebar-usage__muted">用量暂时读不到，稍后再试。</p>
      ) : (
        <>
          <div className={cx('sidebar-usage__metric', aiUnlimited ? '' : aiTone)} data-ai-unlimited={aiUnlimited || undefined}>
            <div className="sidebar-usage__row">
              <span>云端 AI</span>
              <strong>{aiUnlimited ? '无限制' : benefits ? `${aiUsed} / ${aiLimit} 次` : '正在读取…'}</strong>
            </div>
            {aiUnlimited ? (
              <span className="sidebar-usage__muted">内测特权 · AI 无限额度</span>
            ) : (
              <div className="sidebar-usage__track" role="progressbar" aria-label="云端 AI 用量"
                aria-valuemin={0} aria-valuemax={benefits ? aiLimit : undefined}
                aria-valuenow={benefits ? aiUsed : undefined}>
                <span className="sidebar-usage__fill" style={{ width: `${benefits ? aiRatio : 0}%` }} />
              </div>
            )}
          </div>
          <div className={cx('sidebar-usage__metric', storageRatio >= 100 && 'is-full', storageRatio > 80 && storageRatio < 100 && 'is-warn')}>
            <div className="sidebar-usage__row">
              <span><HardDrive size={12} strokeWidth={1.8} aria-hidden />存储</span>
              <strong>{benefits ? `${bytes(storageUsed)} / ${bytes(storageLimit)}` : '正在读取…'}</strong>
            </div>
            <div className="sidebar-usage__track is-slim" role="progressbar" aria-label="存储占用"
              aria-valuemin={0} aria-valuemax={benefits ? storageLimit : undefined}
              aria-valuenow={benefits ? storageUsed : undefined}>
              <span className="sidebar-usage__fill" style={{ width: `${benefits ? storageRatio : 0}%` }} />
            </div>
          </div>
        </>
      )}
      <button type="button" className={cx('sidebar-usage__relay', relayTone)} onClick={openRelay}
        title={relayLabel} aria-label={`AI 中转状态：${relayLabel}`}>
        <span className="sidebar-usage__dot" aria-hidden />
        {relayTone === 'is-on' ? <Wifi size={13} strokeWidth={1.9} aria-hidden /> : <WifiOff size={13} strokeWidth={1.9} aria-hidden />}
        <span className="sidebar-usage__relay-label">{relayLabel}</span>
      </button>
      {authUser && authUser.plan !== 'pro' && !aiUnlimited && (
        <button type="button" className="sidebar-usage__upgrade" aria-label="升级会员"
          onClick={() => openMembershipModal({ feature: 'AI 会员' })}>
          <Crown size={13} strokeWidth={1.8} aria-hidden />
          <span>升级会员 · 解锁全部 AI</span>
        </button>
      )}
    </section>
  )
}
