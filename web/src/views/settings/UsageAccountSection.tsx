import { Check, Crown, HardDrive, RefreshCw, Sparkles } from 'lucide-react'
import type { Benefits } from '../../api/v3_study'
import type { Capabilities } from '../../api/v3_ai'
import { openMembershipModal } from '../../lib/paywall'
import { useApp } from '../../state/app'
import { effectiveAiUnlimited } from '../../state/authUser'
import { FREE_FEATURE_LINES, membershipFeatureLines } from '../studio/tools'
import { AccountCard } from './AccountCard'
import { MembershipManageCard } from './MembershipManageCard'
import { Badge, Card, formatBytes } from './settingsUi'

export function UsageAccountSection({
  benefits, benefitsFailed, benefitsLoading, caps, onRefresh,
}: {
  benefits?: Benefits | null
  benefitsFailed: boolean
  benefitsLoading: boolean
  caps?: Capabilities | null
  onRefresh: () => void
}) {
  const app = useApp()
  const unlimited = effectiveAiUnlimited(app.authUser, benefits)
  const used = benefits?.ai_used ?? 0
  const limit = benefits?.ai_limit ?? 0
  const ratio = limit > 0 ? Math.min(1, used / limit) : 0
  const me = app.me

  return (
    <div className="sc-stack">
      <Card
        title="当前账号"
        desc="登录身份、会员状态与快捷操作。"
        icon={<Sparkles size={17} />}
        testId="usage-account"
      >
        <AccountCard compact />
      </Card>

      <Card
        title="用量与 AI 额度"
        desc="来自学习服务的真实账户用量；暂无消耗时诚实显示为空。"
        icon={<Sparkles size={17} />}
        actions={
          <button type="button" className="sc-btn" disabled={benefitsLoading} onClick={onRefresh}>
            <RefreshCw size={14} />{benefitsLoading ? '刷新中…' : '刷新用量'}
          </button>
        }
        testId="usage-quota"
      >
        {benefits ? (
          <div className="sc-usage-grid">
            <div className="sc-usage-tile" data-ai-unlimited={unlimited || undefined}>
              <div className="sc-usage-head">
                <span>云端 AI 用量</span>
                <strong>{unlimited ? '无限制' : `${used} / ${limit} 次`}</strong>
              </div>
              {unlimited ? (
                <span className="sc-meta-sub"><Badge tone="accent">内测特权 · AI 无限额度</Badge></span>
              ) : (
                <>
                  <div className="sc-progress-track" role="progressbar" aria-label="云端 AI 用量" aria-valuemin={0} aria-valuemax={limit} aria-valuenow={used}>
                    <span style={{ width: `${ratio * 100}%` }} />
                  </div>
                  <span className="sc-meta-sub">{used === 0 ? '今日暂无消耗' : `今日已使用 ${used} 次，统计日期 ${benefits.ai_day}`}</span>
                </>
              )}
            </div>
            <div className="sc-usage-tile">
              <div className="sc-usage-head">
                <span><HardDrive size={13} />云端空间</span>
                <strong>{formatBytes(benefits.storage_bytes)} / {formatBytes(benefits.storage_limit_bytes)}</strong>
              </div>
              <div className="sc-progress-track is-slim" role="progressbar" aria-label="存储占用" aria-valuemin={0} aria-valuemax={benefits.storage_limit_bytes} aria-valuenow={benefits.storage_bytes}>
                <span style={{ width: `${benefits.storage_limit_bytes ? Math.min(100, (benefits.storage_bytes / benefits.storage_limit_bytes) * 100) : 0}%` }} />
              </div>
              <span className="sc-meta-sub">笔记、资料与附件占用你的账户空间。</span>
            </div>
            {me && (
              <div className="sc-usage-tile">
                <div className="sc-usage-head">
                  <span>本月语音额度</span>
                  <strong>{unlimited ? '无限制' : `${me.voice_used_sec} / ${me.voice_limit_sec} 秒`}</strong>
                </div>
                {unlimited ? (
                  <span className="sc-meta-sub">内测特权 · AI 无限额度</span>
                ) : (
                  <>
                    <div className="sc-progress-track is-slim" role="progressbar" aria-label="语音额度" aria-valuemin={0} aria-valuemax={me.voice_limit_sec} aria-valuenow={me.voice_used_sec}>
                      <span style={{ width: `${me.voice_limit_sec ? Math.min(100, (me.voice_used_sec / me.voice_limit_sec) * 100) : 0}%` }} />
                    </div>
                    <span className="sc-meta-sub">{me.voice_used_sec === 0 ? '本月暂无语音消耗' : `已使用 ${me.voice_used_sec} 秒`}</span>
                  </>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="sc-empty sc-empty--compact" data-usage-empty>
            <span className="sc-empty-icon" aria-hidden><Sparkles size={24} strokeWidth={1.5} /></span>
            <h3>{benefitsFailed ? '暂无消耗数据' : '正在读取用量…'}</h3>
            <p>{benefitsFailed ? '用量服务暂时不可用，当前暂无消耗数据可显示；笔记与复习不受影响。' : '正在向你的学习服务查询今日 AI 额度与存储占用。'}</p>
          </div>
        )}
      </Card>

      <Card title="免费版与 Pro 会员权益" desc="随时可用激活码升级，权益立即生效。" icon={<Crown size={17} />} testId="plan-compare">
        <div className="sc-plan-grid">
          <div className={`sc-plan-card${!app.isPro ? ' is-current' : ''}`}>
            <div className="sc-plan-head">
              <h3>免费版</h3>
              {!app.isPro ? <Badge tone="accent">当前方案</Badge> : <Badge>基础永久免费</Badge>}
            </div>
            <ul className="sc-feature-list">
              {FREE_FEATURE_LINES.map((feature) => <li key={feature}><Check size={14} />{feature}</li>)}
            </ul>
          </div>
          <div className={`sc-plan-card is-pro${app.isPro ? ' is-current' : ''}`}>
            <div className="sc-plan-head">
              <h3>Pro 会员</h3>
              {app.isPro ? <Badge tone="green">当前方案</Badge> : <Badge tone="accent">解锁全部 AI</Badge>}
            </div>
            <ul className="sc-feature-list">
              {membershipFeatureLines(caps).map((feature) => <li key={feature}><Check size={14} />{feature}</li>)}
            </ul>
            {!app.isPro && !unlimited && (
              <button type="button" className="sc-btn sc-btn-accent sc-plan-upgrade" onClick={() => openMembershipModal({ feature: 'AI 会员' })}>
                <Crown size={14} />升级会员 / 兑换激活码
              </button>
            )}
          </div>
        </div>
      </Card>

      <MembershipManageCard />
    </div>
  )
}
