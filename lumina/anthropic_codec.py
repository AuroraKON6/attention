"""Anthropic Messages <-> OpenAI Chat Completions thin codec for the agent sidecar."""

from __future__ import annotations

import codecs
import json
import re
from typing import Any

MAX_MESSAGES = 64
MAX_TOOLS = 8
MAX_BLOCKS = 256
MAX_TOKENS = 4096
DEFAULT_TOKENS = 1024
MAX_TEXT = 200_000
ALLOWED_TOOLS = frozenset({"Read", "Glob", "Grep"})
_WEB_SEARCH = "web_search_20250305"
_FINISH = {"stop": "end_turn", "tool_calls": "tool_use", "length": "max_tokens", "content_filter": "refusal"}
_TOOL_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_DATA_URL = re.compile(r"^data:image/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$")
_SECRET = re.compile(r"sk-[A-Za-z0-9_-]{8,}")


class CodecError(Exception):
    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status
        self.detail = detail


def _fail(status: int, detail: str):
    raise CodecError(status, detail)


def _int(value, default, name="max_tokens"):
    if value is None:
        return default
    if type(value) is not int:
        _fail(422, f"invalid_{name}")
    return value


def _system_text(body) -> str:
    system = body.get("system")
    if system is None:
        return ""
    if isinstance(system, str):
        return system[:MAX_TEXT]
    if not isinstance(system, list):
        _fail(422, "invalid_system")
    parts = []
    for block in system:
        if not isinstance(block, dict) or block.get("type") != "text" or not isinstance(block.get("text"), str):
            _fail(422, "invalid_system")
        parts.append(block["text"])
    return "\n".join(parts)[:MAX_TEXT]


def _image_block(block) -> dict:
    source = block.get("source")
    if not isinstance(source, dict) or source.get("type") != "base64":
        _fail(422, "invalid_image")
    media, data = source.get("media_type"), source.get("data")
    if not isinstance(media, str) or not isinstance(data, str) or len(data) > 12_000_000:
        _fail(422, "invalid_image")
    url = f"data:{media};base64,{data}"
    if not _DATA_URL.fullmatch(url):
        _fail(422, "invalid_image")
    return {"type": "image_url", "image_url": {"url": url}}


def _text_blocks(content) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        _fail(422, "invalid_tool_result")
    parts = []
    for block in content:
        if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
            parts.append(block["text"])
        else:
            _fail(422, "invalid_tool_result")
    return "\n".join(parts)


def _user_message(msg) -> list[dict]:
    content = msg.get("content")
    if isinstance(content, str):
        return [{"role": "user", "content": content[:MAX_TEXT]}]
    if not isinstance(content, list) or not content:
        _fail(422, "invalid_content")
    if len(content) > MAX_BLOCKS:
        _fail(413, "too_many_blocks")
    parts, out, results = [], [], []
    for block in content:
        if not isinstance(block, dict):
            _fail(422, "invalid_block")
        kind = block.get("type")
        if kind == "text":
            if not isinstance(block.get("text"), str):
                _fail(422, "invalid_text")
            parts.append({"type": "text", "text": block["text"][:MAX_TEXT]})
        elif kind == "image":
            parts.append(_image_block(block))
        elif kind == "tool_result":
            if parts:
                _fail(422, "invalid_tool_result")
            ident = block.get("tool_use_id")
            if not isinstance(ident, str) or not ident or len(ident) > 128:
                _fail(422, "invalid_tool_result")
            text = _text_blocks(block.get("content"))[:MAX_TEXT]
            if block.get("is_error") is True:
                text = "[tool_error] " + text
            results.append({"role": "tool", "tool_call_id": ident, "content": text})
        elif kind in ("thinking", "redacted_thinking"):
            continue
        else:
            _fail(422, "invalid_block")
    if parts and results:
        _fail(422, "invalid_block_order")
    if results:
        out.extend(results)
    elif parts:
        if all(part["type"] == "text" for part in parts):
            out.append({"role": "user", "content": "\n".join(p["text"] for p in parts)[:MAX_TEXT]})
        else:
            out.append({"role": "user", "content": parts})
    return out


