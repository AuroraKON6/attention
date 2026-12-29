"""Run registry, sanitized engine spawn, NDJSON event bridge and cleanup."""

from __future__ import annotations

import asyncio
import json
import os
import platform as _platform
import re
import shutil
import stat
import sys
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from . import agent_auth, agent_files

RUN_TIMEOUT = 600
MAX_LINE = 1 << 20
PER_USER = 2
GLOBAL = 6
TERMINAL = {"result", "error"}
_PLATFORM = {"darwin": "darwin", "win32": "win32", "linux": "linux"}.get(sys.platform, sys.platform)


@dataclass
class AgentRun:
    run_id: str
    uid: str
    token: str
    token_sha256: str
    expires: float
    roots: list[dict]
    upload_ids: list[str]
    web_search: bool
    workdir: str
    model: str = "attention-agent"
    model_resolved: bool = False
    active: bool = True
    created: float = field(default_factory=time.time)
    proc: object | None = None
    killed: bool = False
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)


_runs: dict[str, AgentRun] = {}
_lock = threading.RLock()


class AgentLimitError(Exception):
    """Raised before token issuance or temp-dir creation when a concurrency slot is full."""

    def __init__(self, scope: str, limit: int, active: int):
        super().__init__(scope)
        self.scope, self.limit, self.active = scope, limit, active

    def body(self) -> dict:
        return {"detail": "agent_concurrency_limit", "scope": self.scope,
                "limit": self.limit, "active": self.active}


def platform_dir() -> str:
    machine = _platform.machine().lower()
    arch = "arm64" if machine in ("arm64", "aarch64") else "x64"
    return f"{_PLATFORM}-{arch}"


def engine_path() -> str:
    explicit = os.getenv("ATTENTION_AGENT_BIN", "").strip()
    candidates = [explicit] if explicit else []
    name = "attention-agent.exe" if sys.platform == "win32" else "attention-agent"
    root = Path(__file__).resolve().parent.parent
    candidates.append(str(root / "dist" / "attention-agent" / platform_dir() / name))
    candidates.append(str(root / "desktop" / "dist" / "attention-agent" / platform_dir() / name))
    for candidate in candidates:
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    raise RuntimeError("agent_unavailable")


def rg_path(bin_path: str) -> str:
    explicit = os.getenv("ATTENTION_AGENT_RG", "").strip()
    if explicit and os.path.isfile(explicit):
        return explicit
    name = "rg.exe" if sys.platform == "win32" else "rg"
    candidate = os.path.join(os.path.dirname(bin_path), name)
    return candidate if os.path.isfile(candidate) else ""


def create_run(uid: str, *, roots: list[dict], upload_ids: list[str], web_search: bool,
               model: str = "attention-agent") -> AgentRun:
    if not agent_auth.run_secret():
        raise RuntimeError("agent_unavailable")
    with _lock:
        active_user = sum(1 for item in _runs.values() if item.uid == uid)
        active_total = len(_runs)
        if active_user >= PER_USER:
            raise AgentLimitError("user", PER_USER, active_user)
        if active_total >= GLOBAL:
            raise AgentLimitError("global", GLOBAL, active_total)
        run_id = str(uuid.uuid4())
        token, digest, expires = agent_auth.issue_run_token(uid, run_id)
        workdir = tempfile.mkdtemp(prefix="attention-agent-run-")
        os.chmod(workdir, stat.S_IRWXU)
        run = AgentRun(run_id=run_id, uid=uid, token=token, token_sha256=digest, expires=expires,
                       roots=[{"id": r["id"], "label": r.get("label", ""), "path": str(r["path"])} for r in roots],
                       upload_ids=list(upload_ids), web_search=bool(web_search), workdir=workdir, model=model)
        _runs[run_id] = run
    return run


def get_run(run_id: str) -> AgentRun | None:
    with _lock:
        return _runs.get(run_id)


def deactivate(run_id: str) -> None:
    with _lock:
        run = _runs.get(run_id)
        if run:
            run.active = False


def _minimal_path() -> str:
    if sys.platform == "win32":
        root = os.environ.get("SystemRoot", r"C:\Windows")
        return root + r"\System32;" + root
    return "/usr/bin:/bin:/usr/sbin:/sbin"


