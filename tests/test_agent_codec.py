import asyncio
import json

import pytest

from lumina import anthropic_codec as codec


def parse_sse(chunks):
    """Collect (event, data) pairs from Anthropic SSE byte chunks."""
    text = b"".join(chunks).decode()
    events = []
    for block in text.split("\n\n"):
        if not block.strip():
            continue
        event, data = "", ""
        for line in block.splitlines():
            if line.startswith("event: "):
                event = line[7:]
            elif line.startswith("data: "):
                data += line[6:]
        events.append((event, json.loads(data)))
    return events


async def _chunks(parts):
    for part in parts:
        yield part


def test_request_conversion_whitelist_and_mapping():
    body = {
        "model": "sonnet", "max_tokens": 99999, "stream": False, "temperature": 0.2, "top_p": 0.9,
        "metadata": {"user_id": "secret-device"}, "thinking": {"type": "enabled"},
        "context_management": {}, "safeguards": {}, "output_config": {}, "unknown_ext": 1,
        "system": [{"type": "text", "text": "系统提示", "cache_control": {"type": "ephemeral"}}],
        "stop_sequences": ["STOP"],
        "messages": [
            {"role": "user", "content": [
                {"type": "text", "text": "看图", "cache_control": {"type": "ephemeral"}},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "aGVsbG8="}},
            ]},
            {"role": "assistant", "content": [
                {"type": "thinking", "thinking": "hidden"},
                {"type": "text", "text": "先读文件"},
                {"type": "tool_use", "id": "toolu_1", "name": "Read", "input": {"file_path": "folder1/a.md"}},
            ]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "toolu_1", "content": "文件内容", "cache_control": {}},
            ]},
        ],
        "tools": [
            {"name": "Read", "description": "read", "input_schema": {"type": "object"}},
            {"name": "Glob", "description": "glob", "input_schema": {"type": "object"}},
        ],
        "tool_choice": {"type": "auto"},
    }
    out = codec.convert_request(body, model="qwen-test", web_search=False)
    assert out["model"] == "qwen-test"
    assert out["max_tokens"] == codec.MAX_TOKENS
    assert out["stream"] is False and out["stop"] == ["STOP"]
    assert "metadata" not in out and "thinking" not in out and "unknown_ext" not in out
    assert out["messages"][0] == {"role": "system", "content": "系统提示"}
    first = out["messages"][1]
    assert first["role"] == "user" and first["content"][0] == {"type": "text", "text": "看图"}
    assert first["content"][1]["type"] == "image_url"
    assert first["content"][1]["image_url"]["url"] == "data:image/png;base64,aGVsbG8="
    assistant = out["messages"][2]
    assert assistant["content"] == "先读文件"
    assert assistant["tool_calls"] == [{"id": "toolu_1", "type": "function",
                                        "function": {"name": "Read", "arguments": '{"file_path":"folder1/a.md"}'}}]
    tool_msg = out["messages"][3]
    assert tool_msg == {"role": "tool", "tool_call_id": "toolu_1", "content": "文件内容"}
    assert [t["function"]["name"] for t in out["tools"]] == ["Read", "Glob"]
    assert out["tool_choice"] == "auto"
    assert "enable_search" not in out


def test_request_tool_choice_variants_and_errors():
    base = {"model": "sonnet", "messages": [{"role": "user", "content": "hi"}],
            "tools": [{"name": "Grep", "description": "g", "input_schema": {"type": "object"}}]}
    assert codec.convert_request({**base, "tool_choice": {"type": "none"}}, model="m")["tool_choice"] == "none"
    forced = codec.convert_request({**base, "tool_choice": {"type": "tool", "name": "Grep"}}, model="m")
    assert forced["tool_choice"] == {"type": "function", "function": {"name": "Grep"}}
    for bad in (
        {**base, "tool_choice": {"type": "tool", "name": "Bash"}},
        {**base, "tool_choice": {"type": "any"}},
        {**base, "tools": [{"name": "Bash", "description": "x", "input_schema": {}}]},
        {**base, "tools": [{"name": "Read", "input_schema": {"type": "object"}},
                           {"name": "Read", "input_schema": {"type": "object"}}]},
        {**base, "model": "unknown-model"},
        {**base, "max_tokens": 0},
        {**base, "temperature": 3},
        {**base, "messages": []},
        {**base, "messages": [{"role": "assistant", "content": [{"type": "tool_use", "id": "1", "name": "Bash", "input": {}}]}]},
        {**base, "messages": [{"role": "user", "content": [{"type": "image", "source": {"type": "url", "url": "http://x"}}]}]},
    ):
        with pytest.raises(codec.CodecError) as info:
            codec.convert_request(bad, model="m")
        assert info.value.status == 422


