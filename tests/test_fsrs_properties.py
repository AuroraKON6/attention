"""Reproducible ten-year paths through the four FSRS-6 transitions."""

import math
import random
from datetime import datetime, timedelta

import pytest

from lumina import fsrs

START = datetime(2026, 1, 1, 12)
HORIZON = 3650
PROBES = tuple(timedelta(days=d) for d in (0, 1, 7, 30, 365, HORIZON))


def sequence(seed):
    rng = random.Random(seed)
    # Every tenth path actually waits the entire decade between two reviews.
    dates = [] if seed % 10 == 0 else sorted(rng.sample(range(1, HORIZON), 30))
    dates.append(HORIZON)
    pivot = rng.randrange(len(dates))
    runs = [1, 4]
    rng.shuffle(runs)
    yield 0, rng.randint(1, 4)
    for i, day in enumerate(dates):
        yield day, rng.randint(1, 4)
        if i == pivot:
            yield day - 1, rng.randint(1, 4)  # clock rolls back
            yield day, rng.randint(1, 4)
            for grade in runs:
                for _ in range(20):
                    yield day, grade


@pytest.mark.parametrize("seed", range(500))
def test_decade(seed):
    stability = difficulty = last = None
    for day, chosen in sequence(seed):
        now = START + timedelta(days=day)
        expected = fsrs.retrievability(stability, last, now)
        if last and now <= last:
            assert expected == 1.0
        outcomes = [fsrs.review(stability, difficulty, last, grade, now) for grade in range(1, 5)]
        again, hard, good, easy = (result[0] for result in outcomes)
        assert easy >= good >= hard >= again, (day, stability, difficulty, last)
        for s, d, r, due in outcomes:
            assert all(map(math.isfinite, (s, d, r)))
            assert s > 0 and 1 <= d <= 10 and 0 <= r <= 1 and r == expected
            assert 1 <= (due - now).days <= 36500
        stability, difficulty, _, _ = outcomes[chosen - 1]
        last = now
        curve = [fsrs.retrievability(stability, last, last + delta) for delta in PROBES]
        assert curve[0] == 1.0
        assert all(0 <= later <= earlier <= 1 for earlier, later in zip(curve, curve[1:]))
    assert last == START + timedelta(days=HORIZON)