def build_env(run: AgentRun, origin: str, bin_path: str) -> dict[str, str]:
    """Only loopback run credentials and minimal OS variables reach the engine."""
    env = {
        "PATH": _minimal_path(), "HOME": run.workdir, "TMPDIR": run.workdir, "TMP": run.workdir,
        "TEMP": run.workdir, "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "NO_COLOR": "1", "TERM": "dumb",
        "ANTHROPIC_BASE_URL": f"{origin.rstrip('/')}/v3/agent/runs/{run.run_id}/anthropic",
        "ANTHROPIC_AUTH_TOKEN": run.token, "ATTENTION_AGENT_RUN_ID": run.run_id,
    }
    if sys.platform == "win32":
        root = os.environ.get("SystemRoot", r"C:\Windows")
        env.update({"SystemRoot": root, "ComSpec": os.environ.get("ComSpec", root + r"\System32\cmd.exe"),
                    "PATHEXT": os.environ.get("PATHEXT", ".COM;.EXE;.BAT;.CMD")})
    rg = rg_path(bin_path)
    if rg:
        env["ATTENTION_AGENT_RG"] = rg
    return env


def _sanitize_status(text: str, run: AgentRun) -> str:
    text = "".join(ch for ch in str(text) if ch in "\t" or ord(ch) >= 32)
    text = re.sub(r"\s+", " ", text).strip()[:200]
    for root in run.roots:
        path = root.get("path", "")
        if path and path in text:
            text = text.replace(path, "<目录>")
    return text or "正在处理…"


def _file_citation(raw: dict, run: AgentRun) -> dict | None:
    if not isinstance(raw, dict):
        return None
    kind = raw.get("kind", "file")
    title = str(raw.get("title", ""))[:160]
    snippet = str(raw.get("snippet", ""))[:400].replace("\x00", "")
    if kind == "file":
        root_id, path = raw.get("root_id"), raw.get("path")
        if not isinstance(root_id, str) or root_id not in {r["id"] for r in run.roots}:
            return None
        if not isinstance(path, str):
            return None
        try:
            agent_files.check_relative(path)
        except Exception:
            return None
        if len(path) > 512:
            return None
        return {"kind": "file", "title": title or os.path.basename(path), "snippet": snippet,
                "locator": {"root_id": root_id, "path": path}}
    if kind == "web":
        url = raw.get("url")
        if not isinstance(url, str) or not url.startswith("https://") or len(url) > 2048:
            return None
        return {"kind": "web", "title": title[:160], "snippet": snippet, "url": url}
    return None


async def _terminate(run: AgentRun) -> None:
    run.active = False
    run.cancel_event.set()
    proc = run.proc
    if proc is None:
        return
    try:
        if proc.stdin is not None:
            proc.stdin.close()
    except (OSError, RuntimeError, AttributeError):
        pass
    if proc.returncode is None:
        try:
            proc.terminate()
        except (ProcessLookupError, OSError):
            pass
        try:
            await asyncio.wait_for(proc.wait(), 1.5)
        except asyncio.TimeoutError:
            try:
                proc.kill()
            except (ProcessLookupError, OSError):
                pass
            try:
                await asyncio.wait_for(proc.wait(), 2.0)
            except asyncio.TimeoutError:
                pass
    run.proc = None


def _cleanup(run: AgentRun) -> None:
    agent_files.cleanup_uploads(run.upload_ids)
    shutil.rmtree(run.workdir, ignore_errors=True)
    with _lock:
        if _runs.get(run.run_id) is run:
            _runs.pop(run.run_id, None)


def cleanup_if_unspawned(run: AgentRun) -> None:
    """Release a direct (non-engine) run once its streamed relay call completed."""
    if run.proc is None:
        _cleanup(run)


