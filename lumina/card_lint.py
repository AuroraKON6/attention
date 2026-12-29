"""Local, zero-model CardLint: five deterministic checks for selection cards before confirmation.

Nothing here calls a model or pretends to judge meaning. `missing_origin` blocks confirmation;
the other findings are warnings the learner fixes by hand.
"""

import re
import unicodedata

FRONT_LIMIT, BACK_LIMIT = 500, 2000
BLANKS = re.compile(r"\{\{c\d+::.*?\}\}|_{3,}|＿{3,}|\.{4,}|…{2,}|\[\s*_{2,}\s*\]|<blank>", re.S)
SENTENCE = re.compile(r"[^。！？!?；;\n.]+[。！？!?；;.]?")
KINDS = ("answer_leak", "too_long", "multiple_blanks", "duplicate", "missing_origin")


def normal(text) -> str:
    """Case/width-insensitive comparison form with collapsed whitespace."""
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", text or "")).casefold().strip()


def _sentences(text):
    return [match.group(0).strip() for match in SENTENCE.finditer(text or "") if match.group(0).strip()]


def blanks(front) -> int:
    return len(BLANKS.findall(front or ""))


def lint(cards, origins=None) -> list[dict]:
    """`cards` = [{front, back, type?}]; `origins` = one origin object (or None) per card."""
    origins = list(origins or [None] * len(cards))
    issues, seen = [], {}
    for index, card in enumerate(cards):
        front, back = card.get("front", ""), card.get("back", "")
        if len(front) > FRONT_LIMIT or len(back) > BACK_LIMIT:
            issues.append(dict(card=index, kind="too_long", detail="front>500" if len(front) > FRONT_LIMIT else "back>2000"))
        lead = normal(front)
        leaks = [normal(s).strip("。！？!?；;. ") for s in _sentences(back)]
        leak = next((s for s in leaks if len(s) >= 6 and s in lead), None)
        if leak is not None:
            issues.append(dict(card=index, kind="answer_leak", detail=leak[:40]))
        if card.get("type") == "cloze" or BLANKS.search(front):
            count = blanks(front)
            if count != 1:
                issues.append(dict(card=index, kind="multiple_blanks", detail=str(count)))
        origin = origins[index] if index < len(origins) else None
        if not isinstance(origin, dict) or origin.get("v") != 1 or (
                bool(origin.get("source_id")) == bool(origin.get("doc_id"))):
            issues.append(dict(card=index, kind="missing_origin", detail="origin"))
        if lead:
            source_key = (origin.get("source_id"), origin.get("doc_id"), origin.get("rev")) \
                if isinstance(origin, dict) else (None, None, None)
            key = (source_key, lead)
            if key in seen:
                issues.append(dict(card=index, kind="duplicate", detail=f"card {seen[key]}"))
            else:
                seen[key] = index
    return issues


def blocking(issues) -> list[dict]:
    """Only a missing origin forbids confirmation; everything else is a fixable warning."""
    return [item for item in issues if item["kind"] == "missing_origin"]
