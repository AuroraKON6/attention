"""Duplex tutor protocol: one WebSocket, same JSON envelope as LiveKit DataChannel."""

from __future__ import annotations

import asyncio
import json
import time
from contextlib import aclosing, closing
from threading import Lock

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import ValidationError

from . import adapters, ai_visibility, db, entitlements, library, notes, outbound, study_context
from .models import Envelope
from . import prompts
from .prompts import build_tutor_messages

router = APIRouter()
_connections = 0
_counter_lock = Lock()
_CHUNK_DELAY = 0.04
_TURN_LIMIT = 256
_MOUTHS = {char: shape for shape, chars in {
    "aa": "a38啊阿八三大他她它那下发法答加化看讲把长想好小到导要道算变让来在再",
    "ih": "iy0147一衣伊四七零你以里理是时知值式师只之题习机系第意义因今新请听定力比",
    "ou": "uü5五乌无不读数书出除入如初步复主度速注组图于与去据律率取具需",
    "ee": "e2诶额鹅二个这得的了呢们和可么课分根本能等正生成更学觉先解点天接别边面",
    "oh": "o69哦喔我说多做作过所果或国播波同通重中用从后都口有走手流就六九",
}.items() for char in chars}


def active_connections(delta: int = 0) -> int:
    global _connections
    with _counter_lock:
        _connections += delta
        return _connections