async def _spawn(run: AgentRun, origin: str, payload: dict):
    bin_path = engine_path()
    env = build_env(run, origin, bin_path)
    startup = {"run_id": run.run_id, "prompt": payload.get("prompt", ""), "roots": run.roots,
               "web_search": run.web_search, "max_turns": 6, "max_tool_calls": 24}
    try:
        proc = await asyncio.create_subprocess_exec(
            bin_path, cwd=run.workdir, env=env, limit=MAX_LINE,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    except (OSError, ValueError):
        raise RuntimeError("agent_unavailable") from None
    run.proc = proc
    try:
        proc.stdin.write((json.dumps(startup, ensure_ascii=False) + "\n").encode("utf-8"))
        await proc.stdin.drain()
    except (BrokenPipeError, ConnectionResetError, OSError):
        await _terminate(run)
        raise RuntimeError("agent_unavailable") from None
    return proc


async def discard(run: AgentRun) -> None:
    await _terminate(run)
    _cleanup(run)


async def discard_run(run: AgentRun) -> None:
    """Idempotent release of a run's concurrency slot and temporary staging directory."""
    await discard(run)


class RunStream:
    """Own a run from the first response frame until response close, disconnect or error."""

    def __init__(self, run: AgentRun, source):
        self.run = run
        self.source = source
        self.closed = False

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self.closed:
            raise StopAsyncIteration
        try:
            return await self.source.__anext__()
        except StopAsyncIteration:
            await self.aclose()
            raise
        except BaseException:
            await self.aclose()
            raise

    async def aclose(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            close = getattr(self.source, "aclose", None)
            if close is not None:
                await close()
        finally:
            await discard_run(self.run)


async def stream_run(run: AgentRun, origin: str, payload: dict, *, timeout: float = RUN_TIMEOUT):
    """Yield (event, data) tuples from the engine; cleanup finishes before the terminal event."""
    terminal_event = None
    try:
        try:
            proc = await _spawn(run, origin, payload)
        except RuntimeError:
            proc = None
            terminal_event = ("error", {"detail": "agent_unavailable"})
        if proc is not None:
            deadline = time.monotonic() + timeout
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    terminal_event = ("error", {"detail": "timeout"})
                    break
                try:
                    line = await asyncio.wait_for(proc.stdout.readline(), remaining)
                except asyncio.TimeoutError:
                    terminal_event = ("error", {"detail": "timeout"})
                    break
                except (ValueError, asyncio.LimitOverrunError):
                    terminal_event = ("error", {"detail": "output_too_large"})
                    break
                if not line:
                    break
                if len(line) > MAX_LINE:
                    terminal_event = ("error", {"detail": "output_too_large"})
                    break
                try:
                    obj = json.loads(line.decode("utf-8", "replace"))
                except (ValueError, UnicodeError):
                    terminal_event = ("error", {"detail": "engine_protocol_error"})
                    break
                if not isinstance(obj, dict):
                    terminal_event = ("error", {"detail": "engine_protocol_error"})
                    break
                kind = obj.get("type")
                if kind == "status" and isinstance(obj.get("text"), str):
                    yield "status", {"text": _sanitize_status(obj["text"], run)}
                elif kind == "text_delta" and isinstance(obj.get("text"), str):
                    if obj["text"]:
                        yield "delta", {"text": obj["text"]}
                elif kind == "citation":
                    cite = _file_citation(obj.get("citation"), run)
                    if cite:
                        yield "citation", cite
                elif kind == "result" and isinstance(obj.get("answer"), str):
                    model = obj.get("model") if isinstance(obj.get("model"), str) else None
                    terminal_event = ("result", {"answer": obj["answer"], "model": model})
                    break
                elif kind == "error":
                    detail = obj.get("detail") if isinstance(obj.get("detail"), str) else "engine_failed"
                    data = {"detail": detail[:200]}
                    status = obj.get("status")
                    if type(status) is int:
                        data["status"] = status
                    terminal_event = ("error", data)
                    break
                else:
                    terminal_event = ("error", {"detail": "engine_protocol_error"})
                    break
    finally:
        await _terminate(run)
        _cleanup(run)
    if terminal_event is None:
        terminal_event = ("error", {"detail": "interrupted"})
    yield terminal_event


async def cancel_run(run_id: str, *, uid: str | None = None) -> bool:
    run = get_run(run_id)
    if run is None or (uid is not None and run.uid != uid):
        return False
    run.killed = True
    await _terminate(run)
    _cleanup(run)
    return True


async def cancel_user_runs(uid: str) -> int:
    with _lock:
        runs = [run for run in _runs.values() if run.uid == uid]
    for run in runs:
        run.killed = True
        await _terminate(run)
        _cleanup(run)
    return len(runs)


async def cancel_all_runs() -> int:
    with _lock:
        runs = list(_runs.values())
    for run in runs:
        run.killed = True
        await _terminate(run)
        _cleanup(run)
    return len(runs)


def run_count() -> int:
    with _lock:
        return sum(1 for run in _runs.values() if run.active)
