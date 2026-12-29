import { useState } from 'react'
import { Crown, LogOut } from 'lucide-react'
import { openMembershipModal } from '../../lib/paywall'
import { cx } from '../../lib/format'
import { useApp } from '../../state/app'
import { effectiveAiUnlimited } from '../../state/authUser'

export function useAccountSummary() {
  const { authUser, me, isPro } = useApp()
  const unlimited = effectiveAiUnlimited(authUser, me)
  const account = authUser ?? (me ? {
    user_id: me.user_id,
    email: null as string | null,
    phone: null as string | null,
    display_name: me.user_id,
    plan: isPro ? 'pro' as const : 'free' as const,
    plan_until: null as string | null,
  } : null)
  return { account, isPro, unlimited }
}

export function AccountCard({ compact = false }: { compact?: boolean }) {
  const { logout, toast } = useApp()
  const { account, isPro, unlimited } = useAccountSummary()
  const [loggingOut, setLoggingOut] = useState(false)
  if (!account) return null
  const name = account.display_name || account.user_id
  const contact = account.email || account.phone || account.user_id
  const signOut = () => {
    if (loggingOut) return
    setLoggingOut(true)
    void logout().catch(() => toast('退出登录失败，请稍后重试')).finally(() => setLoggingOut(false))
  }
  return (
    <div className={cx('sc-account', compact && 'is-compact')} data-account-card>
      <span className="sc-account-avatar" aria-hidden>{name.slice(0, 1).toUpperCase()}</span>
      <div className="sc-account-id">
        <div className="sc-account-name">
          <strong>{name}</strong>
          <span className={cx('sc-plan-badge', isPro || unlimited ? 'is-pro' : 'is-free')}>
            {(isPro || unlimited) && <Crown size={11} aria-hidden />}
            {unlimited ? '内测特权 · AI 无限额度' : isPro ? 'Pro 会员' : '免费版'}
          </span>
        </div>
        <span className="sc-account-contact">{contact}</span>
        {unlimited && <span className="sc-account-contact">无限制</span>}
        {account.plan_until && <span className="sc-account-contact">有效期至 {account.plan_until.slice(0, 10)}</span>}
      </div>
      <div className="sc-account-actions">
        {!unlimited && (
          <button
            type="button"
            className="sc-btn sc-btn-accent"
            data-account-upgrade
            onClick={() => openMembershipModal({ feature: 'AI 会员' })}
          >
            <Crown size={14} strokeWidth={1.8} />
            {isPro ? '续费会员 / 兑换激活码' : '升级会员 / 兑换激活码'}
          </button>
        )}
        <button
          type="button"
          className="sc-btn sc-btn-danger"
          data-account-logout
          disabled={loggingOut}
          onClick={signOut}
        >
          <LogOut size={14} strokeWidth={1.8} />
          {loggingOut ? '正在退出…' : '退出登录'}
        </button>
      </div>
    </div>
  )
}
