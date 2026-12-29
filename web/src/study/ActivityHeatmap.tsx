/* Original Attention yearly activity heatmap — MIT licensed, authored for this project. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { reflectionApi, study, type ActivityDay, type Reflection, type ReflectionState, type StudyActivity } from '../api/v3_study'
import { BrandLoader } from '../components/BrandLoader'

const MIN_YEAR = 2020
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']
const ROW_LABELS: Record<number, string> = { 0: '一', 2: '三', 4: '五' }
const DAY_MS = 86_400_000

interface Props {
  userId: string
  tz?: string
  /** Day-derived signature so focus/check-in/record changes refresh the chart. */
  signature?: string
  refreshKey?: number
  reflectionEnabled?: boolean
}

interface TipState {
  date: string
  rect: { left: number; right: number; top: number; bottom: number }
}

function yearInZone(tz?: string) {
  try {
    const formatted = new Intl.DateTimeFormat('en-US', { timeZone: tz || 'Asia/Shanghai', year: 'numeric' })
      .format(new Date())
    const year = Number(formatted)
    return Number.isFinite(year) ? year : new Date().getFullYear()
  } catch {
    return new Date().getFullYear()
  }
}

function utcDate(iso: string) {
  const [year, month, day] = iso.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day))
}

function isoDate(moment: Date) {
  return moment.toISOString().slice(0, 10)
}

function dateLabel(iso: string) {
  const moment = utcDate(iso)
  return `${moment.getUTCFullYear()}年${moment.getUTCMonth() + 1}月${moment.getUTCDate()}日 周${WEEKDAYS[moment.getUTCDay()]}`
}

function calendarFor(year: number) {
  const jan1 = Date.UTC(year, 0, 1)
  const totalDays = Math.round((Date.UTC(year + 1, 0, 1) - jan1) / DAY_MS)
  const firstMonday = (new Date(jan1).getUTCDay() + 6) % 7
  const weeks = Math.ceil((firstMonday + totalDays) / 7)
  const cells: { date: string; col: number; row: number }[] = []
  for (let i = 0; i < totalDays; i += 1) {
    const slot = firstMonday + i
    cells.push({ date: isoDate(new Date(jan1 + i * DAY_MS)), col: Math.floor(slot / 7), row: slot % 7 })
  }
  const months: { label: string; col: number }[] = []
  for (let month = 0; month < 12; month += 1) {
    const offset = Math.round((Date.UTC(year, month, 1) - jan1) / DAY_MS)
    months.push({ label: `${month + 1}月`, col: Math.floor((firstMonday + offset) / 7) })
  }
  const pads: { col: number; row: number }[] = []
  for (let slot = 0; slot < firstMonday; slot += 1) pads.push({ col: 0, row: slot })
  for (let slot = firstMonday + totalDays; slot < weeks * 7; slot += 1) {
    pads.push({ col: Math.floor(slot / 7), row: slot % 7 })
  }
  return { weeks, cells, months, pads }
}

const REFLECTION_LABEL: Record<ReflectionState, string> = {
  great: '很棒', steady: '平稳', calm: '平静', tired: '疲惫', stressed: '压力',
}

function breakdown(day?: ActivityDay) {
  if (!day) return []
  const rows: string[] = []
  if (day.focus_min > 0) rows.push(`专注 ${day.focus_min} 分钟`)
  if (day.reviews > 0) rows.push(`复习 ${day.reviews} 次`)
  if (day.notes > 0) rows.push(`笔记 ${day.notes} 篇`)
  if (day.annotations > 0) rows.push(`标注 ${day.annotations} 条`)
  if (day.checked_in) rows.push('已完成打卡')
  return rows
}

