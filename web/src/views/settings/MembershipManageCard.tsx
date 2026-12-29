import { useEffect, useState } from 'react'
import { Crown, Timer } from 'lucide-react'
import { v14, type Activation } from '../../api/v14'
import { useApp } from '../../state/app'
import { Card, Choice, SettingRow, Switch } from './settingsUi'
import '../../styles/settings-membership.css'

const REASONS = [
  { value: 'exam_finished', label: '考季结束' },
  { value: 'not_useful', label: '没帮到我' },
  { value: 'too_expensive', label: '太贵了' },
  { value: 'other', label: '其他原因' },
] as const

/** V14-27/28: transparent expiry, non-blocking season exit, BYOK/local-key cleanup and 168h activation. */
export function MembershipManageCard() {
  const app = useApp()
  const { toast } = app
  const userId = app.authUser?.user_id ?? app.me?.user_id ?? ''
  const [act, setAct] = useState<Activation | null>(null)
  const [actFailed, setActFailed] = useState(false)
  const [reportBusy, setReportBusy] = useState(false)
  const [reason, setReason] = useState('')
  const [cancelBusy, setCancelBusy] = useState(false)
  const [cancelled, setCancelled] = useState<{ plan_until: string | null; feedback_recorded: boolean } | null>(null)
  const [keyCleared, setKeyCleared] = useState(false)

  useEffect(() => {
    let alive = true
    setActFailed(false)
    v14.activation().then((value) => { if (alive) setAct(value) }, () => { if (alive) setActFailed(true) })
    return () => { alive = false }
  }, [userId, app.version])

  const planUntil = app.authUser?.plan_until ?? app.me?.plan_until ?? null
  const permanent = app.isPro && !planUntil

  async function toggleReporting(enabled: boolean) {
    if (reportBusy) return
    setReportBusy(true)
    try {
      const res = await v14.setActivationReporting(enabled)
      setAct((prev) => (prev ? { ...prev, reporting_enabled: res.reporting_enabled === true } : prev))
      toast(res.reporting_enabled ? '已开启匿名激活上报（可选）' : '已关闭上报；本地激活计算仍完整可用')
    } catch {
      toast('保存上报偏好失败，请稍后重试')
    } finally {
      setReportBusy(false)
    }
  }

  async function cancelSeason() {
    if (cancelBusy) return
    setCancelBusy(true)
    try {
      const res = await app.cancelSeason(reason || null)
      if (res.ok) {
        setCancelled({ plan_until: res.plan_until ?? null, feedback_recorded: res.feedback_recorded === true })
        toast(res.feedback_recorded ? '已取消赛季并记录退出原因' : '已取消赛季（未填写退出原因）')
        await app.refreshAuth()
        app.refreshMe()
      } else {
        toast(res.error ?? '取消赛季失败，请稍后重试')
      }
    } finally {
      setCancelBusy(false)
    }
  }

  function deleteLocalKey() {
    try {
      for (const key of ['lumina.byok', 'lumina.byok.customApiKey', 'lumina.byok.relayToken', 'attention.byok']) {
        localStorage.removeItem(key)
      }
    } catch { /* storage unavailable */ }
    setKeyCleared(true)
    toast('已删除本地保存的 Key')
  }

  const firstPaid = act?.first_paid_at
  const unknown = Boolean(act && (act.unknown || firstPaid === 'unknown' || !firstPaid))
  const windowEnd = act?.window_end ? act.window_end.slice(0, 16).replace('T', ' ') : null

  return (
    <div className="sc-stack">
      <Card title="会员与赛季管理" desc="到期截止清晰可见；取消赛季不阻止提交原因；无自动续费。"
        icon={<Crown size={17} />} testId="membership-manage">
        <div className="sc-manage-row" data-plan-manage data-plan-until={planUntil ?? ''}>
          <div>
            <strong>{permanent ? 'Pro 会员 · 永久' : app.isPro ? 'Pro 会员' : '免费版'}</strong>
            <p className="sc-hint">
              {permanent
                ? '永久权益永不降级为有期限赛季。'
                : planUntil
                  ? `赛季绝对截止：${planUntil.slice(0, 10)}（不叠加、到期不自动续费）`
                  : '免费能力、离线导出与 BYOK 自有 Key 直连按各自边界提供。'}
            </p>
          </div>
        </div>

        {!permanent && (
          <SettingRow title="取消赛季" desc="取消立即生效；退出原因四选一且完全可选，提交原因不会阻塞取消，也不采集正文。">
            <div className="sc-manage-cancel">
              <Choice label="退出原因（可选）" value={reason} onChange={setReason}
                options={[{ value: '', label: '不填写' }, ...REASONS.map((item) => ({ value: item.value, label: item.label }))]} />
              <button type="button" className="sc-btn sc-btn-danger" data-season-cancel
                disabled={cancelBusy} onClick={() => void cancelSeason()}>
                {cancelBusy ? '正在取消…' : '取消赛季（立即生效）'}
              </button>
            </div>
          </SettingRow>
        )}
        {cancelled && (
          <p className="sc-alert is-ok" role="status" data-season-cancelled>
            已取消赛季{cancelled.plan_until ? `（原截止 ${cancelled.plan_until.slice(0, 10)}）` : ''}
            {cancelled.feedback_recorded ? ' · 已记录退出原因' : ' · 未填写退出原因'}
          </p>
        )}

        <SettingRow title="删除本地 Key" desc="只清除本机保存的 BYOK / 中转 Key；不影响账号与笔记。">
          <button type="button" className="sc-btn" data-delete-local-key onClick={deleteLocalKey}>删除本地 Key</button>
        </SettingRow>
        {keyCleared && <p className="sc-hint" role="status" data-local-key-cleared>本地保存的 Key 已清除。</p>}

        <div className="sc-note-box" data-free-export-path>
          <Crown size={16} strokeWidth={1.8} aria-hidden />
          <div>
            <strong>永久免费出口</strong>
            <p>在 Studio 已确认的闪卡 / 测验作品中可直接导出单文件离线自测 HTML 与 Anki TSV，无需会员；取消赛季也不影响免费笔记、检索与复习。</p>
          </div>
        </div>
      </Card>

      <Card title="首周激活（168 小时）" desc="完全在本地计算；无第三方遥测、无后台上传；拒绝上报仍完整可用。"
        icon={<Timer size={17} />} testId="activation-card">
        {actFailed ? (
          <p className="sc-hint" data-activation-error>激活服务暂不可用；取消赛季与免费导出仍然可用。</p>
        ) : !act ? (
          <p className="sc-hint" role="status">正在计算首周激活…</p>
        ) : (
          <div data-activation data-activated={String(act.activated)} data-eligible={String(act.eligible)} data-unknown={String(unknown)}>
            <p className="sc-manage-status" data-activation-status>
              {unknown
                ? '首付时间未知（unknown）'
                : act.activated ? '已激活' : act.eligible ? '窗口已结束，未达成' : '168 小时窗口进行中'}
            </p>
            {!unknown && (
              <>
                <p className="sc-hint">首付时间：{firstPaid} · 窗口截止：{windowEnd ?? '—'}</p>
                <p className="sc-hint" data-own-material-answer-count>
                  窗口内本来源有效首答：{act.own_material_answer_count} 次（非辅助、客观结果明确；不统计阅读时长或生成卡数）
                </p>
              </>
            )}
            {unknown && <p className="sc-hint">旧永久付费账户缺少可靠首付时间时保持 unknown，不伪造时间。</p>}
            <SettingRow title="匿名激活上报（默认关闭）" desc="可选开关；关闭或拒绝上报都不会影响本地激活计算与任何学习功能。">
              <span data-activation-reporting={act.reporting_enabled ? 'true' : 'false'}>
                <Switch label="匿名激活上报（默认关闭）" testId="activation-reporting"
                  checked={act.reporting_enabled} disabled={reportBusy} onChange={(next) => void toggleReporting(next)} />
              </span>
            </SettingRow>
          </div>
        )}
      </Card>
    </div>
  )
}
