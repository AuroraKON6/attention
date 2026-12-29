import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Check, Crown, KeyRound, Lock, Sparkles, X } from 'lucide-react'
import { studio } from '../../api/v3_studio'
import { BrandLoader } from '../../components/BrandLoader'
import { PixelCard } from '../../components/PixelCard'
import { emitPlanChanged, subscribeMembershipModal, type PaywallRequest } from '../../lib/paywall'
import { useEscape } from '../../lib/shortcuts'
import { FREE_FEATURE_LINES, membershipFeatureLines } from '../studio/tools'
import '../../styles/membership-modal.css'
import '../../styles/settings-membership.css'

export interface RedeemResult {
  ok: boolean
  error?: string
  plan?: string
  plan_until?: string | null
  first_paid_at?: string | null
  byok_unlocked_at?: string | null
}

export interface MembershipModalProps {
  /** Controlled visibility. Leave undefined to auto-open from the paywall event bus. */
  open?: boolean
  /** Paywall context (feature/detail) for controlled usage; falls back to the bus payload. */
  request?: PaywallRequest | null
  /** `free` or a `pro*` plan id; used for the current-plan badges. */
  currentPlan?: string
  onClose?: () => void
  onRedeem: (code: string) => Promise<RedeemResult>
  /** V14-27: 90-day absolute season redemption and one-time BYOK unlock. */
  onSeasonRedeem?: (code: string, seasonId: string) => Promise<RedeemResult>
  onByokRedeem?: (code: string) => Promise<RedeemResult>
  /** Shows a subtle hint with a test code that can activate in one click. */
  devMode?: boolean
  devCode?: string
  theme?: 'light' | 'dark'
}

export const DEFAULT_DEV_REDEEM_CODE = 'ATTENTION-PRO-2026'

const BILLING = {
  monthly: { price: 19, unit: '月', tag: '内测尝鲜价' },
  yearly: { price: 168, unit: '年', tag: '约 ¥14 / 月' },
} as const

type RedeemMode = 'legacy' | 'season' | 'byok'