class _State:
    def __init__(self, ws: WebSocket, user_id: str, session_id: str) -> None:
        self.ws, self.user_id, self.session_id = ws, user_id, session_id
        self.seq, self.position, self.paused = 0, 0, False
        self.lock = asyncio.Lock()
        self.settled: dict[str, bool] = {}  # charged turn -> interrupted, in acceptance order
        self.task: asyncio.Task | None = None
        self.tasks: set[asyncio.Task] = set()
        self.turn_id: str | None = None
        self.source_id: str | None = None

    def remember(self, turn):
        if len(self.settled) >= _TURN_LIMIT:
            del self.settled[next(iter(self.settled))]
        self.settled[turn] = False

    def start(self, coro) -> asyncio.Task:
        task = asyncio.create_task(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    async def interrupt(self, target: str, received: float) -> None:
        if self.task and target == self.turn_id and not self.task.done():
            self.settled[target] = True
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            self.task = self.turn_id = None
        async with self.lock:
            latency = int((time.monotonic() - received) * 1000)
            frame = _frame(self, target, "interrupted", {"latency_ms": latency, "final": True})
            await self.ws.send_json({**frame, "final": True})

    async def emit(self, turn_id: str, event: str, payload: dict) -> None:
        async with self.lock:
            if not self.settled.get(turn_id):
                await self.ws.send_json(_frame(self, turn_id, event, payload))

    async def error(self, turn_id: str, error: str) -> None:
        await self.emit(turn_id, "tutor_reply", {"delta": "", "final": True, "error": error})


def _frame(state: _State, turn_id: str, event: str, payload: dict) -> dict:
    state.seq += 1
    return {"v": 1, "session_id": state.session_id, "turn_id": turn_id, "seq": state.seq,
            "ts_ms": int(time.time() * 1000), "type": event, "payload": payload}


async def _chunks(text: str):
    size = max(1, -(-len(text) // 12))
    for index in range(0, len(text), size):
        yield text[index:index + size]
        await asyncio.sleep(_CHUNK_DELAY)


def _reply_text(user, query: str, node, paused: bool, note=None) -> str:
    persona = json.loads(user["avatar_json"])["persona"]
    parts = [f"{persona['name']}：我听到你说「{query}」。"]
    if node is not None:
        parts.append(f"{'你暂停在' if paused else '当前内容围绕'}「{node['concept_key']}」："
                     f"{notes.first_sentence(node['body'])}")
    if note:
        if "title" in note:
            body = note["markdown"].strip()
            first = next((s for s in body.splitlines() if s.strip() and not s.lstrip().startswith("#")),
                         body.lstrip("# "))
            excerpt = notes.first_sentence(first)[:240]
            parts.append(f"你打开的笔记《{note['title']}》")
            if not excerpt:
                parts.append("还没有正文。你想先从标题里的哪个词聊起？")
            elif len(body) <= 8:
                parts.append(f"里目前只写了「{excerpt}」。能再补一句你想弄清楚的内容吗？")
            else:
                parts.append(f"里写道「{excerpt}」。试着用自己的话说说这句话的意思吧。")
        if source := note.get("source"):
            excerpt = notes.first_sentence(source["markdown"])[:240]
            parts.append(f"当前资料《{source['title']}》")
            parts.append(f"开头写道「{excerpt}」。你想从哪一点讲起？" if excerpt else "暂时没有可读的正文。")
        return "".join(parts)
    parts.append(
        "我们按三步来理解：先抓住定义里的关键词，再用一个具体例子验证，最后用自己的话复述一遍。"
        "如果某一步卡住了，就回到对应的视频锚点，把那段笔记重新读一遍，再继续往下。"
        "你可以随时打断我，我会立刻停下来听你的问题。"
        "把刚才的复述写进活笔记，下一次复习会从这段内容开始。")
    return "".join(parts)


def _node_at(conn, user_id: str, source_id: str | None, position: int):
    if not source_id:
        return None
    row = conn.execute(
        "SELECT * FROM nodes WHERE user_id=? AND source_id=? AND start_sec IS NOT NULL"
        " AND start_sec<=? AND (end_sec IS NULL OR end_sec>?) ORDER BY start_sec DESC, ordinal LIMIT 1",
        (user_id, source_id, position, position)).fetchone()
    if row is None or row["source_id"] in ai_visibility.locked_sources(conn, user_id):
        return None
    return row


def _active_note(conn, user_id, doc_id):
    if not isinstance(doc_id, str) or not doc_id.strip() or "\0" in doc_id:
        return None
    # Documents are hard-deleted by documents.delete.
    row = conn.execute("SELECT id,title,markdown FROM documents WHERE user_id=? AND id=? AND kind='note'",
                       (user_id, doc_id)).fetchone()
    if row is None or ai_visibility.effective(conn, user_id, doc_id):
        return None  # an AI-locked note is absent from the tutor's context, never an error signal
    return {"id": row["id"], "title": row["title"], "markdown": row["markdown"][:24000]}


def _active_source(conn, user_id, source_id):
    # Same membership and ownership checks as GET /v3/sources/{sid}, including legacy shared imports.
    if not isinstance(source_id, str) or not source_id.strip() or "\0" in source_id:
        return None
    row = library.sources((conn, {"id": user_id}), source_id)
    if row is None or source_id in ai_visibility.locked_sources(conn, user_id):
        return None
    bodies = (a["body"] for a in json.loads(row["atoms_json"])
              if a["ordinal"] >= 0 and a["body"].strip() and library.study_material(a))
    return {"title": row["title"], "markdown": "\n".join(bodies)[:24000]}


def _turn_context(conn, state, payload):
    # A long-lived socket can span persona changes, edits and navigation.
    user = conn.execute("SELECT avatar_json FROM users WHERE id=?", (state.user_id,)).fetchone()
    node = _node_at(conn, state.user_id, state.source_id, state.position)
    doc_ctx = _active_note(conn, state.user_id, payload.get("doc_id"))
    if node is None:
        source = _active_source(conn, state.user_id, payload.get("source_id"))
        if source:
            doc_ctx = dict(doc_ctx or {}, source=source)
    return user, node, doc_ctx


async def _speak(state: _State, turn_id: str, piece: str, offset: int, context=None) -> int:
    for start in range(0, len(piece), 64):  # bound bursts even for a whole JSON reply
        delta = piece[start:start + 64]
        extra = {"context": context} if context and not start else {}
        await state.emit(turn_id, "tutor_reply", {"delta": delta, "final": False, **extra})
        for char in delta.lower():
            shape = _MOUTHS.get(char, "aa" if "㐀" <= char <= "鿿" else None)
            if shape:
                duration = 140 if shape in ("aa", "oh") else 110
                await state.emit(turn_id, "avatar_viseme", {
                    "viseme": shape, "offset_ms": offset, "duration_ms": duration})
                offset += duration + 25
            elif char in "，,。.!！？?；;：:\n":
                offset += 210 if char in "。.!！？?\n" else 100
        await asyncio.sleep(0)  # buffered SSE must still yield to barge_in
    return offset


async def _produce(state: _State, turn_id: str, user, text: str, node, paused: bool, config, study=None,
                   *, doc_ctx=None, history=None, step_only=False) -> None:
    offset = 0
    try:
        context = None
        if study:
            context, messages, local, config = study
            if config:
                outbound.record(state.user_id, outbound.describe(messages, purpose="tutor",
                                                                  target=outbound.service(config)))
                source = adapters.stream_chat_text(messages, config)
            else:
                source = _chunks(local)
        elif config:
            name = json.loads(user["avatar_json"])["persona"]["name"]
            messages = build_tutor_messages(name, text, node, note=doc_ctx, history=history, step_only=step_only)
            outbound.record(state.user_id, outbound.describe(messages, purpose="tutor",
                                                              target=outbound.service(config)))
            source = adapters.stream_chat_text(messages, config)
        else:
            source = _chunks(_reply_text(user, text, node, paused, note=doc_ctx))
        await state.emit(turn_id, "avatar_emotion", {"emotion": "encouraging"})
        async with aclosing(source):
            async for piece in source:
                offset = await _speak(state, turn_id, piece, offset, context)
                context = None
        extra = {"source": "model" if config else "local"} if study else {}
        await state.emit(turn_id, "tutor_reply", {"delta": "", "final": True, **extra})
    except adapters.AdapterError:
        await state.error(turn_id, "upstream_failed")


async def _preview(state: _State, turn_id: str, node_id: str, selection: str, body: str) -> None:
    """L3 preview may hit the external LLM; keep it off the receive loop."""
    try:
        diff = await asyncio.to_thread(notes.make_preview, state.user_id, node_id, selection, body)
        await state.emit(turn_id, "note_diff_preview", diff)
    except HTTPException as exc:
        await state.error(turn_id, exc.detail)
    except adapters.AdapterError:
        await state.error(turn_id, "upstream_failed")


def _selected(conn, uid, node_id):
    return conn.execute("SELECT * FROM nodes WHERE user_id=? AND id=?", (uid, node_id)).fetchone()


async def _handle(conn, state: _State, user, envelope: Envelope, received: float) -> None:
    payload, turn = envelope.payload, envelope.turn_id
    if envelope.type == "barge_in":
        return await state.interrupt(turn or state.turn_id or "", received)
    if envelope.type in ("player_tick", "player_paused"):
        if isinstance(payload.get("source_id"), str):
            state.source_id = payload["source_id"]
        position = payload.get("position_sec")
        if type(position) in (int, float) and 0 <= position < 2**31:
            state.position = int(position)
        state.paused = envelope.type == "player_paused"
        return
    if turn in state.settled:
        if state.turn_id != turn or state.task is None or state.task.done():
            await state.error(turn, "duplicate_turn")
        return
    if envelope.type == "text_selected":
        if len(state.tasks) >= _TURN_LIMIT - 1:  # reserve a slot for speech
            return
        node_id, selection = payload.get("node_id"), payload.get("selection")
        if not isinstance(node_id, str) or not isinstance(selection, str):
            return
        row = await asyncio.to_thread(_selected, conn, state.user_id, node_id)
        if row is not None:
            state.remember(turn)
            state.start(_preview(state, turn, node_id, selection, row["body"]))
        return
    text, seconds = payload.get("text"), payload.get("seconds")
    study = None
    if envelope.type in ("study_ask", "section_end"):
        try:
            seconds, study = await asyncio.to_thread(study_context.prepare, (conn, user), envelope.type, payload)
        except HTTPException as exc:
            return await state.error(turn, "vision_unavailable" if exc.detail == "vision_unavailable" else "invalid_context")
        except (ValueError, OSError):
            return await state.error(turn, "invalid_context")
        except adapters.AdapterError:
            return await state.error(turn, "upstream_failed")
    elif not isinstance(text, str) or not text.strip():
        return
    elif type(seconds) is not int or not 0 < seconds < 2**63:
        return await state.error(turn, "invalid_seconds")
    try:
        config = study[3] if study else adapters.llm_config()
    except adapters.AdapterError:
        # A valid legacy utterance still consumes voice time on a configuration failure.
        if not await asyncio.to_thread(db.charge_voice, conn, state.user_id, seconds):
            return await state.error(turn, "quota_exceeded")
        state.remember(turn)
        return await state.error(turn, "upstream_failed")
    if config:
        try:
            await asyncio.to_thread(entitlements.reserve_model, conn, state.user_id, seconds)
        except HTTPException as exc:
            return await state.error(turn, exc.detail)
    elif seconds and not await asyncio.to_thread(db.charge_voice, conn, state.user_id, seconds):
        return await state.error(turn, "quota_exceeded")
    if state.task and not state.task.done():
        await state.interrupt(state.turn_id, received)
    state.remember(turn)
    if study:
        state.turn_id = turn
        state.task = state.start(_produce(state, turn, user, text, None, False, config, study))
        return
    seek_id = payload.get("seek_node_id")
    if isinstance(seek_id, str):
        row = await asyncio.to_thread(_selected, conn, state.user_id, seek_id)
        if row is not None and row["start_sec"] is not None:
            await state.emit(turn, "player_seek", {
                "source_id": row["source_id"], "node_id": row["id"], "start_sec": row["start_sec"]})
    source_id = payload.get("source_id")
    # Keep legacy player-only turns. A new route must not inherit the previous video's position.
    if ("source_id" in payload or "doc_id" in payload) and source_id != state.source_id:
        state.source_id = source_id if isinstance(source_id, str) and "\0" not in source_id else None
        state.position, state.paused = 0, False
    user, node, doc_ctx = await asyncio.to_thread(_turn_context, conn, state, payload)
    state.turn_id = turn
    # The step-down is an explicit turn count or an explicit request, never a guess about the learner.
    step_only = prompts.degrade(consecutive=payload.get("follow_ups", 0),
                                next_step_only=payload.get("next_step_only") is True)
    state.task = state.start(_produce(state, turn, user, text, node, state.paused, config,
                                      doc_ctx=doc_ctx, history=payload.get("history"), step_only=step_only))


def _fits_frame(envelope: Envelope, size: int) -> bool:
    if size <= 15 * 1024:
        return True
    if envelope.type == "study_ask" and "doc_id" in envelope.payload:
        return True
    # UTF-8 history may contain six pairs of 1,200 four-byte characters. Keep the old limit
    # for the rest of the envelope, even if a caller adds an empty history to a large query.
    if (envelope.type == "user_utterance" and size <= 80 * 1024
            and isinstance(envelope.payload.get("history"), list)):
        return len(envelope.model_dump_json(exclude={"payload": {"history"}}).encode()) <= 15 * 1024
    return False


@router.websocket("/ws/tutor")
@router.websocket("/ws/tutor/{session_id}")
async def tutor_ws(ws: WebSocket, session_id: str = "") -> None:
    user_id = ws.headers.get("x-user-id") or ws.query_params.get("user_id") or "u-default"
    with closing(await asyncio.to_thread(db.connect)) as conn:
        user = await asyncio.to_thread(db.ensure_user, conn, user_id)
        await ws.accept()
        state = _State(ws, user_id, session_id)
        active_connections(1)
        try:
            while True:
                message = await ws.receive()
                if message["type"] == "websocket.disconnect":
                    break
                raw = message.get("text")
                received = time.monotonic()
                if not raw or (size := len(raw.encode("utf-8"))) > 320 * 1024:
                    continue
                try:
                    envelope = Envelope.model_validate_json(raw)
                except ValidationError:
                    continue
                if not _fits_frame(envelope, size):
                    continue
                if not state.session_id:
                    state.session_id = envelope.session_id
                if envelope.session_id == state.session_id and (envelope.turn_id or envelope.type == "barge_in"):
                    await _handle(conn, state, user, envelope, received)
        except WebSocketDisconnect:
            pass
        finally:
            active_connections(-1)
            for task in state.tasks:
                if not task.cancelling():
                    task.cancel()
            await asyncio.gather(*state.tasks, return_exceptions=True)
