from datetime import datetime, timedelta

import pytest

from lumina import fsrs

NOW = datetime(2026, 1, 1, 12, 0, 0)


def interval(result):
    return (result[3] - NOW).days


def test_first_good_matches_contract_sample():
    stability, difficulty, retrievability, due = fsrs.review(None, None, None, 3, NOW)
    assert stability == 2.3065
    assert difficulty == pytest.approx(2.118104, abs=1e-6)
    assert retrievability == 0.0
    assert due == NOW + timedelta(days=2)


def test_first_easy_is_eight_days():
    stability, difficulty, _, due = fsrs.review(None, None, None, 4, NOW)
    assert stability == 8.2956
    assert difficulty == 1.0  # D0(4) clips to 1
    assert (due - NOW).days == 8


def test_second_day_good_matches_contract_sample():
    stability, difficulty, _, _ = fsrs.review(None, None, None, 3, NOW)
    review_at = NOW + timedelta(days=2)
    s2, d2, r2, due = fsrs.review(stability, difficulty, NOW, 3, review_at)
    assert r2 == pytest.approx(0.909493, abs=1e-6)
    assert s2 == pytest.approx(10.964332, abs=1e-5)
    assert d2 == pytest.approx(2.111214, abs=1e-5)
    assert (due - review_at).days == 11


def test_second_day_again_matches_contract_sample():
    stability, difficulty, _, _ = fsrs.review(None, None, None, 3, NOW)
    review_at = NOW + timedelta(days=2)
    s2, _, _, due = fsrs.review(stability, difficulty, NOW, 1, review_at)
    assert s2 == pytest.approx(0.607580, abs=1e-6)
    assert (due - review_at).days == 1


def test_same_day_easy_branch_matches_contract_sample():
    stability, difficulty, _, _ = fsrs.review(None, None, None, 3, NOW)
    s2, _, _, due = fsrs.review(stability, difficulty, NOW, 4, NOW)
    assert s2 == pytest.approx(3.946054, abs=1e-6)
    assert (due - NOW).days == 4


def test_same_day_again_reduces_stability():
    stability, difficulty, _, _ = fsrs.review(None, None, None, 3, NOW)
    s2, _, _, _ = fsrs.review(stability, difficulty, NOW, 1, NOW)
    assert s2 < stability


def test_retrievability_decays_and_new_cards_are_zero():
    assert fsrs.retrievability(None, None, NOW) == 0.0
    stability, _, _, _ = fsrs.review(None, None, None, 3, NOW)
    assert fsrs.retrievability(stability, NOW, NOW) == 1.0
    week = fsrs.retrievability(stability, NOW, NOW + timedelta(days=7))
    assert 0.0 < week < 1.0


def test_health_bands():
    assert fsrs.health(None, 0.0) == "blindspot"
    assert fsrs.health(1, 1.0) == "blindspot"
    assert fsrs.health(4, 0.699) == "blindspot"
    assert fsrs.health(2, 1.0) == "fading"
    assert fsrs.health(3, 0.90) == "solid"
    assert fsrs.health(4, 0.899) == "fading"


def test_interval_bounds():
    assert fsrs.interval_days(1e9) == 36500
    assert fsrs.interval_days(0.0001) == 1


def test_stability_floor():
    s2, _, _, _ = fsrs.review(0.001, 10.0, NOW, 1, NOW + timedelta(days=2))
    assert s2 >= 0.001
