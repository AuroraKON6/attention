"""Citation index handling for streamed answers: only a complete `[n]` of the live run can navigate.

Half-formed markers, 0, negatives, out-of-range numbers, another run's id, a cancelled run or
another request never produce a jump target. The run id and the citation set are both checked.
"""

import re

_COMPLETE = re.compile(r"(?<!\[)\[(\d{1,3})\](?!\])")
_PENDING = re.compile(r"\[(?:\d{0,3})$")


def mentioned(text: str) -> set[int]:
    """Citation numbers that are fully formed in the text so far."""
    return {int(m.group(1)) for m in _COMPLETE.finditer(text or "") if int(m.group(1)) >= 1}


def pending(text: str) -> bool:
    """True while a marker is still open at the end of the stream (not yet a citation)."""
    return bool(_PENDING.search(text or ""))


def known(citations) -> set[int]:
    return {c["index"] for c in citations if isinstance(c, dict) and isinstance(c.get("index"), int)}


def validate(answer: str, citations) -> dict:
    """Split the answer's markers into those backed by this run's citation set and the rest."""
    valid = known(citations)
    found = mentioned(answer)
    return {"valid": sorted(found & valid), "unknown": sorted(found - valid), "count": len(found)}


def target(run_id, active_run_id, index, citations, *, active=True) -> dict | None:
    """The citation a client may jump to, or None. Never an approximate or stale target."""
    if not active or not run_id or run_id != active_run_id:
        return None
    if type(index) is not int or index < 1:
        return None
    if index not in known(citations):
        return None
    return next(c for c in citations if c["index"] == index)
