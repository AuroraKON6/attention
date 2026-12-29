import { ApiError, createTransport } from './http'
import { apiMode } from './index'

export type CalendarRange = 'day' | 'week' | 'month' | 'year'
export type CalendarStatus = 'overdue' | 'due' | 'upcoming' | 'done'

export interface CalendarItem {
  node_id: string
  concept: string
  snippet: string
  status: CalendarStatus
  stability: number | null
  next_review_at: string | null
  reviewed_at?: string | null
  rating?: number | null
  mode?: string | null
}

export interface CalendarDay {
  date: string
  due: number
  overdue: number
  done: number
  items?: CalendarItem[]
}

export interface CalendarMonth {
  month: number
  due: number
  done: number
  scheduled: number
}

export interface CalendarSummary {
  due: number
  overdue: number
  done: number
  scheduled: number
}

export interface ReviewCalendarData {
  range: CalendarRange
  anchor: string
  today: string
  start: string
  end: string
  tz: string
  summary: CalendarSummary
  days: CalendarDay[]
  months?: CalendarMonth[]
}

export interface ReviewCalendarQuery {
  range: CalendarRange
  anchor?: string
  tz?: string
}

const base = import.meta.env.VITE_LUMINA_API_BASE ?? (import.meta.env.PROD ? '' : '/api')
const user = new URLSearchParams(location.search).get('user') ?? import.meta.env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)

/** Tenant-scoped FSRS-6 review calendar for the signed-in/header user. */
export function fetchReviewCalendar(query: ReviewCalendarQuery, signal?: AbortSignal): Promise<ReviewCalendarData> {
  if (apiMode !== 'live') return Promise.reject(new ApiError(503, 'live_required'))
  return transport.call<ReviewCalendarData>(
    'GET',
    '/reviews/calendar',
    undefined,
    { range: query.range, anchor: query.anchor, tz: query.tz },
    signal,
  )
}