def test_web_search_tool_only_when_enabled():
    body = {"model": "sonnet", "messages": [{"role": "user", "content": "hi"}], "tools": [
        {"type": "web_search_20250305", "name": "web_search", "max_uses": 3},
    ]}
    with pytest.raises(codec.CodecError) as info:
        codec.convert_request(body, model="m", web_search=False)
    assert info.value.status == 422
    out = codec.convert_request(body, model="m", web_search=True)
    assert out["enable_search"] is True and "tools" not in out
    with pytest.raises(codec.CodecError) as info:
        codec.convert_request({"model": "sonnet", "messages": [{"role": "user", "content": "hi"}],
                               "tools": [{"type": "web_fetch_20250124", "name": "web_fetch"}]},
                              model="m", web_search=True)
    assert info.value.status == 422


def test_build_message_non_stream_with_tools_and_secret_mask():
    data = {
        "choices": [{"finish_reason": "tool_calls", "message": {
            "content": "要说 sk-secret-value-1234567890 了",
            "tool_calls": [{"id": "call_1", "type": "function", "function": {
                "name": "Read", "arguments": '{"file_path":"folder1/a.md","token":"sk-secret-value-1234567890"}'}}],
        }}],
        "usage": {"prompt_tokens": 5, "completion_tokens": 7},
    }
    message = codec.build_message(data, "qwen", ["sk-secret-value-1234567890"])
    assert message["stop_reason"] == "tool_use"
    assert message["usage"] == {"input_tokens": 5, "output_tokens": 7}
    assert "sk-secret" not in json.dumps(message)
    assert message["content"][0]["type"] == "text" and "[redacted]" in message["content"][0]["text"]
    assert message["content"][1] == {"type": "tool_use", "id": "call_1", "name": "Read",
                                     "input": {"file_path": "folder1/a.md", "token": "[redacted]"}}
    for reason, expected in (("stop", "end_turn"), ("length", "max_tokens"), ("content_filter", "refusal")):
        plain = {"choices": [{"finish_reason": reason, "message": {"content": "ok"}}]}
        assert codec.build_message(plain, "m", [])["stop_reason"] == expected
    with pytest.raises(codec.CodecError) as info:
        codec.build_message({"choices": [{"finish_reason": None, "message": {"content": "x"}}]}, "m", [])
    assert info.value.status == 502


def test_stream_crlf_cross_chunk_text_and_secret_mask():
    asyncio.run(_stream_crlf())


async def _stream_crlf():
    secret = "sk-stream-secret-abcdef123456"
    sse = (
        'data: {"choices":[{"delta":{"content":"你好 sk-str"}}]}\r\n\r\n'
        ': comment\r\n\r\n'
        'data: {"choices":[{"delta":{"content":"eam-secret-abcdef123456 结束"}}]}\r\n\r\n'
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3}}\r\n\r\n'
        'data: [DONE]\r\n\r\n'
    ).encode()
    pieces = [sse[i:i + 7] for i in range(0, len(sse), 7)]
    raw = [chunk async for chunk in codec.stream_anthropic(_chunks(pieces), model="m", secrets=[secret])]
    events = parse_sse(raw)
    assert events[0][0] == "message_start"
    text = "".join(e["delta"].get("text", "") for name, e in events if name == "content_block_delta")
    assert "你好" in text and "结束" in text
    assert "sk-stream-secret" not in text and "[redacted]" in text
    delta = next(e for name, e in events if name == "message_delta")
    assert delta["delta"]["stop_reason"] == "end_turn"
    assert events[-1][0] == "message_stop"