export default function ActivityHeatmap({ userId, tz, signature, refreshKey, reflectionEnabled = false }: Props) {
  const [year, setYear] = useState(() => yearInZone(tz))
  const [data, setData] = useState<StudyActivity>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [reflections, setReflections] = useState<Map<string, Reflection>>(() => new Map())
  const [tip, setTip] = useState<TipState>()
  const [pos, setPos] = useState<{ left: number; top: number; placement: 'top' | 'bottom' }>()
  const tipRef = useRef<HTMLDivElement>(null)
  const previousUser = useRef(userId)

  useEffect(() => {
    if (previousUser.current === userId) return
    previousUser.current = userId
    setData(undefined)
    setTip(undefined)
  }, [userId])

  useEffect(() => {
    if (!userId) return
    const controller = new AbortController()
    setLoading(true)
    setError('')
    study.activity(year, tz, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return
        setData(next)
        setLoading(false)
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || (reason as Error)?.name === 'AbortError') return
        setError('暂时无法读取学习热力图，请稍后重试。')
        setLoading(false)
      })
    return () => controller.abort()
  }, [userId, tz, year, signature, refreshKey, reload])

  useEffect(() => {
    if (!userId || !reflectionEnabled) {
      setReflections(new Map())
      return
    }
    const controller = new AbortController()
    reflectionApi.list(`${year}-01-01`, `${year}-12-31`, tz, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return
        setReflections(new Map(next.days.map((item) => [item.local_day, item])))
      })
      .catch(() => { if (!controller.signal.aborted) setReflections(new Map()) })
    return () => controller.abort()
  }, [userId, tz, year, signature, refreshKey, reflectionEnabled])

  useEffect(() => {
    if (!tip) return
    const date = tip.date
    const hide = (event: Event) => {
      if (event.type === 'scroll' && typeof document !== 'undefined') {
        const active = document.activeElement
        if (active instanceof HTMLElement && active.classList.contains('hm-cell') &&
            active.dataset.date === date && active.dataset.active === 'true') {
          const rect = active.getBoundingClientRect()
          setTip((prev) => prev && prev.date === date ? {
            date, rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
          } : prev)
          return
        }
      }
      setTip(undefined)
    }
    window.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    return () => {
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
    }
  }, [tip?.date])

  const view = data?.year === year ? data : undefined
  const days = useMemo(() => new Map((view?.days ?? []).map((day) => [day.date, day])), [view])
  const calendar = useMemo(() => calendarFor(year), [year])
  const tipDay = tip ? days.get(tip.date) : undefined
  const tipRows = breakdown(tipDay)
  const tipReflection = tip ? reflections.get(tip.date) : undefined

  useLayoutEffect(() => {
    if (!tip || !tipRef.current) {
      setPos(undefined)
      return
    }
    const box = tipRef.current.getBoundingClientRect()
    const margin = 8
    let left = tip.rect.left + (tip.rect.right - tip.rect.left) / 2 - box.width / 2
    left = Math.max(margin, Math.min(left, window.innerWidth - box.width - margin))
    let top = tip.rect.top - box.height - 10
    let placement: 'top' | 'bottom' = 'top'
    if (top < margin) {
      top = tip.rect.bottom + 10
      placement = 'bottom'
    }
    if (top + box.height > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - box.height - margin)
    }
    setPos({ left: Math.round(left), top: Math.round(top), placement })
  }, [tip, view])

  const maxYear = view ? Number(view.today.slice(0, 4)) : yearInZone(tz)
  const openTip = (element: HTMLElement, date: string) => {
    const rect = element.getBoundingClientRect()
    setTip({
      date,
      rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
    })
  }
  const closeTip = () => setTip(undefined)
  const changeYear = (next: number) => {
    if (next < MIN_YEAR || next > maxYear) return
    closeTip()
    setYear(next)
  }
  const ready = Boolean(view)

  return <section className="activity-heatmap" data-ready={ready ? 'true' : undefined} data-year={view?.year ?? year}
    aria-label="年度学习热力图">
    <div className="hm-head">
      <div className="hm-summary">
        <h2 className="hm-title"><CalendarDays size={18}/>年度学习热力图</h2>
        <div className="hm-total">
          <strong className="hm-total-number" data-testid="heatmap-total">{view ? view.total : '—'}</strong>
          <span className="hm-total-unit">次学习活动</span>
        </div>
        {view && view.total === 0 && <p className="hm-hint">完成专注、复习或写下笔记后，这里会逐日点亮你的学习轨迹</p>}
        <div className="hm-pills">
          <span className="hm-pill" data-pill="active">活跃 <b>{view ? view.active_days : '—'}</b> 天</span>
          <span className="hm-pill" data-pill="focus">累计专注 <b>{view ? view.focus_minutes : '—'}</b> 分钟</span>
          <span className="hm-pill" data-pill="streak">当前连续 <b>{view ? view.current_streak : '—'}</b> 天</span>
        </div>
      </div>
      <div className="hm-controls">
        <div className="hm-year" role="group" aria-label="切换年份">
          <button type="button" aria-label="上一年" disabled={year <= MIN_YEAR} onClick={() => changeYear(year - 1)}>
            <ChevronLeft size={16}/>
          </button>
          <strong data-testid="heatmap-year">{year}</strong>
          <button type="button" aria-label="下一年" disabled={year >= maxYear} onClick={() => changeYear(year + 1)}>
            <ChevronRight size={16}/>
          </button>
        </div>
        <div className="hm-legend" aria-label="活动强度图例">
          <span>少</span>
          {[0, 1, 2, 3, 4].map((level) => <i key={level} className="hm-legend-cell" data-level={level}/>)}
          <span>多</span>
        </div>
      </div>
    </div>
    {error && <p className="hm-error" role="alert">{error}
      <button type="button" onClick={() => setReload((n) => n + 1)}>重试</button>
    </p>}
    {!view && loading && <div className="hm-loading"><BrandLoader variant="panel" label="正在读取年度学习热力图…" /></div>}
    {view && <div className="hm-scroll" data-testid="heatmap-scroll">
      <div className="hm-calendar" role="grid" aria-label={`${year} 年每日学习活动`}
        style={{ '--hm-weeks': calendar.weeks } as CSSProperties}>
        <div className="hm-months" aria-hidden="true">
          {calendar.months.map((month) => <span key={month.label} style={{ gridColumn: month.col + 2 }}>{month.label}</span>)}
        </div>
        <div className="hm-weekdays" aria-hidden="true">
          {[0, 2, 4].map((row) => <span key={row} style={{ gridRow: row + 2 }}>{ROW_LABELS[row]}</span>)}
        </div>
        {calendar.pads.map((pad) => <span key={`pad-${pad.col}-${pad.row}`} className="hm-pad" aria-hidden="true"
          style={{ gridColumn: pad.col + 2, gridRow: pad.row + 2 }}/>)}
        {calendar.cells.map(({ date, col, row }) => {
          const day = days.get(date)
          const count = day?.count ?? 0
          const level = day?.level ?? 0
          const today = view.today === date
          const active = tip?.date === date
          return <button key={date} type="button" role="gridcell" className="hm-cell"
            data-date={date} data-level={level} data-count={count}
            data-today={today ? 'true' : undefined} data-active={active ? 'true' : undefined}
            style={{ gridColumn: col + 2, gridRow: row + 2 }}
            aria-label={`${dateLabel(date)}，${count > 0 ? `${count} 次学习活动` : '暂无学习记录'}`}
            onMouseEnter={(event) => openTip(event.currentTarget, date)}
            onMouseLeave={closeTip}
            onFocus={(event) => openTip(event.currentTarget, date)}
            onBlur={closeTip}/>
        })}
      </div>
    </div>}
    {tip && createPortal(
      <div ref={tipRef} className="hm-tooltip" role="tooltip" data-testid="heatmap-tooltip"
        data-placement={pos?.placement} data-ready={pos ? 'true' : undefined}
        style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999 }}>
        <div className="hm-tooltip-date">{dateLabel(tip.date)}</div>
        <div className="hm-tooltip-total">{tipDay ? `${tipDay.count} 次学习活动` : '暂无学习记录'}</div>
        {tipRows.length > 0 && <ul className="hm-tooltip-list">
          {tipRows.map((row) => <li key={row}>{row}</li>)}
        </ul>}
        {tipReflection && (
          <div className="hm-tooltip-reflection" data-heatmap-reflection>
            <strong>{REFLECTION_LABEL[tipReflection.state]}</strong>
            <span>{tipReflection.text}</span>
          </div>
        )}
      </div>, document.body)}
  </section>
}
