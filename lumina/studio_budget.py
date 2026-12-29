"""Studio call admission and per-channel accounting (V14-14).

Every request is admitted on its own. A reservation is refunded only when it provably never left
the process; a sent request or an unknown state is neither refunded nor retried here.
"""
from __future__ import annotations

from hashlib import sha256

from fastapi import HTTPException
import httpx

from . import adapters, ai_access, bailian_ai
from . import studio_media as media

CHANNELS = ("text", "image", "speech")
BLANK = dict(estimated=0, reserved=0, sent=0, failed=0, refunded=0)


class JobFailure(RuntimeError):
    pass


def blank_usage(estimates=None) -> dict:
    return {channel: dict(BLANK, estimated=int((estimates or {}).get(channel, 0))) for channel in CHANNELS}


def merge_usage(*parts) -> dict:
    """Sum bounded counters across phases; a missing phase counts as zeros."""
    totals = {}
    for channel in CHANNELS:
        rows = [part.get(channel) or BLANK for part in parts if part]
        totals[channel] = {key: sum(int(row.get(key, 0)) for row in rows) for key in BLANK}
    return totals


def shuffle_seed(work_id: str, content_rev: int, question_id: str) -> str:
    return sha256(f"{work_id}/{content_rev}/{question_id}".encode()).hexdigest()


def shuffled(options: list, answers, seed: str) -> tuple[list, list[int]]:
    """Permute options and their correct answers together from a stable seed, never global random."""
    order = sorted(range(len(options)), key=lambda i: sha256(bytes.fromhex(seed) + bytes([i])).digest())
    at = {old: new for new, old in enumerate(order)}
    return [options[old] for old in order], sorted(at[old] for old in answers)


def shuffle_quiz(questions: list, work_id: str, content_rev: int) -> list:
    """Model quizzes get the same per-question deterministic shuffle as local ones (V14-14)."""
    for q in questions:
        if q.get("type") == "single" and q.get("answer_index") is not None and q.get("options"):
            answers = [q["answer_index"]]
        elif q.get("type") == "multiple" and q.get("answer_indices") and q.get("options"):
            answers = list(q["answer_indices"])
        else:
            continue
        options, moved = shuffled(q["options"], answers, shuffle_seed(work_id, content_rev, q["id"]))
        q["options"] = options
        if q["type"] == "single":
            q["answer_index"] = moved[0]
        else:
            q["answer_indices"] = moved
    return questions


def image_used(kind, options) -> bool:
    """Whether this work may send image requests at all; unrelated channels report mode "none"."""
    if kind in ("flashcards", "quiz"):
        return bool(getattr(options, "include_images", False))
    if kind == "infographic":
        return bool(getattr(options, "use_image_model", False))
    if kind == "slides":
        return getattr(options, "visual_mode", "editorial") == "illustrated" or bool(options.use_image_model)
    return kind == "comic"


class Budget:
    def __init__(self, conn, uid, cfg, prepaid_text=0, authority=None, billing_day=None, estimates=None,
                 kind=None, options=None):
        self.conn, self.uid, self.cfg = conn, uid, cfg
        self.prepaid_text = prepaid_text
        self.authority = authority
        self.billing_day = billing_day
        self.refund_prepaid = False
        self.calls = 0
        self.model_used = False
        self.images_blocked = False
        self.tts_blocked = False
        self.cloud_text = bool(cfg.key and cfg.chat)
        self.usage = blank_usage(estimates)
        self.by_channel = dict.fromkeys(CHANNELS, 0)
        images = cfg.image_enabled and (kind is None or image_used(kind, options))
        speech = cfg.speech_key and (kind is None or kind in ("audio", "video"))
        self.mode_by_channel = {"text": "model" if self.cloud_text else "local",
                                "image": "model" if images else "none", "speech": "model" if speech else "none"}

    @property
    def mode(self) -> str:
        """Text produced locally while images or speech went to a model is a mixed work."""
        if self.by_channel["text"]:
            return "model"
        return "mixed" if self.by_channel["image"] or self.by_channel["speech"] else "local"

    def unused_prepaid(self) -> bool:
        return bool(self.prepaid_text) and self.calls == 0

    def refund_day(self):
        if not self.billing_day:
            return None
        if self.refund_prepaid or self.unused_prepaid():
            self.usage["text"]["refunded"] = 1
            return self.billing_day
        return None

    def _used_for_billing_day(self) -> int:
        if not self.billing_day:
            return 0
        row = self.conn.execute("SELECT ai_day,ai_used FROM users WHERE id=?", (self.uid,)).fetchone()
        if row is None or row["ai_day"] != self.billing_day:
            return 0
        return int(row["ai_used"] or 0)

    def _text_reserved(self) -> bool:
        """Admit one text request; quota refusals are not reservations and never count as calls."""
        if self.prepaid_text:
            live = ai_access.check_live(self.uid, self.authority)
            if isinstance(live, dict):
                if live.get("ai_unlimited") is True:
                    self.refund_prepaid = True
                elif self._used_for_billing_day() > ai_access.live_daily_limit(live):
                    self.refund_prepaid = True
                    raise JobFailure("ai_quota")
            self.prepaid_text -= 1
        else:
            try:
                ai_access.reserve_live(self.conn, self.uid, self.authority)
            except HTTPException as exc:
                if exc.status_code == 429:
                    raise JobFailure("ai_quota") from None
                raise
        return True

    def _sent(self, channel):
        self.usage[channel]["reserved"] += 1
        self.usage[channel]["sent"] += 1
        self.by_channel[channel] += 1
        self.calls += 1

    def _failed(self, channel):
        self.usage[channel]["failed"] += 1

    def text(self, messages):
        if not self.cloud_text:
            return None
        self._text_reserved()
        self._sent("text")
        self.model_used = True
        try:
            raw = adapters.chat_text(messages, json_object=True)
        except adapters.AdapterError:
            self._failed("text")
            raise JobFailure("upstream_failed") from None
        if not raw:
            self._failed("text")
            raise JobFailure("upstream_failed")
        if any(secret and secret in raw for secret in (self.cfg.key, self.cfg.speech_key)):
            self._failed("text")
            raise JobFailure("upstream_failed")
        return raw

    def _cloud(self, channel, call):
        try:
            ai_access.reserve_live(self.conn, self.uid, self.authority)
        except HTTPException as exc:
            if exc.status_code == 429:
                return None
            raise
        self._sent(channel)
        try:
            return call()
        except media.PROVIDER_ERRORS:
            self._failed(channel)
            return None

    def image(self, prompt, size):
        if self.images_blocked or not self.cfg.image_enabled:
            return None
        data = self._cloud("image", lambda: media.generate_image(self.cfg, prompt, size))
        if data is None:
            self.images_blocked = True
        return data

    def speech(self, text, compatible):
        if self.tts_blocked or not self.cfg.speech_key:
            return None
        with httpx.Client(timeout=60, follow_redirects=False) as client:
            data = self._cloud("speech", lambda: bailian_ai._synthesize(
                client, self.cfg, text, self.cfg.speech_voice, compatible, response_format="wav"))
        if data is None:
            self.tts_blocked = True
            return None
        try:
            return media._clip(data, self.cfg.key)
        except media.PROVIDER_ERRORS:
            self._failed("speech")
            self.tts_blocked = True
            return None