def _assistant_message(msg) -> dict:
    content = msg.get("content")
    if isinstance(content, str):
        return {"role": "assistant", "content": content[:MAX_TEXT]}
    if not isinstance(content, list) or not content:
        _fail(422, "invalid_content")
    if len(content) > MAX_BLOCKS:
        _fail(413, "too_many_blocks")
    texts, calls = [], []
    for block in content:
        if not isinstance(block, dict):
            _fail(422, "invalid_block")
        kind = block.get("type")
        if kind == "text":
            if not isinstance(block.get("text"), str):
                _fail(422, "invalid_text")
            texts.append(block["text"][:MAX_TEXT])
        elif kind == "tool_use":
            ident, name, args = block.get("id"), block.get("name"), block.get("input", {})
            if (not isinstance(ident, str) or not ident or len(ident) > 128 or not isinstance(name, str)
                    or name not in ALLOWED_TOOLS or not isinstance(args, dict)):
                _fail(422, "invalid_tool_use")
            calls.append({"id": ident, "type": "function",
                          "function": {"name": name, "arguments": _dumps(args)}})
        elif kind in ("thinking", "redacted_thinking"):
            continue
        else:
            _fail(422, "invalid_block")
    out: dict[str, Any] = {"role": "assistant", "content": "\n".join(texts)}
    if calls:
        out["tool_calls"] = calls
    return out


def _dumps(value) -> str: return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _tools(body, web_search: bool) -> tuple[list[dict], bool]:
    tools = body.get("tools")
    if tools is None:
        return [], False
    if not isinstance(tools, list) or len(tools) > MAX_TOOLS:
        _fail(422, "invalid_tools")
    converted, search = [], False
    for tool in tools:
        if not isinstance(tool, dict):
            _fail(422, "invalid_tools")
        kind = tool.get("type")
        if kind == _WEB_SEARCH:
            if not web_search or search:
                _fail(422, "invalid_tool")
            search = True
            continue
        if kind not in (None, "custom"):
            _fail(422, "invalid_tool")
        name = tool.get("name")
        if not isinstance(name, str) or name not in ALLOWED_TOOLS:
            _fail(422, "invalid_tool")
        schema = tool.get("input_schema")
        if not isinstance(schema, dict) or len(_dumps(schema)) > 65_536:
            _fail(422, "invalid_tool_schema")
        description = tool.get("description", "")
        if not isinstance(description, str) or len(description) > 8192:
            _fail(422, "invalid_tool")
        if any(item["function"]["name"] == name for item in converted):
            _fail(422, "duplicate_tool")
        converted.append({"type": "function", "function": {
            "name": name, "description": description, "parameters": schema}})
    return converted, search


def _choice(body, tools: list[dict]):
    choice = body.get("tool_choice")
    if choice is None:
        return None
    if not isinstance(choice, dict):
        _fail(422, "invalid_tool_choice")
    kind = choice.get("type")
    if kind == "auto":
        return "auto"
    if kind == "none":
        return "none"
    if kind == "tool":
        name = choice.get("name")
        if not isinstance(name, str) or not any(t["function"]["name"] == name for t in tools):
            _fail(422, "invalid_tool_choice")
        return {"type": "function", "function": {"name": name}}
    _fail(422, "invalid_tool_choice")


def convert_request(body, *, model: str, web_search: bool = False) -> dict:
    """Validate the Anthropic request and build a bounded OpenAI chat body."""
    if not isinstance(body, dict):
        _fail(422, "invalid_request")
    requested = body.get("model")
    if requested not in (None, "", "sonnet", model):
        _fail(422, "invalid_model")
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages or len(messages) > MAX_MESSAGES:
        _fail(422, "invalid_messages")
    messages_out = []
    for msg in messages:
        if not isinstance(msg, dict):
            _fail(422, "invalid_messages")
        role = msg.get("role")
        if role == "user":
            messages_out.extend(_user_message(msg))
        elif role == "assistant":
            messages_out.append(_assistant_message(msg))
        else:
            _fail(422, "invalid_messages")
    system = _system_text(body)
    if system:
        messages_out.insert(0, {"role": "system", "content": system})
    max_tokens = _int(body.get("max_tokens"), DEFAULT_TOKENS)
    if max_tokens <= 0:
        _fail(422, "invalid_max_tokens")
    out: dict[str, Any] = {"model": model, "messages": messages_out, "stream": False,
                           "max_tokens": min(max_tokens, MAX_TOKENS)}
    stream = body.get("stream", False)
    if type(stream) is not bool:
        _fail(422, "invalid_stream")
    out["stream"] = stream
    for key, low, high in (("temperature", 0, 2), ("top_p", 0, 1)):
        if key in body and body[key] is not None:
            value = body[key]
            if type(value) not in (int, float) or not (low <= value <= high):
                _fail(422, "invalid_" + key)
            out[key] = value
    stop = body.get("stop_sequences")
    if stop is not None:
        if (not isinstance(stop, list) or len(stop) > 4
                or any(not isinstance(x, str) or not x or len(x) > 256 for x in stop)):
            _fail(422, "invalid_stop_sequences")
        if stop:
            out["stop"] = stop
    tools, search = _tools(body, web_search)
    if tools:
        out["tools"] = tools
        choice = _choice(body, tools)
        if choice is not None:
            out["tool_choice"] = choice
    if search:
        out["enable_search"] = True
    return out


