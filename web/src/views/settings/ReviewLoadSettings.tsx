import { useEffect, useState } from 'react'
import { Timer } from 'lucide-react'
import { study } from '../../api/v3_study'
import { ApiError } from '../../api/http'
import { useApp } from '../../state/app'
import { Card, SettingRow } from './settingsUi'

/**
 * V14-23 FSRS load governance. Writes daily_new_limit / review_seconds_estimate through
 * the existing settings_rev versioned PATCH; a 409 reloads the current rev.
 */
export function ReviewLoadSettings() {
  const { toast } = useApp()
  const [rev, setRev] = useState<number | null>(null)
  const [dailyNew, setDailyNew] = useState(20)
  const [seconds, setSeconds] = useState(45)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let alive = true
    study.settings().then((pref) => {
      if (!alive) return
      setRev(pref.rev)
      setDailyNew(pref.settings.daily_new_limit ?? 20)
      setSeconds(pref.settings.review_seconds_estimate ?? 45)
    }, () => { /* settings service unavailable; keep defaults */ })
    return () => { alive = false }
  }, [])

  const valid = Number.isInteger(dailyNew) && dailyNew >= 0 && dailyNew <= 500 &&
    Number.isInteger(seconds) && seconds >= 10 && seconds <= 300

  async function save() {
    if (rev == null || !valid || saving) return
    setSaving(true)
    try {
      const next = await study.update(rev, { daily_new_limit: dailyNew, review_seconds_estimate: seconds })
      setRev(next.rev)
      toast('复习负担设置已保存')
    } catch (e) {
      if (e instanceof ApiError && e.isConflict) {
        const fresh = await study.settings().catch(() => null)
        if (fresh) setRev(fresh.rev)
        toast('设置已在别处更新，已刷新版本，请重试')
      } else {
        toast('保存失败，请稍后重试')
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card title="复习负担治理" desc="逾期旧卡优先；新卡按当天首次排期作答数扣减，0 也有效。" icon={<Timer size={17} />} testId="review-load-settings">
      <SettingRow title="每日新卡上限" desc="0..500；到期/逾期旧卡永远优先，不会被静默改期。">
        <input
          type="number" className="input sc-number" min={0} max={500} step={1}
          aria-label="每日新卡上限" data-daily-new-limit value={dailyNew}
          onChange={(e) => setDailyNew(Math.round(Number(e.target.value)))}
        />
      </SettingRow>
      <SettingRow title="单卡预计用时（秒）" desc="10..300；用于估算今日复习总分钟数。">
        <input
          type="number" className="input sc-number" min={10} max={300} step={1}
          aria-label="单卡预计用时" data-review-seconds value={seconds}
          onChange={(e) => setSeconds(Math.round(Number(e.target.value)))}
        />
      </SettingRow>
      <div className="sc-inline-actions">
        <button type="button" className="sc-btn sc-btn-accent" data-save-review-load disabled={!valid || saving || rev == null} onClick={() => void save()}>
          {saving ? '保存中…' : '保存复习负担设置'}
        </button>
        {!valid && <span className="sc-hint">新卡上限需 0..500，单卡用时需 10..300。</span>}
      </div>
    </Card>
  )
}
