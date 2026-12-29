import type { Health, Rating } from '../api/types'

// FSRS-6 defaults, identical to docs/BACKEND_CONTRACT.md §3. Used only to preview
// the outcome of each rating button; the server remains the source of truth.
const w = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629,
  1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
]
const d = -w[20]
const F = 0.9 ** (1 / d) - 1
const DAY = 86_400_000

const D0 = (g: number) => w[4] + 1 - Math.exp(w[5] * (g - 1))
const clip = (x: number) => Math.min(10, Math.max(1, x))

export interface CardState {
  stability: number | null
  difficulty: number | null
  last_review_at: string | null
}

export function retrievability(state: CardState, now = Date.now()): number {
  if (state.stability == null || !state.last_review_at) return 0
  const t = Math.max(0, Math.floor((now - Date.parse(state.last_review_at)) / DAY))
  return (1 + (F * t) / state.stability) ** d
}

export interface Scheduled {
  stability: number
  difficulty: number
  days: number
  next_review_at: string
}

export function schedule(state: CardState, g: Rating, now = Date.now()): Scheduled {
  let S: number
  let D: number
  if (state.stability == null || state.difficulty == null || !state.last_review_at) {
    S = w[g - 1]
    D = clip(D0(g))
  } else {
    const s = state.stability
    const dd = state.difficulty
    const t = Math.max(0, Math.floor((now - Date.parse(state.last_review_at)) / DAY))
    const R = (1 + (F * t) / s) ** d
    D = clip(w[7] * D0(4) + (1 - w[7]) * (dd - (w[6] * (g - 3) * (10 - dd)) / 9))
    if (t === 0) {
      const k = Math.exp(w[17] * (g - 3 + w[18])) * s ** -w[19]
      S = s * (g === 1 ? k : Math.max(1, k))
    } else if (g === 1) {
      S = Math.min(
        w[11] * dd ** -w[12] * ((s + 1) ** w[13] - 1) * Math.exp(w[14] * (1 - R)),
        s / Math.exp(w[17] * w[18]),
      )
    } else {
      const b = ({ 2: w[15], 3: 1, 4: w[16] } as Record<number, number>)[g]
      S = s * (1 + Math.exp(w[8]) * (11 - dd) * s ** -w[9] * Math.expm1(w[10] * (1 - R)) * b)
    }
  }
  S = Math.max(0.001, S)
  const days = Math.min(36500, Math.max(1, Math.round((S / F) * (0.9 ** (1 / d) - 1))))
  return { stability: S, difficulty: D, days, next_review_at: new Date(now + days * DAY).toISOString() }
}

export function healthOf(lastRating: number | null, R: number): Health {
  if (lastRating == null || lastRating === 1 || R < 0.7) return 'blindspot'
  if (lastRating >= 3 && R >= 0.9) return 'solid'
  return 'fading'
}

export const RATING_LABEL: Record<Rating, string> = { 1: '忘了', 2: '模糊', 3: '记牢', 4: '简单' }