def _mask_text(text: str, secrets: list[str]) -> str:
    for secret in secrets:
        if secret:
            text = re.sub(re.escape(secret), "[redacted]", text, flags=re.IGNORECASE)
    return _SECRET.sub("[redacted]", text)


class Masker:
    """Hold back secret prefixes across streamed chunks, then mask complete secrets."""

    def __init__(self, secrets):
        self.secrets = sorted({s for s in secrets if isinstance(s, str) and len(s) >= 3}, key=len, reverse=True)
        self.pending = ""

    def _hold(self, text: str) -> int:
        keep = 0
        for secret in self.secrets:
            for n in range(1, min(len(secret), len(text)) + 1):
                if text[-n:].casefold() == secret[:n].casefold():
                    keep = max(keep, n)
        match = re.search(r"sk-[A-Za-z0-9_-]*$", text)
        if match:
            keep = max(keep, len(match.group(0)))
        return keep

    def feed(self, text: str) -> str:
        if not isinstance(text, str) or not text:
            return ""
        combined = _mask_text(self.pending + text, self.secrets)
        keep = self._hold(combined)
        if keep:
            self.pending, out = combined[-keep:], combined[:-keep]
        else:
            self.pending, out = "", combined
        return out

    def flush(self) -> str:
        if not self.pending:
            return ""
        text = _mask_text(self.pending, self.secrets)
        self.pending = ""
        if any(secret and text.casefold() == secret[:len(text)].casefold() and len(text) >= 3
               for secret in self.secrets) or re.fullmatch(r"sk-[A-Za-z0-9_-]*", text):
            return "[redacted]"
        return text


def _envelope(kind: str, message: str) -> dict:
    return {"type": "error", "error": {"type": kind, "message": message}}


def error_type(status: int) -> str:
    return {401: "authentication_error", 402: "permission_error", 413: "request_too_large",
            422: "invalid_request_error", 429: "rate_limit_error", 502: "api_error"}.get(status, "api_error")


def error_body(status: int, detail: str) -> dict: return _envelope(error_type(status), detail or "upstream_failed")


def _finish_reason(value) -> str:
    if value is None: return ""
    return _FINISH.get(value, "refusal") if isinstance(value, str) else ""


class _SSE:
    """Parse SSE frames across arbitrary byte chunks, including CRLF and split data lines."""

    def __init__(self):
        self.lines: list[str] = []
        self.data: list[str] = []
        self.buf = ""
        self.decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self.pending_cr = False

    def feed(self, raw: bytes) -> list[tuple[str, str]]:
        text = self.decoder.decode(raw)
        if self.pending_cr:
            text = "\r" + text
            self.pending_cr = False
        if text.endswith("\r"):
            self.pending_cr = True
            text = text[:-1]
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        self.buf += text
        out = []
        while "\n" in self.buf:
            line, self.buf = self.buf.split("\n", 1)
            if line == "":
                if self.data: out.append(("".join(self.lines), "\n".join(self.data)))
                self.lines, self.data = [], []
                continue
            if line.startswith(":"): continue
            field, _, value = line.partition(":")
            if value.startswith(" "): value = value[1:]
            if field == "data": self.data.append(value)
            elif field == "event": self.lines.append(value)
        return out

    def flush(self) -> list[tuple[str, str]]:
        self.buf = self.decoder.decode(b"", final=True) + self.buf
        if self.buf:
            line, self.buf = self.buf, ""
            if line.startswith("data:"): self.data.append(line[5:].lstrip(" "))
        if self.data:
            frame = ("".join(self.lines), "\n".join(self.data)); self.lines, self.data = [], []
            return [frame]
        return []


