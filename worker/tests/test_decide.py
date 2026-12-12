"""Threshold logic: the part that turns model answers into a hide/show decision."""

from __future__ import annotations

from bleatsky_worker.classify import decide
from bleatsky_worker.db import Criterion

C1 = Criterion("c1", "Is this promoting X?", 0.5)
C2 = Criterion("c2", "Is this soliciting donations?", 0.8)


def answer(cid: str, match: bool, confidence: float, reason: str = "because"):
    return {"id": cid, "match": match, "confidence": confidence, "reason": reason}


def test_a_confident_match_hides_the_post():
    hidden, per, matched = decide([C1], [answer("c1", True, 0.9)])
    assert hidden is True
    assert matched == ["c1"]
    assert per["c1"]["hit"] is True


def test_a_match_below_its_threshold_does_not_hide():
    hidden, per, matched = decide([C2], [answer("c2", True, 0.7)])
    assert hidden is False
    assert matched == []
    # The answer is still recorded, so the decision log can explain the near-miss.
    assert per["c2"]["match"] is True
    assert per["c2"]["confidence"] == 0.7


def test_any_single_match_is_enough_to_hide():
    hidden, _, matched = decide(
        [C1, C2], [answer("c1", False, 0.9), answer("c2", True, 0.95)]
    )
    assert hidden is True
    assert matched == ["c2"]


def test_an_unanswered_criterion_does_not_hide():
    # A silent model should not read as an aggressive filter.
    hidden, per, matched = decide([C1, C2], [answer("c1", False, 0.9)])
    assert hidden is False
    assert per["c2"]["answered"] is False
    assert per["c2"]["match"] is False


def test_junk_confidence_is_clamped_not_trusted():
    hidden, per, _ = decide([C1], [answer("c1", True, 42.0)])
    assert per["c1"]["confidence"] == 1.0
    assert hidden is True

    hidden, per, _ = decide([C1], [{"id": "c1", "match": True, "confidence": "banana"}])
    assert per["c1"]["confidence"] == 0.0
    assert hidden is False, "an unparseable confidence must not hide the post"


def test_extra_answers_for_unknown_criteria_are_ignored():
    hidden, per, _ = decide([C1], [answer("c1", False, 0.9), answer("ghost", True, 1.0)])
    assert hidden is False
    assert set(per) == {"c1"}


def test_reasons_are_truncated_not_dropped():
    hidden, per, _ = decide([C1], [answer("c1", True, 0.9, "x" * 900)])
    assert len(per["c1"]["reason"]) == 500
