import { useEffect, useMemo, useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { studio, type StudioCapabilities, type StudioKind, type StudioAccount } from '../../../api/v3_studio'
import { Button } from '../../../components/ui'
import { estimateCalls, type StudioOptions } from './options'

type AccountState = {
  account: StudioAccount | null
  imageEnabled: boolean
  textEnabled: boolean
  ttsEnabled: boolean
  failed: boolean
  loading: boolean
}

function meterWidths(used: number, est: number, limit: number) {
  if (limit <= 0) return { used: 0, est: 0 }
  const total = Math.max(limit, used + est)
  const u = Math.min(100, (used / total) * 100)
  const e = Math.min(100 - u, (est / total) * 100)
  return { used: u, est: Math.max(0, e) }
}

export function UsageFooter({
  kind, options, refreshKey, busy, canGenerate, sourceError, instruction, entitlementUnavailable = false,
  onAccountLoaded, onDraft, onGenerate,
}: {
  kind: StudioKind
  options: StudioOptions
  refreshKey: number
  busy: boolean
  canGenerate: boolean
  sourceError: string | null
  instruction?: string | null
  entitlementUnavailable?: boolean
  onAccountLoaded?: (healthy: boolean, refresh: number) => void
  onDraft: () => void
  onGenerate: () => void
}) {
  const [state, setState] = useState<AccountState>({
    account: null, imageEnabled: true, textEnabled: true, ttsEnabled: true, failed: false, loading: true,
  })
  const [tick, setTick] = useState(0)
  const loadedRef = useRef(onAccountLoaded)
  const optionsRef = useRef(options)
  useEffect(() => { loadedRef.current = onAccountLoaded; optionsRef.current = options }, [onAccountLoaded, options])

  useEffect(() => {
    const ac = new AbortController()
    setState((prev) => ({ ...prev, loading: true, failed: false }))
    Promise.all([
      studio.account(ac.signal).catch(() => null),
      studio.capabilities().then((caps: StudioCapabilities) => caps).catch(() => null),
    ]).then(([account, caps]) => {
      if (ac.signal.aborted) return
      const imageEnabled = caps ? (caps.image_configured ?? caps.image_enabled ?? true) === true : true
      const textEnabled = caps ? (caps.text_configured ?? caps.configured) === true : true
      const ttsEnabled = caps ? (caps.tts_configured ?? caps.tts_enabled) === true : true
      const nextEstimate = estimateCalls(kind, optionsRef.current, { imageEnabled, textEnabled, ttsEnabled })
      const limit = account?.ai_limit ?? 0
      const used = account?.ai_used ?? 0
      const nextOver = nextEstimate > 0 && Boolean(account) && account?.ai_unavailable !== true &&
        account?.ai_unlimited !== true && (limit <= 0 || used + nextEstimate > limit)
      loadedRef.current?.(Boolean(account) && account?.ai_unavailable !== true && !nextOver, refreshKey)
      setState({
        account, failed: !account, imageEnabled, textEnabled, ttsEnabled, loading: false,
      })
    })
    return () => ac.abort()
  }, [refreshKey, tick, kind])

  const estimate = useMemo(
    () => estimateCalls(kind, options, {
      imageEnabled: state.imageEnabled, textEnabled: state.textEnabled, ttsEnabled: state.ttsEnabled,
    }),
    [kind, options, state.imageEnabled, state.textEnabled, state.ttsEnabled],
  )
  const account = state.account
  const loading = state.loading
  const unavailable = loading || entitlementUnavailable || state.failed || !account || account.ai_unavailable === true
  const unlimited = !unavailable && account?.ai_unlimited === true
  const limit = unavailable ? 0 : (account?.ai_limit ?? 0)
  const used = unavailable ? 0 : (account?.ai_used ?? 0)
  const remaining = Math.max(0, limit - used - estimate)
  const overQuota = !unavailable && estimate > 0 && Boolean(account) && !unlimited && (limit <= 0 || used + estimate > limit)
  useEffect(() => {
    loadedRef.current?.(!unavailable && !overQuota, refreshKey)
  }, [unavailable, overQuota, refreshKey])
  const needsImage = kind === 'slides' && (options as { visual_mode?: string }).visual_mode === 'illustrated' && !state.imageEnabled
  const widths = unavailable ? { used: 0, est: 0 } : meterWidths(used, estimate, Math.max(limit, 1))
  const blocked = unavailable || overQuota || needsImage || !canGenerate || busy || Boolean(sourceError)
  const progressMax = unavailable ? 1 : Math.max(limit, used + estimate, 1)

  return (
    <>
      {sourceError && <p className="sc-error sc-footer-error" role="alert">{sourceError}</p>}
      <footer className="sc-foot">
        <div className="sc-usage" role="group" aria-label="AI 用量" data-unlimited={unlimited ? 'true' : 'false'}>
          <div className="sc-usage-head">
            <strong>AI 用量</strong>
            {unavailable ? (
              <span className="sc-usage-nums">{loading && !entitlementUnavailable && !state.failed ? '读取中…' : '用量暂不可用'}</span>
            ) : unlimited ? (
              <span className="sc-unlimited"><ShieldCheck size={13} aria-hidden /> 特权账号 · 本次仍需实时服务端鉴权</span>
            ) : (
              <span className="sc-usage-nums">
                {`已用 ${used} · 估算 ${estimate} · 剩余 ${remaining}`}
              </span>
            )}
          </div>
          <div
            className={`sc-meter${overQuota ? ' is-over' : ''}`}
            role="progressbar"
            aria-label="AI 额度使用进度"
            aria-valuemin={0}
            aria-valuemax={progressMax}
            aria-valuenow={Math.min(progressMax, used + estimate)}
            aria-valuetext={`已用 ${used}，本次估算 ${estimate}，上限 ${limit}`}
          >
            <span className="sc-meter-used" style={{ width: `${widths.used}%` }} />
            <span className="sc-meter-est" style={{ width: `${widths.est}%` }} />
          </div>
          <div className="sc-usage-legend">
            <span><i className="is-used" aria-hidden />已使用</span>
            <span><i className="is-est" aria-hidden />估算用量</span>
            {!unavailable && !unlimited && account && <span className="sc-usage-limit">今日上限 {limit} 次</span>}
          </div>
          {unavailable && (entitlementUnavailable || !loading) && (
            <p className="sc-quota-warn" role="alert">AI 权益校验暂不可用，已暂停生成；请重新登录或稍后再试。</p>
          )}
          {needsImage && <p className="sc-quota-warn" role="alert">整页 AI 视觉绘本需要图像模型；请配置图像能力，或改用商业可编辑图文。</p>}
          {overQuota && !unavailable && (
            <p className="sc-quota-warn" role="status">今日 AI 额度不足：可以先「稍后生成」保存草稿，或等额度重置后再立即生成。</p>
          )}
          {state.failed && !account && (
            <p className="sc-quota-warn" role="status">未能读取 AI 用量，<button type="button" className="sc-link" onClick={() => setTick((n) => n + 1)}>重试</button></p>
          )}
        </div>
        <div className="sc-foot-actions">
          <Button type="button" variant="ghost" disabled={busy || Boolean(sourceError)} onClick={onDraft}>
            {busy ? '处理中…' : '稍后生成'}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={blocked}
            title={unavailable ? 'AI 权益暂不可用' : needsImage ? '整页 AI 视觉绘本需要图像模型' : overQuota ? '今日 AI 额度不足，可先存草稿' : !canGenerate ? '请检查配置与来源' : instruction?.trim() ? '按当前配置立即生成' : '立即生成'}
            onClick={onGenerate}
          >
            {busy ? '提交中…' : '立即生成'}
          </Button>
        </div>
      </footer>
    </>
  )
}