def _sse(event: str, data: dict) -> bytes:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n".encode()


def _msg_id() -> str:
    import secrets
    return "msg_" + secrets.token_hex(12)


def build_message(data: dict, model: str, secrets: list[str]) -> dict:
    """Convert a non-streaming OpenAI response into an Anthropic message."""
    if not isinstance(data, dict) or data.get("error"): _fail(502, "upstream_failed")
    choices = data.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict): _fail(502, "upstream_failed")
    choice = choices[0]; message = choice.get("message")
    if not isinstance(message, dict): _fail(502, "upstream_failed")
    blocks: list[dict] = []
    content = message.get("content")
    if isinstance(content, str) and content:
        blocks.append({"type": "text", "text": _mask_text(content, secrets)})
    elif content is not None and not isinstance(content, str): _fail(502, "upstream_failed")
    calls = message.get("tool_calls") or []
    if not isinstance(calls, list): _fail(502, "upstream_failed")
    for call in calls:
        if not isinstance(call, dict) or not isinstance(call.get("function"), dict): _fail(502, "upstream_failed")
        fn = call["function"]; ident, name, args = call.get("id"), fn.get("name"), fn.get("arguments", "")
        if not isinstance(ident, str) or not ident or not isinstance(name, str) or name not in ALLOWED_TOOLS:
            _fail(502, "upstream_failed")
        try: parsed = json.loads(_mask_text(args, secrets) if isinstance(args, str) else "")
        except ValueError: _fail(502, "upstream_failed")
        if not isinstance(parsed, dict): _fail(502, "upstream_failed")
        blocks.append({"type": "tool_use", "id": ident, "name": name, "input": parsed})
    finish = _finish_reason(choice.get("finish_reason"))
    if not finish: _fail(502, "upstream_incomplete")
    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    return {"id": _msg_id(), "type": "message", "role": "assistant", "model": model, "content": blocks,
            "stop_reason": finish, "stop_sequence": None,
            "usage": {"input_tokens": int(usage.get("prompt_tokens") or 0),
                      "output_tokens": int(usage.get("completion_tokens") or 0)}}