def test_stream_interleaved_tool_calls_and_fragments():
    asyncio.run(_stream_tools())


async def _stream_tools():
    secret = "sk-tool-secret-xyz987654321"
    frames = [
        {"choices": [{"delta": {"content": "先看文件"}}]},
        {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_a",
                                                "function": {"name": "Read", "arguments": '{"file_path":'}}]}}]},
        {"choices": [{"delta": {"tool_calls": [{"index": 1, "id": "call_b",
                                                "function": {"name": "Glob", "arguments": '{"pattern":"**/*.md"'}}]}}]},
        {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": '"folder1/a.md"}'}}]}}]},
        {"choices": [{"delta": {"tool_calls": [{"index": 1, "function": {"arguments": ',"path":"folder1"}'}}]}}]},
        {"choices": [{"delta": {"tool_calls": [{"index": 2, "id": "call_c",
                                                "function": {"name": "Grep",
                                                             "arguments": json.dumps({"pattern": secret})}}]}}]},
        {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]},
    ]
    sse = "".join("data: " + json.dumps(f, ensure_ascii=False) + "\n\n" for f in frames) + "data: [DONE]\n\n"
    sse = sse.encode()
    pieces = [sse[i:i + 13] for i in range(0, len(sse), 13)]
    raw = [chunk async for chunk in codec.stream_anthropic(_chunks(pieces), model="m", secrets=[secret])]
    events = parse_sse(raw)
    blocks = {}
    for name, data in events:
        if name == "content_block_start":
            blocks[data["index"]] = {"block": data["content_block"], "partial": ""}
        elif name == "content_block_delta":
            if data["delta"]["type"] == "input_json_delta":
                blocks[data["index"]]["partial"] += data["delta"]["partial_json"]
    tool_blocks = [b for b in blocks.values() if b["block"]["type"] == "tool_use"]
    assert [t["block"]["name"] for t in tool_blocks] == ["Read", "Glob", "Grep"]
    ids = {t["block"]["name"]: t["block"]["id"] for t in tool_blocks}
    assert ids == {"Read": "call_a", "Glob": "call_b", "Grep": "call_c"}
    args = {t["block"]["name"]: json.loads(t["partial"]) for t in tool_blocks}
    assert args["Read"] == {"file_path": "folder1/a.md"}
    assert args["Glob"] == {"pattern": "**/*.md", "path": "folder1"}
    assert args["Grep"]["pattern"] == "[redacted]"
    delta = next(e for name, e in events if name == "message_delta")
    assert delta["delta"]["stop_reason"] == "tool_use"
    assert all(secret not in json.dumps(e) for _, e in events)


def test_stream_errors_and_incomplete_are_not_success():
    asyncio.run(_stream_errors())


async def _stream_errors():
    raw = [chunk async for chunk in codec.stream_anthropic(
        _chunks([b'data: {"error":{"message":"boom"}}\n\n']), model="m", secrets=[])]
    events = parse_sse(raw)
    assert events[-1][0] == "error"
    raw = [chunk async for chunk in codec.stream_anthropic(
        _chunks([b'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']), model="m", secrets=[])]
    events = parse_sse(raw)
    assert events[-1][0] == "error"
    raw = [chunk async for chunk in codec.stream_anthropic(
        _chunks([b'not-json\n\n']), model="m", secrets=[])]
    assert parse_sse(raw)[-1][0] == "error"


def test_error_body_status_mapping():
    assert codec.error_body(402, "membership_required")["error"]["type"] == "permission_error"
    assert codec.error_body(429, "ai_quota")["error"]["type"] == "rate_limit_error"
    assert codec.error_body(401, "unauthorized")["error"]["message"] == "unauthorized"


