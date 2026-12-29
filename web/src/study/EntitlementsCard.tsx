import type { Benefits } from '../api/v3_study'
import { useApp } from '../state/app'
import { effectiveAiUnlimited } from '../state/authUser'

const plans = { free: '免费', pro_month: 'Pro 月度', pro_year: 'Pro 年度' }

function bytes(n: number) {
  if (n < 1024) return n + ' B'
  const k = Math.min(3, Math.floor(Math.log(n) / Math.log(1024)))
  return +(n / 1024 ** k).toFixed(2) + ' ' + ['', 'KiB', 'MiB', 'GiB'][k]
}

export function EntitlementsCard({ info }: { info: Benefits }) {
  const { me, authUser } = useApp()
  const aiUnlimited = effectiveAiUnlimited(authUser, info)
  const stored = Math.max(0, info.storage_bytes)
  const capacity = Math.max(0, info.storage_limit_bytes)
  const openUsage = () => {
    const current = window.location.hash
    if (current && !current.startsWith('#/settings')) {
      try { sessionStorage.setItem('attention.settings.return', current) } catch { /* storage unavailable */ }
    }
    window.location.hash = '/settings?section=usage-account'
  }
  return (
    <section className="study-panel study-quota is-compact" data-compact-quota>
      <div className="study-quota-line">
        <h2>可用额度</h2>
        <span className="study-quota-plan">{plans[info.plan]}</span>
        <span className="study-quota-meta" data-quota-ai>
          {aiUnlimited ? '今日 AI 无限制' : `今日 AI ${Math.max(0, info.ai_used)}/${Math.max(0, info.ai_limit)} 次`}
        </span>
        {me && <span className="study-quota-meta" data-quota-voice>语音已用 {Math.max(0, me.voice_used_sec)} 秒</span>}
        <span className="study-quota-meta" data-quota-space>
          空间 {bytes(stored)} / {bytes(capacity)}{stored > capacity ? '（超出）' : ''}
        </span>
        <button type="button" className="sc-btn sc-btn-sm" data-open-usage-settings onClick={openUsage}>
          用量明细
        </button>
      </div>
      {info.plan_until && info.plan === 'free' && <p>订阅已失效，资料仍可阅读和导出。</p>}
    </section>
  )
}
