import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, CalendarDays, CheckCircle2, ChevronLeft, ChevronRight, RotateCw } from 'lucide-react'
import { ApiError } from '../../api'
import {
  fetchReviewCalendar,
  type CalendarDay, type CalendarItem, type CalendarMonth,
  type CalendarRange, type CalendarStatus, type ReviewCalendarData,
} from '../../api/v3_review_calendar'
import { RubberSegment } from '../../components/RubberSegment'
import { BrandLoader } from '../../components/BrandLoader'
import { cx } from '../../lib/format'
import { useApp } from '../../state/app'
import '../../styles/review-calendar.css'

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']
const RANGE_ITEMS = [
  { value: 'day', label: '日' }, { value: 'week', label: '周' },
  { value: 'month', label: '月' }, { value: 'year', label: '年' },
]
const STATUS_TEXT: Record<CalendarStatus, string> = { overdue: '逾期', due: '到期', upcoming: '计划', done: '已完成' }
const pad = (value: number) => String(value).padStart(2, '0')
const iso = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
const parseIso = (value: string) => {
  const [year, month, day] = value.split('-').map(Number)
  return new Date(year, month - 1, day)
}
const todayIso = () => iso(new Date())
const addDays = (value: string, amount: number) => {
  const date = parseIso(value)
  date.setDate(date.getDate() + amount)
  return iso(date)
}
const addMonths = (value: string, amount: number) => {
  const date = parseIso(value)
  const day = date.getDate()
  date.setDate(1)
  date.setMonth(date.getMonth() + amount)
  const last = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()
  date.setDate(Math.min(day, last))
  return iso(date)
}
const addYears = (value: string, amount: number) => {
  const date = parseIso(value)
  const day = date.getDate()
  date.setDate(1)
  date.setFullYear(date.getFullYear() + amount)
  const last = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()
  date.setDate(Math.min(day, last))
  return iso(date)
}
const weekdayOf = (value: string) => (parseIso(value).getDay() + 6) % 7
const weekStart = (value: string) => addDays(value, -weekdayOf(value))
const monthNum = (value: string) => Number(value.slice(5, 7))
const dayNum = (value: string) => Number(value.slice(8, 10))
const formatLong = (value: string) => {
  const date = parseIso(value)
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}
const clockLabel = (value?: string | null) => {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}
const scheduleLabel = (value?: string | null) => {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getMonth() + 1}月${date.getDate()}日 ${clockLabel(value)}`
}

function rangeTitle(range: CalendarRange, anchor: string): string {
  const year = Number(anchor.slice(0, 4))
  if (range === 'day') return formatLong(anchor)
  if (range === 'week') {
    const start = weekStart(anchor)
    const end = addDays(start, 6)
    if (start.slice(0, 4) === end.slice(0, 4)) {
      if (start.slice(0, 7) === end.slice(0, 7)) {
        return `${year}年${monthNum(start)}月${dayNum(start)}日 – ${dayNum(end)}日`
      }
      return `${year}年${monthNum(start)}月${dayNum(start)}日 – ${monthNum(end)}月${dayNum(end)}日`
    }
    return `${formatLong(start)} – ${formatLong(end)}`
  }
  if (range === 'month') return `${year}年${monthNum(anchor)}月`
  return `${year}年`
}

export interface ReviewCalendarProps {
  onStartReview?: () => void
}

export function ReviewCalendar({ onStartReview }: ReviewCalendarProps) {
  const { version, me } = useApp()
  const userId = me?.user_id ?? ''
  const [range, setRange] = useState<CalendarRange>('month')
  const [anchor, setAnchor] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [data, setData] = useState<ReviewCalendarData | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [tick, setTick] = useState(0)
  const previousUser = useRef(userId)

  useEffect(() => {
    if (previousUser.current === userId) return
    previousUser.current = userId
    setRange('month')
    setAnchor(null)
    setSelected(null)
    setData(undefined)
    setError(null)
  }, [userId])

  useEffect(() => {
    if (!userId) return
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    setData((prev) => {
      if (!prev || prev.range !== range) return undefined
      if (anchor !== null) return prev.anchor === anchor ? prev : undefined
      return prev.anchor === prev.today ? prev : undefined
    })
    fetchReviewCalendar({ range, anchor: anchor ?? undefined }, controller.signal).then(
      (out) => {
        if (controller.signal.aborted) return
        setData(out)
        setLoading(false)
      },
      (err) => {
        if (controller.signal.aborted || (err as { name?: string } | null)?.name === 'AbortError') return
        setError(err)
        setLoading(false)
      },
    )
    return () => controller.abort()
  }, [range, anchor, version, userId, tick])

  useEffect(() => { setSelected(null) }, [range, anchor, userId])

  const view = data && data.range === range && data.anchor === (anchor ?? data.today) ? data : undefined
  const today = view?.today ?? todayIso()
  const effectiveAnchor = anchor ?? view?.anchor ?? today
  const effectiveSelected = selected ?? effectiveAnchor
  const dayMap = useMemo(() => {
    const map = new Map<string, CalendarDay>()
    for (const day of view?.days ?? []) map.set(day.date, day)
    return map
  }, [view])
  const monthMap = useMemo(() => {
    const map = new Map<number, CalendarMonth>()
    for (const month of view?.months ?? []) map.set(month.month, month)
    return map
  }, [view])

  const shift = (direction: number) => {
    if (range === 'day') setAnchor(addDays(effectiveAnchor, direction))
    else if (range === 'week') setAnchor(addDays(effectiveAnchor, direction * 7))
    else if (range === 'month') setAnchor(addMonths(effectiveAnchor, direction))
    else setAnchor(addYears(effectiveAnchor, direction))
  }

  const goToday = () => { setAnchor(null); setSelected(null) }
  const changeRange = (next: CalendarRange) => { if (next !== range) setRange(next) }

  const jumpToReview = () => {
    const card = document.querySelector<HTMLElement>('.rv-card')
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' })
      card.querySelector<HTMLButtonElement>('.rv-reveal, .rate:not(:disabled)')?.focus({ preventScroll: true })
    } else {
      document.querySelector<HTMLElement>('.review-wrap')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
    onStartReview?.()
  }

  const openMonth = (month: number) => {
    const year = Number(effectiveAnchor.slice(0, 4))
    const prefix = `${year}-${pad(month)}-`
    const active = (view?.days ?? [])
      .filter((day) => day.date.startsWith(prefix) && (day.due > 0 || day.done > 0))
      .map((day) => day.date)
      .sort()
    const pick = today.startsWith(prefix) && (active.includes(today) || !active.length)
      ? today
      : active[0] ?? `${prefix}01`
    setRange('month')
    setAnchor(pick)
    setSelected(null)
  }

  const summary = view?.summary
  const title = rangeTitle(range, effectiveAnchor)

  return (
    <section
      className="review-calendar" aria-label="复习日历" data-range={range}
      data-anchor={effectiveAnchor} data-today={today} data-tz={view?.tz}
      aria-busy={loading || undefined}
    >
      <header className="rc-toolbar">
        <div className="rc-toolbar-left">
          <div className="rc-title-row">
            <span className="rc-title-icon" aria-hidden="true"><CalendarDays size={16} strokeWidth={1.8} /></span>
            <h2 className="rc-title">复习日历</h2>
            <span className="rc-range-label mono" data-range-label>{title}</span>
          </div>
          <div className="rc-nav" role="group" aria-label="日历翻页">
            <button type="button" className="rc-nav-btn" aria-label="上一页" onClick={() => shift(-1)}>
              <ChevronLeft size={15} strokeWidth={2} />
            </button>
            <button type="button" className="rc-nav-btn rc-today-btn" onClick={goToday}>今天</button>
            <button type="button" className="rc-nav-btn" aria-label="下一页" onClick={() => shift(1)}>
              <ChevronRight size={15} strokeWidth={2} />
            </button>
          </div>
        </div>
        <RubberSegment
          className="rc-segment" aria-label="时间粒度" items={RANGE_ITEMS} value={range}
          onChange={(next) => changeRange(next as CalendarRange)} size="sm" equalSlots
          stretch={0.42} squash={0.26} speed={1.1} glide={0.18} draggable
        />
      </header>

      <div className="rc-summary" aria-label="复习统计">
        <div className="rc-stat" data-stat="due"><span>待复习</span><b className="mono">{summary ? summary.due : '—'}</b></div>
        <div className="rc-stat" data-stat="done"><span>已复习</span><b className="mono">{summary ? summary.done : '—'}</b></div>
        <div className="rc-stat" data-stat="overdue">
          <span>逾期</span>
          <b className={cx('mono', summary && summary.overdue > 0 && 'is-overdue')}>{summary ? summary.overdue : '—'}</b>
        </div>
        <div className="rc-stat" data-stat="scheduled"><span>区间排期</span><b className="mono">{summary ? summary.scheduled : '—'}</b></div>
      </div>

      {!view && error != null ? (
        <div className="rc-error" role="status">
          <span>
            {error instanceof ApiError && error.code === 'live_required'
              ? '需要连接学习服务后查看复习日历。' : '复习日历暂时无法加载。'}
          </span>
          <button type="button" className="rc-retry" onClick={() => setTick((value) => value + 1)}>
            <RotateCw size={13} strokeWidth={1.8} />重试
          </button>
        </div>
      ) : !view ? (
        <div className="rc-skeleton" aria-label="加载复习日历">
          <BrandLoader variant="panel" label="正在加载复习日历…" />
        </div>
      ) : (
        <div className={cx('rc-body', loading && 'is-refreshing')}>
          {range === 'day' && <DayDetail date={effectiveAnchor} day={dayMap.get(effectiveAnchor)} today={today} onStartReview={jumpToReview} />}
          {range === 'week' && (
            <WeekView
              start={weekStart(effectiveAnchor)} dayMap={dayMap} today={today} selected={effectiveSelected}
              onSelect={setSelected} onStartReview={jumpToReview}
            />
          )}
          {range === 'month' && (
            <MonthView
              anchor={effectiveAnchor} dayMap={dayMap} today={today} selected={effectiveSelected}
              onSelect={setSelected} onStartReview={jumpToReview}
            />
          )}
          {range === 'year' && (
            <YearView anchor={effectiveAnchor} dayMap={dayMap} monthMap={monthMap} today={today} onMonth={openMonth} />
          )}
          <p className="rc-foot">按 {view.tz} 本地日期聚合 · 排期由 FSRS-6 计算</p>
        </div>
      )}
    </section>
  )
}

function DayDetail({
  date, day, today, onStartReview,
}: {
  date: string
  day: CalendarDay | undefined
  today: string
  onStartReview: () => void
}) {
  const items = day?.items ?? []
  const isToday = date === today
  const due = day?.due ?? 0
  const done = day?.done ?? 0
  const overdue = day?.overdue ?? 0
  return (
    <section className="rc-detail" data-selected-date={date} aria-label={`${formatLong(date)} 复习明细`}>
      <header className="rc-detail-head">
        <div className="rc-detail-title">
          <h3>
            {formatLong(date)}
            <span className="rc-weekday">周{WEEKDAYS[weekdayOf(date)]}</span>
            {isToday && <span className="rc-today-tag">今天</span>}
          </h3>
          <p className="rc-detail-counts">
            待复习 <b>{due}</b> · 已复习 <b>{done}</b>
            {overdue > 0 && <>{' '}· 逾期 <b className="is-overdue">{overdue}</b></>}
          </p>
        </div>
        {isToday && due > 0 && (
          <button type="button" className="rc-start-review" onClick={onStartReview}>
            <ArrowUp size={13} strokeWidth={2} />去开始复习
          </button>
        )}
      </header>
      {items.length ? (
        <ul className="rc-items">
          {items.map((item, index) => (
            <CalendarItemRow
              key={`${item.node_id}-${item.status}-${item.reviewed_at ?? item.next_review_at ?? ''}-${index}`}
              item={item}
            />
          ))}
        </ul>
      ) : (
        <p className="rc-empty-line">{isToday ? '今天没有待复习或已完成的卡片。' : '这一天没有复习安排。'}</p>
      )}
    </section>
  )
}

function CalendarItemRow({ item }: { item: CalendarItem }) {
  const when = item.status === 'done'
    ? [clockLabel(item.reviewed_at), item.rating ? `评分 ${item.rating}` : ''].filter(Boolean).join(' · ')
    : item.status === 'overdue' ? '已逾期'
      : item.status === 'due' ? '今日到期' : scheduleLabel(item.next_review_at)
  return (
    <li className={`rc-item is-${item.status}`} data-node-id={item.node_id} data-status={item.status}>
      <span className={`rc-badge is-${item.status}`}>
        {item.status === 'done' && <CheckCircle2 size={11} strokeWidth={2.2} />}
        {STATUS_TEXT[item.status]}
      </span>
      <div className="rc-item-main">
        <div className="rc-item-concept">{item.concept}</div>
        {item.snippet && <div className="rc-item-snippet">{item.snippet}</div>}
      </div>
      <div className="rc-item-meta">
        <span className="mono">{item.stability != null ? `S ${item.stability.toFixed(1)} 天` : '新卡片'}</span>
        {when && <span className="rc-item-when">{when}</span>}
      </div>
    </li>
  )
}

function WeekView({
  start, dayMap, today, selected, onSelect, onStartReview,
}: {
  start: string
  dayMap: Map<string, CalendarDay>
  today: string
  selected: string
  onSelect: (date: string) => void
  onStartReview: () => void
}) {
  const dates = Array.from({ length: 7 }, (_, index) => addDays(start, index))
  return (
    <div className="rc-view rc-week-view">
      <div className="rc-week-grid" role="group" aria-label="周复习排期">
        {dates.map((date) => {
          const info = dayMap.get(date)
          const due = info?.due ?? 0
          const done = info?.done ?? 0
          const previews = (info?.items ?? []).slice(0, 3)
          const isToday = date === today
          return (
            <button
              key={date} type="button"
              className={cx('rc-week-col', isToday && 'is-today', date === selected && 'is-selected', !due && !done && 'is-quiet')}
              data-date={date} data-due={due} data-done={done} aria-pressed={date === selected}
              aria-label={`${formatLong(date)}，待复习 ${due}，已复习 ${done}`}
              onClick={() => onSelect(date)}
            >
              <span className="rc-week-day">周{WEEKDAYS[weekdayOf(date)]}</span>
              <span className={cx('rc-week-date', isToday && 'is-today-circle')}>
                <b className="mono">{dayNum(date)}</b>
                <small>{monthNum(date)}月</small>
              </span>
              <span className="rc-week-counts">
                <span className={cx('rc-mini-count is-due', due === 0 && 'is-zero')}>待 {due}</span>
                <span className={cx('rc-mini-count is-done', done === 0 && 'is-zero')}>复 {done}</span>
              </span>
              <span className="rc-week-preview">
                {previews.length ? previews.map((item, index) => (
                  <span key={`${item.node_id}-${item.status}-${index}`} className={`rc-preview-line is-${item.status}`}>
                    {item.concept}
                  </span>
                )) : <span className="rc-preview-empty">无排期</span>}
              </span>
            </button>
          )
        })}
      </div>
      <DayDetail date={selected} day={dayMap.get(selected)} today={today} onStartReview={onStartReview} />
    </div>
  )
}

function MonthView({
  anchor, dayMap, today, selected, onSelect, onStartReview,
}: {
  anchor: string
  dayMap: Map<string, CalendarDay>
  today: string
  selected: string
  onSelect: (date: string) => void
  onStartReview: () => void
}) {
  const year = Number(anchor.slice(0, 4))
  const month = monthNum(anchor)
  const first = `${year}-${pad(month)}-01`
  const leading = weekdayOf(first)
  const totalDays = new Date(year, month, 0).getDate()
  const cells = Math.ceil((leading + totalDays) / 7) * 7
  const gridStart = addDays(first, -leading)
  const dates = Array.from({ length: cells }, (_, index) => addDays(gridStart, index))
  return (
    <div className="rc-view rc-month-view">
      <div className="rc-month-head" aria-hidden="true">
        {WEEKDAYS.map((label) => <span key={label}>周{label}</span>)}
      </div>
      <div className="rc-month-grid" role="group" aria-label={`${year}年${month}月`}>
        {dates.map((date) => {
          const inMonth = date.slice(0, 7) === `${year}-${pad(month)}`
          if (!inMonth) {
            return (
              <div key={date} className="rc-day-cell is-outside" aria-hidden="true">
                <span className="rc-day-num mono">{dayNum(date)}</span>
              </div>
            )
          }
          const info = dayMap.get(date)
          const due = info?.due ?? 0
          const done = info?.done ?? 0
          const overdue = info?.overdue ?? 0
          return (
            <button
              key={date} type="button"
              className={cx('rc-day-cell', date === today && 'is-today', date === selected && 'is-selected', (due > 0 || done > 0) && 'has-activity')}
              data-date={date} data-due={due} data-done={done} data-overdue={overdue}
              aria-pressed={date === selected}
              aria-label={`${formatLong(date)}，待复习 ${due}，已复习 ${done}`}
              onClick={() => onSelect(date)}
            >
              <span className="rc-day-num mono">{dayNum(date)}</span>
              <span className="rc-day-marks">
                {due > 0 && (
                  <span className={cx('rc-mark is-due', overdue > 0 && 'is-overdue')}>
                    <i className="rc-dot" />{due}
                  </span>
                )}
                {done > 0 && (
                  <span className="rc-mark is-done"><CheckCircle2 size={11} strokeWidth={2.2} />{done}</span>
                )}
              </span>
            </button>
          )
        })}
      </div>
      <DayDetail date={selected} day={dayMap.get(selected)} today={today} onStartReview={onStartReview} />
    </div>
  )
}

function YearView({
  anchor, dayMap, monthMap, today, onMonth,
}: {
  anchor: string
  dayMap: Map<string, CalendarDay>
  monthMap: Map<number, CalendarMonth>
  today: string
  onMonth: (month: number) => void
}) {
  const year = Number(anchor.slice(0, 4))
  return (
    <div className="rc-view rc-year-view">
      <div className="rc-year-grid">
        {Array.from({ length: 12 }, (_, index) => index + 1).map((month) => {
          const first = `${year}-${pad(month)}-01`
          const leading = weekdayOf(first)
          const totalDays = new Date(year, month, 0).getDate()
          const cells = Math.ceil((leading + totalDays) / 7) * 7
          const gridStart = addDays(first, -leading)
          const aggregate = monthMap.get(month) ?? { month, due: 0, done: 0, scheduled: 0 }
          const isCurrent = today.startsWith(`${year}-${pad(month)}-`)
          const hasActivity = aggregate.scheduled > 0 || aggregate.done > 0
          return (
            <button
              key={month} type="button" className={cx('rc-month-card', isCurrent && 'is-current')}
              data-month={month} onClick={() => onMonth(month)}
              aria-label={`${year}年${month}月，排期 ${aggregate.scheduled}，待复习 ${aggregate.due}，已复习 ${aggregate.done}`}
            >
              <span className="rc-month-card-head">
                <b>{month}月</b>
                <span className={cx('rc-month-card-stats', !hasActivity && 'is-quiet')}>
                  {hasActivity ? `待 ${aggregate.due} · 复 ${aggregate.done}` : '无排期'}
                </span>
              </span>
              <span className="rc-mini-weekdays" aria-hidden="true">
                {WEEKDAYS.map((label) => <i key={label}>{label}</i>)}
              </span>
              <span className="rc-mini-grid">
                {Array.from({ length: cells }, (_, index) => {
                  const date = addDays(gridStart, index)
                  if (date.slice(0, 7) !== `${year}-${pad(month)}`) {
                    return <span key={date} className="rc-mini-day is-outside" aria-hidden="true" />
                  }
                  const info = dayMap.get(date)
                  const due = info?.due ?? 0
                  const done = info?.done ?? 0
                  const load = due + done
                  const level = load === 0 ? 0 : load === 1 ? 1 : load <= 3 ? 2 : load <= 5 ? 3 : 4
                  return (
                    <span
                      key={date} className={cx('rc-mini-day', `is-heat-${level}`, date === today && 'is-today')}
                      data-date={date} data-due={due} data-done={done} data-load={load}
                      title={`${formatLong(date)} · 待复习 ${due} · 已复习 ${done}`}
                    >
                      {dayNum(date)}
                    </span>
                  )
                })}
              </span>
            </button>
          )
        })}
      </div>
      <p className="rc-year-hint">点击任意月份切换到月历视图；颜色越深表示当天复习负荷越高。</p>
    </div>
  )
}