def test_relay_whitelist_accepts_enable_search_and_function_tools():
    from fastapi import HTTPException

    from lumina import relay

    class Cfg:
        base = "https://upstream.invalid/compatible-mode/v1"
        key = "k"
        vision = ""
        chat_models = ({"id": "m"},)
        embedding = ""
        speech_model = ""
        speech_url = ""
        speech_key = ""
        image_model = ""

    base = {"model": "m", "messages": [{"role": "user", "content": "hi"}]}
    url, key = relay._route(relay.CHAT, {**base, "enable_search": True}, Cfg())
    assert url.endswith("/chat/completions") and key == "k"
    tools = [{"type": "function", "function": {"name": "Read", "description": "r",
                                               "parameters": {"type": "object"}}}]
    tool_body = {
        **base, "enable_search": False, "tools": tools, "tool_choice": "auto",
        "messages": [
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "", "tool_calls": [
                {"id": "c1", "type": "function", "function": {"name": "Read", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "c1", "content": "内容"},
        ],
    }
    assert relay._route(relay.CHAT, tool_body, Cfg())[1] == "k"
    for invalid in (
        {**base, "enable_search": "yes"},
        {**base, "tools": [{"type": "function", "function": {"name": "Bad Name!",
                                                             "parameters": {}}}]},
        {**base, "tools": [{"type": "function", "function": {"name": "Read", "parameters": "x"}}]},
        {**base, "messages": [{"role": "tool", "content": "missing id"}]},
    ):
        with pytest.raises(HTTPException) as info:
            relay._route(relay.CHAT, invalid, Cfg())
        assert info.value.status_code == 422


def test_stream_chat_non_sse_json_fallback_maps_text_and_tools():
    import asyncio
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from lumina import agent_upstream

    payloads = {
        "text": {
            "choices": [{"finish_reason": "stop", "message": {"role": "assistant", "content": "非流式答案"}}],
            "usage": {"prompt_tokens": 3, "completion_tokens": 4},
        },
        "tool": {
            "choices": [{"finish_reason": "tool_calls", "message": {
                "role": "assistant", "content": None,
                "tool_calls": [{"id": "call_9", "type": "function", "function": {
                    "name": "Read", "arguments": '{"file_path":"folder1/a.md"}'}}],
            }}],
            "usage": {"prompt_tokens": 2, "completion_tokens": 5},
        },
    }
    current = {"key": "text"}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            body = json.dumps(payloads[current["key"]], ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f"http://127.0.0.1:{server.server_address[1]}"

    async def run():
        out = {}
        for key in ("text", "tool"):
            current["key"] = key
            async with agent_upstream.stream_chat({"model": "m", "stream": True, "messages": []},
                                                  origin, "tok") as view:
                chunks = [chunk async for chunk in view.aiter_chunks()]

            async def replay():
                for chunk in chunks:
                    yield chunk

            raw = [piece async for piece in codec.stream_anthropic(replay(), model="m", secrets=[])]
            out[key] = parse_sse(raw)
        return out

    try:
        result = asyncio.run(run())
    finally:
        server.shutdown()
        server.server_close()
    text_events = result["text"]
    assert text_events[0][0] == "message_start" and text_events[-1][0] == "message_stop"
    assert any(name == "content_block_delta" and data["delta"].get("text") == "非流式答案"
               for name, data in text_events)
    assert next(data for name, data in text_events if name == "message_delta")["delta"]["stop_reason"] == "end_turn"
    tool_events = result["tool"]
    block_start = next(data for name, data in tool_events if name == "content_block_start")
    assert block_start["content_block"] == {"type": "tool_use", "id": "call_9", "name": "Read", "input": {}}
    partial = "".join(data["delta"]["partial_json"] for name, data in tool_events if name == "content_block_delta")
    assert json.loads(partial) == {"file_path": "folder1/a.md"}
    assert next(data for name, data in tool_events if name == "message_delta")["delta"]["stop_reason"] == "tool_use"
