"""Pure FSRS-6 state transitions, retrieval and note health (no I/O)."""

from __future__ import annotations

import math
from datetime import datetime, timedelta

W = (
    0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001,
    1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014,
    1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
)
DECAY = -W[20]
FACTOR = 0.9 ** (1.0 / DECAY) - 1.0


def clip(value: float) -> float:
    return min(10.0, max(1.0, value))


def d0(rating: int) -> float:
    return W[4] + 1.0 - math.exp(W[5] * (rating - 1))


def retrievability(stability: float | None, last_review_at: datetime | None, now: datetime) -> float:
    if stability is None or last_review_at is None:
        return 0.0
    t = max(0, (now - last_review_at).days)
    return (1.0 + FACTOR * t / stability) ** DECAY


def interval_days(stability: float) -> int:
    return min(36500, max(1, round(stability / FACTOR * (0.9 ** (1.0 / DECAY) - 1.0))))


def review(
    stability: float | None,
    difficulty: float | None,
    last_review_at: datetime | None,
    rating: int,
    now: datetime,
) -> tuple[float, float, float, datetime]:
    """Return (S', D', R_before, next_review_at) for one deterministic rating."""
    if stability is None or difficulty is None or last_review_at is None:
        fresh = W[rating - 1]
        return fresh, clip(d0(rating)), 0.0, now + timedelta(days=interval_days(fresh))

    r = retrievability(stability, last_review_at, now)
    d = clip(W[7] * d0(4) + (1.0 - W[7]) * (difficulty - W[6] * (rating - 3) * (10.0 - difficulty) / 9.0))
    t = max(0, (now - last_review_at).days)
    if t == 0:
        k = math.exp(W[17] * (rating - 3 + W[18])) * stability ** (-W[19])
        s = stability * (k if rating == 1 else max(1.0, k))
    elif rating == 1:
        s = min(
            W[11] * difficulty ** (-W[12]) * ((stability + 1) ** W[13] - 1) * math.exp(W[14] * (1.0 - r)),
            stability / math.exp(W[17] * W[18]),
        )
    else:
        b = {2: W[15], 3: 1.0, 4: W[16]}[rating]
        s = stability * (1.0 + math.exp(W[8]) * (11.0 - difficulty) * stability ** (-W[9])
                         * math.expm1(W[10] * (1.0 - r)) * b)
    s = max(0.001, s)
    return s, d, r, now + timedelta(days=interval_days(s))


def health(last_rating: int | None, r: float) -> str:
    if last_rating is None or last_rating == 1 or r < 0.70:
        return "blindspot"
    if last_rating >= 3 and r >= 0.90:
        return "solid"
    return "fading"