async def stream_anthropic(chunks, *, model: str, secrets: list[str]):
    """Yield Anthropic SSE bytes from raw OpenAI SSE chunks; errors stay terminal."""
    text_masker = Masker(secrets)
    tool_state: dict[int, dict] = {}
    order: list[int] = []
    block_index = 0
    text_open = False
    text_index = -1
    finish = ""
    saw_done = False
    usage = {"input_tokens": 0, "output_tokens": 0}
    yield _sse("message_start", {"type": "message_start", "message": {
        "id": _msg_id(), "type": "message", "role": "assistant", "content": [], "model": model,
        "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 0, "output_tokens": 0}}})

    def close_text():
        nonlocal text_open
        out = []
        if text_open:
            out.append(_sse("content_block_stop", {"type": "content_block_stop", "index": text_index}))
            text_open = False
        return out

    parser = _SSE()
    aborted = False

    def handle(payload: str):
        nonlocal block_index, text_open, text_index, finish, saw_done, usage, aborted
        out = []
        if payload == "[DONE]":
            saw_done = True
            return out
        try: event = json.loads(payload)
        except ValueError:
            aborted = True
            out.append(_sse("error", _envelope("api_error", "upstream_invalid_stream"))); return out
        if not isinstance(event, dict):
            aborted = True
            out.append(_sse("error", _envelope("api_error", "upstream_invalid_stream"))); return out
        if event.get("error"):
            aborted = True
            out.append(_sse("error", _envelope("api_error", "upstream_failed"))); return out
        if isinstance(event.get("usage"), dict):
            raw = event["usage"]
            usage = {"input_tokens": int(raw.get("prompt_tokens") or 0),
                     "output_tokens": int(raw.get("completion_tokens") or 0)}
        choices = event.get("choices") or []
        if not isinstance(choices, list) or not choices:
            return out
        choice = choices[0] if isinstance(choices[0], dict) else {}
        delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
        content = delta.get("content")
        if isinstance(content, str) and content:
            safe = text_masker.feed(content)
            if safe:
                if not text_open:
                    text_index = block_index
                    block_index += 1
                    text_open = True
                    out.append(_sse("content_block_start", {"type": "content_block_start", "index": text_index,
                                                           "content_block": {"type": "text", "text": ""}}))
                out.append(_sse("content_block_delta", {"type": "content_block_delta", "index": text_index,
                                                        "delta": {"type": "text_delta", "text": safe}}))
        calls = delta.get("tool_calls")
        if isinstance(calls, list):
            for call in calls:
                if not isinstance(call, dict): continue
                idx = call.get("index", 0)
                if type(idx) is not int or idx < 0 or idx > 64: continue
                entry = tool_state.get(idx)
                if entry is None:
                    entry = {"id": "", "name": "", "masker": Masker(secrets), "fragments": []}
                    tool_state[idx] = entry; order.append(idx)
                if isinstance(call.get("id"), str) and call["id"]: entry["id"] = call["id"][:128]
                fn = call.get("function") if isinstance(call.get("function"), dict) else {}
                if isinstance(fn.get("name"), str) and fn["name"]:
                    entry["name"] = (entry["name"] + fn["name"])[:128]
                args = fn.get("arguments")
                if isinstance(args, str) and args:
                    safe = entry["masker"].feed(args)
                    if safe: entry["fragments"].append(safe)
        reason = choice.get("finish_reason")
        if reason is not None:
            finish = _finish_reason(reason)
        return out

    def emit_tools():
        nonlocal block_index
        out = []
        for idx in sorted(order):
            entry = tool_state[idx]; tail = entry["masker"].flush()
            if tail: entry["fragments"].append(tail)
            ident, name = entry["id"], entry["name"]
            if not ident or name not in ALLOWED_TOOLS:
                out.append(_sse("error", _envelope("api_error", "upstream_invalid_tool"))); return out, False
            index = block_index; block_index += 1
            out.append(_sse("content_block_start", {"type": "content_block_start", "index": index,
                                                    "content_block": {"type": "tool_use", "id": ident, "name": name, "input": {}}}))
            fragments = entry["fragments"] or [""]
            for fragment in fragments:
                out.append(_sse("content_block_delta", {"type": "content_block_delta", "index": index,
                                                        "delta": {"type": "input_json_delta", "partial_json": fragment}}))
            out.append(_sse("content_block_stop", {"type": "content_block_stop", "index": index}))
        return out, True

    try:
        async for raw in chunks:
            for _, payload in parser.feed(raw):
                for chunk in handle(payload):
                    yield chunk
                if aborted:
                    return
                if saw_done:
                    break
            if aborted or saw_done:
                break
        if not aborted and not saw_done:
            for _, payload in parser.flush():
                for chunk in handle(payload):
                    yield chunk
                if aborted:
                    return
    except CodecError:
        yield _sse("error", _envelope("api_error", "upstream_failed"))
        return
    except Exception:
        yield _sse("error", _envelope("api_error", "upstream_failed"))
        return
    if not saw_done and not finish:
        yield _sse("error", _envelope("api_error", "upstream_incomplete")); return
    tail = text_masker.flush()
    if tail:
        if not text_open:
            text_index = block_index; block_index += 1; text_open = True
            yield _sse("content_block_start", {"type": "content_block_start", "index": text_index,
                                               "content_block": {"type": "text", "text": ""}})
        yield _sse("content_block_delta", {"type": "content_block_delta", "index": text_index,
                                           "delta": {"type": "text_delta", "text": tail}})
    for chunk in close_text():
        yield chunk
    if not finish:
        yield _sse("error", _envelope("api_error", "upstream_incomplete"))
        return
    blocks, ok = emit_tools()
    for chunk in blocks:
        yield chunk
    if not ok:
        return
    yield _sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": finish, "stop_sequence": None},
                                 "usage": {"output_tokens": usage["output_tokens"]}})
    yield _sse("message_stop", {"type": "message_stop"})
