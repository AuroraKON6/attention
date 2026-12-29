import { useEffect, useMemo, useState } from 'react'
import { CalendarRange, ChevronLeft, ChevronRight } from 'lucide-react'
import { reflectionApi, type ReflectionDay, type ReflectionHistory, type ReflectionState } from '../api/v3_study'

const WEEK = ['一', '二', '三', '四', '五', '六', '日']
const MONTHS = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月']
const STATE_LABEL: Record<ReflectionState, string> = { great: '很棒', steady: '平稳', calm: '平静', tired: '疲惫', stressed: '压力' }
const STATE_SHORT: Record<ReflectionState, string> = { great: '棒', steady: '稳', calm: '静', tired: '疲', stressed: '压' }

function yearInZone(tz?: string) {
  try {
    const value = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz || 'Asia/Shanghai', year: 'numeric' }).format(new Date()))
    return Number.isFinite(value) ? value : new Date().getFullYear()
  } catch {
    return new Date().getFullYear()
  }
}

function todayInZone(tz?: string) {
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: tz || 'Asia/Shanghai' }).format()
  } catch {
    return new Date().toISOString().slice(0, 10)
  }
}

function pad(n: number) {
  return String(n).padStart(2, '0')
}

function iso(year: number, month: number, day: number) {
  return `${year}-${pad(month)}-${pad(day)}`
}

export default function ReflectionCalendar({ enabled, tz, refreshKey }: { enabled: boolean; tz?: string; refreshKey?: number }) {
  const initialYear = yearInZone(tz)
  const [history, setHistory] = useState<ReflectionHistory | null>(null)
  const [year, setYear] = useState(initialYear)
  const [month, setMonth] = useState(() => Number(todayInZone(tz).slice(5, 7)))
  const [selected, setSelected] = useState<string | null>(null)

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    reflectionApi.list(`${year}-01-01`, `${year}-12-31`, tz, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return
        setHistory(data)
      })
      .catch(() => { /* read-only history degrades to an empty month */ })
    return () => controller.abort()
  }, [enabled, tz, year, refreshKey])

  useEffect(() => { setYear(initialYear) }, [initialYear])

  const days = useMemo(() => new Map((history?.days ?? []).map((item) => [item.local_day, item])), [history])
  const stats = history?.stats ?? { current_streak: 0, longest_streak: 0, total_days: 0 }
  const today = history?.today ?? todayInZone(tz)
  const anchorYear = Number(today.slice(0, 4)) || initialYear
  const firstOffset = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7
  const totalDays = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const cells: (string | null)[] = [
    ...Array.from({ length: firstOffset }, () => null),
    ...Array.from({ length: totalDays }, (_, i) => iso(year, month, i + 1)),
  ]
  while (cells.length % 7 !== 0) cells.push(null)

  const stepMonth = (delta: number) => {
    const next = month + delta
    if (next < 1 || next > 12) return
    setMonth(next)
    setSelected(null)
  }
  const selectedRef: ReflectionDay | undefined = selected ? days.get(selected) : undefined

  return (
    <section className="study-panel reflection-calendar" data-reflection-calendar>
      <div className="study-line">
        <h2><CalendarRange size={19} />复盘月历</h2>
        <div className="rcal-stats" data-reflection-stats>
          <span>当前连续 <b data-reflection-streak>{stats.current_streak}</b> 天</span>
          <span>最长 <b data-reflection-longest>{stats.longest_streak}</b> 天</span>
          <span>累计 <b data-reflection-total>{stats.total_days}</b> 天</span>
        </div>
      </div>
      {!enabled ? (
        <p className="rcal-empty">连接新版学习服务后，可以在这里按月回看每天的状态和一句话复盘。</p>
      ) : (
        <>
          <div className="rcal-nav">
            <button type="button" className="btn btn-ghost btn-icon" aria-label="上个月" disabled={month <= 1} onClick={() => stepMonth(-1)}>
              <ChevronLeft size={16} />
            </button>
            <strong>{year} 年 {MONTHS[month - 1]}</strong>
            <button type="button" className="btn btn-ghost btn-icon" aria-label="下个月" disabled={month >= 12} onClick={() => stepMonth(1)}>
              <ChevronRight size={16} />
            </button>
            <label className="rcal-year">
              <span className="sr-only">年份</span>
              <select aria-label="复盘年份" value={year} onChange={(event) => { setYear(Number(event.target.value)); setSelected(null) }}>
                {Array.from({ length: 6 }, (_, i) => Math.max(2020, anchorYear - i)).map((y) => (
                  <option key={y} value={y}>{y} 年</option>
                ))}
              </select>
            </label>
          </div>
          <div className="rcal-grid" role="grid" aria-label={`${year} 年 ${month} 月复盘记录`}>
            {WEEK.map((label) => <span key={label} className="rcal-week" aria-hidden="true">{label}</span>)}
            {cells.map((date, index) => {
              if (!date) return <span key={`pad-${index}`} className="rcal-pad" aria-hidden="true" />
              const item = days.get(date)
              const future = date > today
              const state = item?.state
              return (
                <button key={date} type="button" role="gridcell" className="rcal-cell"
                  data-date={date} data-state={state} data-has-reflection={item ? 'true' : undefined}
                  data-selected={selected === date ? 'true' : undefined}
                  disabled={future} aria-label={`${date}${state ? ' · ' + STATE_LABEL[state] : ' · 暂无记录'}`}
                  onClick={() => setSelected(date)}>
                  <span className="rcal-day">{Number(date.slice(8, 10))}</span>
                  {state && <span className="rcal-mark" aria-hidden="true">{STATE_SHORT[state]}</span>}
                </button>
              )
            })}
          </div>
          {selected && (
            <div className="rcal-detail" data-reflection-detail={selected}>
              <strong>{selected} · {selectedRef ? STATE_LABEL[selectedRef.state] : '暂无记录'}</strong>
              <p>{selectedRef?.text || (selected > today ? '未来日期不可记录' : '这一天还没有写下一句话复盘。')}</p>
            </div>
          )}
        </>
      )}
    </section>
  )
}
