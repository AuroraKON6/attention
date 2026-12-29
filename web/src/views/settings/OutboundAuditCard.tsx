import { useEffect, useState } from 'react'
import { ShieldCheck, Trash2 } from 'lucide-react'
import {
  clearOutboundAudit, getOutboundAudit, subscribeOutboundAudit, type OutboundAuditEntry,
} from '../../lib/outboundAudit'
import { useApp } from '../../state/app'
import { Card } from './settingsUi'
import '../../styles/settings-membership.css'

const STATUS_LABEL: Record<OutboundAuditEntry['status'], string> = {
  confirmed: '已确认', sent: '已发送', stale: '已失效重确认', cancelled: '已取消',
}

/** V14-21: session-only redacted audit viewer; cleared on logout/account switch. */
export function OutboundAuditCard() {
  const { authUser, me } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? ''
  const [rows, setRows] = useState<OutboundAuditEntry[]>(() => getOutboundAudit(userId))

  useEffect(() => {
    const sync = () => setRows(getOutboundAudit(userId))
    sync()
    return subscribeOutboundAudit(sync)
  }, [userId])

  return (
    <Card title="会话外发审计" desc="仅保存在内存中的近 20 条脱敏记录：不含正文、提示词、Key、URL 鉴权参数或绝对路径；退出或换账号立即清空。"
      icon={<ShieldCheck size={17} />} testId="outbound-audit"
      actions={
        <button type="button" className="sc-btn sc-btn-sm" data-clear-outbound-audit disabled={!rows.length}
          onClick={() => clearOutboundAudit()}>
          <Trash2 size={13} />清空记录
        </button>
      }>
      {rows.length === 0 ? (
        <p className="sc-hint" data-outbound-empty>本次会话还没有外发记录。</p>
      ) : (
        <ul className="sc-audit-list" data-outbound-list>
          {rows.slice().reverse().map((row, i) => (
            <li key={i} className="sc-audit-row" data-audit-status={row.status}>
              <span className="mono">{row.time.slice(11, 19)}</span>
              <span>{row.purpose}</span>
              <span>{row.service}</span>
              <span>{row.chars} 字 · {row.images} 图 · {row.speech_chars} 语音</span>
              <span className="mono" data-audit-hash>{row.hash_prefix}…</span>
              <span>{STATUS_LABEL[row.status]}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}