export function MembershipModal({
  open,
  request,
  currentPlan = 'free',
  onClose,
  onRedeem,
  onSeasonRedeem,
  onByokRedeem,
  devMode = false,
  devCode = DEFAULT_DEV_REDEEM_CODE,
  theme,
}: MembershipModalProps) {
  const controlled = open !== undefined
  const [busOpen, setBusOpen] = useState(false)
  const [busRequest, setBusRequest] = useState<PaywallRequest | null>(null)
  const visible = controlled ? open : busOpen
  const activeRequest = request ?? busRequest

  const [billing, setBilling] = useState<'monthly' | 'yearly'>('yearly')
  const [code, setCode] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [celebrating, setCelebrating] = useState(false)
  const [successPlan, setSuccessPlan] = useState<'free' | 'pro'>('pro')
  const [caps, setCaps] = useState<{ configured?: boolean } | null>(null)
  const [redeemMode, setRedeemMode] = useState<RedeemMode>('legacy')
  const [seasonCode, setSeasonCode] = useState('')
  const [seasonId, setSeasonId] = useState('')
  const [seasonUntil, setSeasonUntil] = useState<string | null>(null)
  const [byokDone, setByokDone] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<number | null>(null)
  const previousFocus = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (controlled) return
    return subscribeMembershipModal((req) => {
      setBusRequest(req)
      setBusOpen(true)
    })
  }, [controlled])

  useEffect(() => {
    if (!visible) return
    setError(null)
    setCelebrating(false)
    setSubmitting(false)
    setCode('')
    setBilling('yearly')
    setRedeemMode('legacy')
    setSeasonCode('')
    setSeasonId('')
    setSeasonUntil(null)
    setByokDone(false)
    let alive = true
    studio.capabilities().then((value) => { if (alive) setCaps(value) }, () => {})
    if (typeof document === 'undefined') return
    previousFocus.current = document.activeElement as HTMLElement | null
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const focusTimer = window.setTimeout(() => dialogRef.current?.focus({ preventScroll: true }), 0)
    return () => {
      alive = false
      window.clearTimeout(focusTimer)
      document.body.style.overflow = prevOverflow
      previousFocus.current?.focus?.({ preventScroll: true })
    }
  }, [visible])

  useEffect(() => () => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
  }, [])

  const requestClose = useCallback(() => {
    if (submitting) return
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
    if (!controlled) {
      setBusOpen(false)
      setBusRequest(null)
    }
    onClose?.()
  }, [controlled, onClose, submitting])

  useEscape(visible, requestClose)

  const runRedeem = async (raw: string) => {
    if (submitting || celebrating) return
    const value = raw.trim()
    setCode(value)
    if (!value) {
      setError('请输入兑换码或测试激活码')
      inputRef.current?.focus()
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const result = await onRedeem(value)
      if (result?.ok) {
        const next: 'free' | 'pro' = result.plan === 'free' ? 'free' : 'pro'
        setSuccessPlan(next)
        setCelebrating(true)
        emitPlanChanged(next)
        if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
        closeTimer.current = window.setTimeout(() => {
          closeTimer.current = null
          requestClose()
        }, 1400)
      } else {
        setError(result?.error?.trim() || '激活码无效或已失效，请检查后重试')
      }
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '激活失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void runRedeem(code)
  }

  const runSeason = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting) return
    const value = seasonCode.trim()
    const season = seasonId.trim()
    setError(null)
    setSeasonUntil(null)
    if (!value || !season) { setError('请输入赛季激活码与赛季编号'); return }
    if (!onSeasonRedeem) { setError('当前环境暂不支持赛季兑换'); return }
    setSubmitting(true)
    try {
      const result = await onSeasonRedeem(value, season)
      if (result?.ok) {
        const until = result.plan_until ?? null
        setSeasonUntil(until || '已生效')
        emitPlanChanged(result.plan === 'free' ? 'free' : 'pro')
      } else {
        setError(result?.error?.trim() || '赛季激活码无效或已失效，请检查后重试')
      }
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '赛季兑换失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  const runByok = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting) return
    const value = seasonCode.trim()
    setError(null)
    setByokDone(false)
    if (!value) { setError('请输入 BYOK 解锁码'); return }
    if (!onByokRedeem) { setError('当前环境暂不支持 BYOK 解锁'); return }
    setSubmitting(true)
    try {
      const result = await onByokRedeem(value)
      if (result?.ok) setByokDone(true)
      else setError(result?.error?.trim() || 'BYOK 解锁码无效或已失效')
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'BYOK 解锁失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  const switchRedeemMode = (next: RedeemMode) => {
    setRedeemMode(next)
    setError(null)
    setSeasonUntil(null)
    setByokDone(false)
  }

  const onDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const root = dialogRef.current
    if (!root) return
    const nodes = Array.from(
      root.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'),
    ).filter((el) => el.offsetParent !== null || el === document.activeElement)
    if (!nodes.length) {
      event.preventDefault()
      root.focus()
      return
    }
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    const active = document.activeElement
    if (event.shiftKey && (active === first || active === root)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  if (!visible || typeof document === 'undefined') return null

  const isPro = typeof currentPlan === 'string' && (currentPlan === 'pro' || currentPlan.startsWith('pro_') || currentPlan.startsWith('pro-'))
  const feature = activeRequest?.feature?.trim()
  const detail = activeRequest?.detail?.trim()
  const pricing = BILLING[billing]
  const freeFeatures = FREE_FEATURE_LINES
  const proFeatures = membershipFeatureLines(caps)

  return createPortal(
    <div
      className="membership-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose()
      }}
    >
      <div
        ref={dialogRef}
        className="membership-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="membership-title"
        aria-describedby="membership-context"
        tabIndex={-1}
        data-testid="membership-modal"
        data-theme={theme}
        onKeyDown={onDialogKeyDown}
      >
        <header className="membership-head">
          <div className="membership-head-copy">
            <span className="membership-eyebrow"><Sparkles size={13} aria-hidden /> Attention 会员</span>
            <h2 id="membership-title" className="membership-title">解锁全部 AI 学习能力</h2>
            <p id="membership-context" className="membership-context">
              <Lock size={15} aria-hidden />
              <span>
                {feature ? (
                  <><strong>{feature}</strong> 属于 Attention 会员 AI 能力 —— 笔记写作、资料导入与全库关键词索引永久免费使用。</>
                ) : (
                  <>AI 能力属于 Attention 会员 —— 笔记写作、资料导入与全库关键词索引永久免费使用。</>
                )}
              </span>
            </p>
            {detail && <p className="membership-detail">{detail}</p>}
          </div>
          <button type="button" className="membership-close" aria-label="关闭会员弹窗" onClick={requestClose}>
            <X size={18} aria-hidden />
          </button>
        </header>

        <div className="membership-body">
          <div className="membership-plans">
            <PixelCard
              variant="default"
              trigger="hover"
              origin="pointer"
              fade={0.62}
              opacity={0.35}
              clickPulse
              intro
              gap={6}
              pixelSize={2}
              radius={18}
              theme={theme}
              className="membership-plan membership-plan--free"
            >
              <div className="membership-plan-inner">
                <div className="membership-plan-head">
                  <div className="membership-plan-badges">
                    <span className="membership-badge membership-badge--free">{isPro ? '基础版' : '当前方案'}</span>
                  </div>
                  <h3 className="membership-plan-title">基础免费版</h3>
                  <p className="membership-plan-sub">笔记、导入与索引，永久免费。</p>
                </div>
                <div className="membership-price">
                  <span className="membership-price-value">¥0</span>
                  <span className="membership-price-period">/ 永久</span>
                </div>
                <ul className="membership-features">
                  {freeFeatures.map((item) => (
                    <li key={item}><Check size={14} aria-hidden /><span>{item}</span></li>
                  ))}
                </ul>
                <div className="membership-plan-foot">无需付费 · 免费能力不会收回</div>
              </div>
            </PixelCard>

            <PixelCard
              variant="terracotta"
              trigger="hover"
              origin="pointer"
              fade={0.62}
              opacity={0.35}
              clickPulse
              intro
              gap={6}
              pixelSize={2}
              radius={18}
              theme={theme}
              className="membership-plan membership-plan--pro"
            >
              <div className="membership-plan-inner">
                <div className="membership-plan-head">
                  <div className="membership-plan-badges">
                    <span className="membership-badge membership-badge--pro">
                      <Crown size={12} aria-hidden /> {isPro ? '已开通' : '推荐'}
                    </span>
                    {!isPro && <span className="membership-badge membership-badge--soft">会员 AI 权益</span>}
                  </div>
                  <h3 className="membership-plan-title">Attention 会员</h3>
                  <p className="membership-plan-sub">解锁全部云端 AI 能力。</p>
                </div>
                <div className="membership-billing" role="group" aria-label="计费周期">
                  <button
                    type="button"
                    className={billing === 'monthly' ? 'is-active' : ''}
                    aria-pressed={billing === 'monthly'}
                    onClick={() => setBilling('monthly')}
                  >
                    月付
                  </button>
                  <button
                    type="button"
                    className={billing === 'yearly' ? 'is-active' : ''}
                    aria-pressed={billing === 'yearly'}
                    onClick={() => setBilling('yearly')}
                  >
                    年付 <span className="membership-billing-save">省 ¥60</span>
                  </button>
                </div>
                <div className="membership-price">
                  <span className="membership-price-value">¥{pricing.price}</span>
                  <span className="membership-price-period">/ {pricing.unit}</span>
                  <span className="membership-price-tag">{pricing.tag}</span>
                </div>
                <ul className="membership-features" data-studio-tools={proFeatures[2]}>
                  {proFeatures.map((item) => (
                    <li key={item}><Check size={14} aria-hidden /><span>{item}</span></li>
                  ))}
                </ul>
                <div className="membership-plan-foot">
                  免费与离线能力永久可用；BYOK 仅自有 Key 直连；云端 AI 按实际配置与会员权益提供 · 无自动续费
                </div>
              </div>
            </PixelCard>
          </div>

          <section className="membership-redeem" aria-label="激活码开通">
            <div className="membership-redeem-tabs" role="tablist" aria-label="兑换方式">
              <button type="button" role="tab" aria-selected={redeemMode === 'legacy'} data-redeem-tab="legacy"
                className={redeemMode === 'legacy' ? 'is-active' : ''} disabled={submitting} onClick={() => switchRedeemMode('legacy')}>
                年度激活码
              </button>
              <button type="button" role="tab" aria-selected={redeemMode === 'season'} data-redeem-tab="season"
                className={redeemMode === 'season' ? 'is-active' : ''} disabled={submitting} onClick={() => switchRedeemMode('season')}>
                90 天考季
              </button>
              <button type="button" role="tab" aria-selected={redeemMode === 'byok'} data-redeem-tab="byok"
                className={redeemMode === 'byok' ? 'is-active' : ''} disabled={submitting} onClick={() => switchRedeemMode('byok')}>
                自有 Key（BYOK）
              </button>
            </div>
            {redeemMode === 'legacy' ? (celebrating ? (
              <div className="membership-success" role="status" aria-live="polite">
                <span className="membership-success-mark"><Check size={20} aria-hidden /></span>
                <div>
                  <strong>{successPlan === 'pro' ? 'Attention 会员已开通' : '方案已更新'}</strong>
                  <p>{successPlan === 'pro' ? '全部 AI 能力已解锁，正在返回你的学习空间…' : '会员状态已更新。'}</p>
                </div>
              </div>
            ) : (
              <form className="membership-redeem-form" onSubmit={handleSubmit} data-testid="redeem-form">
                <div className="membership-redeem-copy">
                  <label htmlFor="membership-redeem-code" className="membership-redeem-label">
                    <KeyRound size={14} aria-hidden /> 兑换码 / 测试激活码
                  </label>
                  <p className="membership-redeem-hint">微信 / 支付宝 / 订阅支付通道即将开放，当前支持激活码开通。</p>
                </div>
                <div className="membership-redeem-row">
                  <input
                    id="membership-redeem-code"
                    ref={inputRef}
                    name="redeem-code"
                    className="membership-redeem-input"
                    value={code}
                    onChange={(event) => {
                      setCode(event.target.value)
                      if (error) setError(null)
                    }}
                    placeholder="输入激活码，例如 ATTENTION-PRO-2026"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={submitting}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? 'membership-redeem-error' : undefined}
                  />
                  <button type="submit" className="membership-redeem-btn" disabled={submitting || !code.trim()}>
                    {submitting ? <BrandLoader variant="inline" /> : <Sparkles size={15} aria-hidden />}
                    {submitting ? '激活中…' : '立即激活'}
                  </button>
                </div>
                {error && (
                  <p className="membership-error" id="membership-redeem-error" role="alert">{error}</p>
                )}
                {devMode && (
                  <p className="membership-dev-hint">
                    内测模式：测试激活码 <code>{devCode}</code>
                    <button
                      type="button"
                      className="membership-dev-fill"
                      onClick={() => void runRedeem(devCode)}
                      disabled={submitting || celebrating}
                    >
                      填入并激活
                    </button>
                  </p>
                )}
              </form>
            )) : redeemMode === 'season' ? (
              <form className="membership-redeem-form" onSubmit={runSeason} data-testid="season-redeem-form">
                <div className="membership-redeem-copy">
                  <label htmlFor="membership-season-code" className="membership-redeem-label">
                    <KeyRound size={14} aria-hidden /> 90 天考季激活码
                  </label>
                  <p className="membership-redeem-hint">考季为绝对 90 天截止（首次兑换时刻 + 90 天）：同一赛季重复兑换保留首次截止日，不叠加、过期拒绝、无自动续费。</p>
                </div>
                <div className="membership-redeem-row">
                  <input id="membership-season-code" className="membership-redeem-input" data-season-code value={seasonCode}
                    onChange={(event) => { setSeasonCode(event.target.value); if (error) setError(null) }}
                    placeholder="赛季激活码" autoComplete="off" spellCheck={false} disabled={submitting} />
                  <input className="membership-redeem-input" data-season-id value={seasonId} aria-label="赛季编号"
                    onChange={(event) => { setSeasonId(event.target.value); if (error) setError(null) }}
                    placeholder="赛季编号，例如 2026-exam" autoComplete="off" spellCheck={false} disabled={submitting} />
                  <button type="submit" className="membership-redeem-btn" data-season-submit disabled={submitting || !seasonCode.trim() || !seasonId.trim()}>
                    {submitting ? <BrandLoader variant="inline" /> : <Crown size={15} aria-hidden />}
                    {submitting ? '兑换中…' : '兑换 90 天考季'}
                  </button>
                </div>
                {seasonUntil && (
                  <p className="membership-success-text" role="status" data-season-success>
                    考季已生效 · 截止 {seasonUntil}（绝对截止日，不叠加、不自动续费）
                  </p>
                )}
                {error && <p className="membership-error" role="alert">{error}</p>}
              </form>
            ) : (
              <form className="membership-redeem-form" onSubmit={runByok} data-testid="byok-redeem-form">
                <div className="membership-redeem-copy">
                  <label htmlFor="membership-byok-code" className="membership-redeem-label">
                    <KeyRound size={14} aria-hidden /> 自有 Key 一次性解锁（BYOK）
                  </label>
                  <p className="membership-redeem-hint">BYOK 只放开你自己 API Key 的直连能力，不给 Pro 会员、云额度或中转权限；密钥仅在本机保存。</p>
                </div>
                <div className="membership-redeem-row">
                  <input id="membership-byok-code" className="membership-redeem-input" data-byok-code value={seasonCode}
                    onChange={(event) => { setSeasonCode(event.target.value); if (error) setError(null) }}
                    placeholder="BYOK 解锁码" autoComplete="off" spellCheck={false} disabled={submitting} />
                  <button type="submit" className="membership-redeem-btn" data-byok-submit disabled={submitting || !seasonCode.trim()}>
                    {submitting ? <BrandLoader variant="inline" /> : <KeyRound size={15} aria-hidden />}
                    {submitting ? '解锁中…' : '解锁自有 Key 直连'}
                  </button>
                </div>
                {byokDone && (
                  <p className="membership-success-text" role="status" data-byok-success>
                    已解锁自有 Key 直连：不含 Pro 会员、云额度与中转权限
                  </p>
                )}
                {error && <p className="membership-error" role="alert">{error}</p>}
              </form>
            )}
            <p className="membership-redeem-hint" data-capability-note>
              永久免费：笔记、导入、索引、FSRS-6 基础复习与离线自测 HTML / Anki TSV 导出。
            </p>
          </section>
        </div>
      </div>
    </div>,
    document.body,
  )
}

export default MembershipModal
