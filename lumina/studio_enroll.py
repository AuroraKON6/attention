"""Enroll Studio cards into FSRS. Only the not-yet-covered delta builds a source (V14-13)."""

from fastapi import HTTPException

from . import article, origin, sources_v3

CARD_KEYS = ("type", "question", "options", "answer_index", "answer_indices", "accepted_answers",
             "rubric", "explanation")


def quiz_answer(q):
    qtype = q.get("type", "single")
    if qtype in ("single", "judge"):
        return f"{q['options'][q['answer_index']]}。{q['explanation']}"
    if qtype == "multiple":
        picked = "、".join(q["options"][i] for i in q.get("answer_indices") or [])
        return f"{picked}。{q['explanation']}"
    if qtype == "fill":
        return f"{' / '.join(q.get('accepted_answers') or [])}。{q['explanation']}"
    return f"{q.get('rubric', '')}。{q['explanation']}"


def pairs(kind, content):
    if kind == "flashcards":
        return [(c["front"], c["back"]) for c in content["cards"]]
    if kind == "quiz":
        return [(q["question"], quiz_answer(q)) for q in content["questions"]]
    raise HTTPException(422, "cards_or_quiz_required")


def card_of(kind, item):
    """The original item stays answerable: options, answer and explanation are kept verbatim."""
    if kind == "flashcards":
        return dict(type="flashcard", question=item["front"], options=[], answer_index=None, answer_indices=None,
                    accepted_answers=None, rubric=None, explanation=item["back"])
    return {key: item.get(key) for key in CARD_KEYS}


def _render(kind, item, question):
    options = item.get("options") or []
    labels = " ".join(f"{chr(65 + n)}. {option}" for n, option in enumerate(options))
    return question + (f"　选项：{labels}" if kind == "quiz" and labels else "")


def atoms_for(kind, content, delta, content_rev, title):
    """One atom per new item: the stem and every option render the key, the body only the answer."""
    items = content["cards"] if kind == "flashcards" else content["questions"]
    blocks = []
    for n, index in enumerate(delta):
        item = items[index]
        question, answer = pairs(kind, content)[index]
        blocks.append(article.block(n, "paragraph", answer, **{
            "concept_key": _render(kind, item, question), "item_index": index, "content_rev": content_rev,
            "card": card_of(kind, item)}))
    return sources_v3.article_atoms(blocks, title)


def covered(conn, uid, mappings, content_rev):
    """Indices already enrolled for this revision, counted only from mappings whose source exists."""
    valid, indices = [], set()
    for item in mappings:
        if item.get("content_rev") == content_rev and _source(conn, uid, item):
            valid.append(item)
            indices.update(item["indices"])
    return valid, indices


def dangling(conn, uid, mappings):
    """Mappings whose source no longer exists; they are replaced, never duplicated, on re-enroll."""
    return [m for m in mappings if not _source(conn, uid, m)]


def _source(conn, uid, mapping):
    if not isinstance(mapping.get("source_id"), str):
        return None
    return conn.execute("SELECT id FROM sources WHERE owner_id=? AND id=?",
                        (uid, mapping["source_id"])).fetchone()


def enroll(conn, uid, work, indices):
    """Inside the caller's transaction. Returns the unchanged four-field response."""
    kind, content_rev = work["studio_kind"], int(work.get("content_rev", 0))
    canonical = sorted(indices)
    mappings = [item for item in (work.get("enrollments") or []) if isinstance(item, dict)]
    valid, enrolled = covered(conn, uid, mappings, content_rev)
    delta = [index for index in canonical if index not in enrolled]
    if not delta:
        # A full replay returns the source that already holds these items and leaves the work alone.
        exact = next((m for m in reversed(valid) if m["indices"] == canonical), None) or max(
            valid, key=lambda m: (len(set(m["indices"]) & set(canonical)), valid.index(m)))
        return dict(source_id=exact["source_id"], enrolled=len(canonical), already_enrolled=True, rev=work["rev"])
    title = "复习 · " + work["title"]
    atoms = atoms_for(kind, work["content"], delta, content_rev, title)
    parent = origin.parent_ref(conn, uid, work)  # every derived card names its real parent (V14-18)
    draft = work.get("card_draft")
    if draft:  # a confirmed selection card: re-verify the exact origin, never approximated
        try:
            origin.verify(conn, uid, draft.get("origin"))
            atoms = origin.stamp(atoms, draft["origin"])
        except origin.StaleOrigin:
            raise HTTPException(409, "stale_origin") from None
    else:
        atoms = origin.derive(conn, uid, atoms, **parent, artifact_id=work.get("id"))
    sid = sources_v3.save_snapshot_locked(conn, uid, "article", title, atoms, review=True)
    if draft:
        work.pop("card_draft")  # the draft mapping is consumed; the card now lives in FSRS with its origin
    stale = [m for m in dangling(conn, uid, mappings) if set(m.get("indices") or ()).intersection(delta)]
    mappings = [m for m in mappings if m not in stale]
    mappings.append(dict(content_rev=content_rev, indices=delta, source_id=sid))
    work["enrollments"] = mappings
    work["rev"] = int(work.get("rev", 0)) + 1
    # `enrolled` counts the requested items now in FSRS, as it did when every item was new.
    return dict(source_id=sid, enrolled=len(canonical), already_enrolled=False, rev=work["rev"])
