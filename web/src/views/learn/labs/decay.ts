import type { Rating } from '../../../api/types'
import { retrievability, schedule, type CardState } from '../../../lib/fsrs.ts'

const DAY = 86_400_000
export const HORIZON = 30
export const RATINGS: Rating[] = [1, 2, 3, 4]

function retention(state: CardState, now: number) {
  return Array.from({ length: HORIZON + 1 }, (_, day) => retrievability(state, now + day * DAY))
}

export function decayCurves(state: CardState, now: number) {
  return RATINGS.map((rating) => {
    const next = schedule(state, rating, now)
    const reviewed = { ...next, last_review_at: new Date(now).toISOString() }
    return { rating, days: next.days, points: retention(reviewed, now) }
  })
}

// Illustrative lower-bound state. Two successful due reviews precede the
// interactive third rating. Compare the same horizon after each review.
export function relearningExample() {
  let now = 0
  let state = { stability: 0.001, difficulty: 5, last_review_at: new Date(now).toISOString() }
  const baseline = retention(state, now)
  now += DAY
  for (let i = 0; i < 2; i++) {
    const next = schedule(state, 3, now)
    state = { ...next, last_review_at: new Date(now).toISOString() }
    now += next.days * DAY
  }
  return { baseline, state, now }
}
