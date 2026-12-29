"""v1.3.0 graph cache paths for PostgreSQL, SQLite and read-only container roots."""
from __future__ import annotations

from contextlib import closing
import os
from pathlib import Path
import stat

from lumina import db, graph_cache


def _env(monkeypatch, *, url=None, db_path=None, override=None):
    for name in ("LUMINA_DATABASE_URL", "LUMINA_DB", "LUMINA_GRAPH_CACHE_DB"):
        monkeypatch.delenv(name, raising=False)
    if url is not None:
        monkeypatch.setenv("LUMINA_DATABASE_URL", url)
    if db_path is not None:
        monkeypatch.setenv("LUMINA_DB", db_path)
    if override is not None:
        monkeypatch.setenv("LUMINA_GRAPH_CACHE_DB", override)


def test_pg_dsn_defaults_to_data_never_cwd(tmp_path, monkeypatch):
    readonly = tmp_path / "root"
    readonly.mkdir()
    (readonly / "sentinel.txt").write_text("keep", encoding="utf-8")
    previous = os.getcwd()
    os.chmod(readonly, 0o555)
    try:
        os.chdir(readonly)
        for dsn in ("postgresql://user:pass@db.invalid/lumina", "postgres://db.invalid/lumina"):
            _env(monkeypatch, url=dsn)
            path = graph_cache.database_path()
            assert path == "/data/r3-cache.sqlite3"
            assert not Path(path).is_relative_to(readonly)
            assert not Path(path).is_relative_to(Path.cwd())
        assert sorted(p.name for p in readonly.iterdir()) == ["sentinel.txt"]
    finally:
        os.chdir(previous)
        os.chmod(readonly, 0o755)
    assert list(readonly.iterdir()) == [readonly / "sentinel.txt"]


def test_readonly_cwd_real_sqlite_put_get_uses_writable_override(tmp_path, monkeypatch):
    readonly = tmp_path / "readonly-root"
    readonly.mkdir()
    writable = tmp_path / "writable"
    writable.mkdir()
    cache_file = writable / "r3-cache.sqlite3"
    previous = os.getcwd()
    os.chmod(readonly, 0o555)
    try:
        os.chdir(readonly)
        _env(monkeypatch, url="postgresql://db.invalid/lumina", override=str(cache_file))
        assert graph_cache.database_path() == str(cache_file)
        assert graph_cache.put("U", "key", {"answer": "折射", "n": 2}) is True
        assert graph_cache.get("U", "key") == {"answer": "折射", "n": 2}
        assert graph_cache.get("U", "missing") is None
        assert graph_cache.put("U", "bad", {"x": "a" * (graph_cache.MAX_BYTES + 1)}) is False
        with closing(db.connect(str(cache_file))) as conn:
            assert conn.execute("SELECT COUNT(*) AS n FROM graph_insight_cache").fetchone()["n"] == 1
        if os.name != "nt":
            assert stat.S_IMODE(cache_file.stat().st_mode) == 0o600
        assert [p.name for p in readonly.iterdir()] == []
    finally:
        os.chdir(previous)
        os.chmod(readonly, 0o755)


def test_sqlite_dsn_uses_main_database_directory_and_memory_stays_memory(tmp_path, monkeypatch):
    main = tmp_path / "nested" / "lumina.sqlite3"
    _env(monkeypatch, url="sqlite:///" + str(main))
    assert graph_cache.database_path() == str(main.parent / "r3-cache.sqlite3")
    _env(monkeypatch, db_path=str(main))
    assert graph_cache.database_path() == str(main.parent / "r3-cache.sqlite3")
    monkeypatch.chdir(tmp_path)
    _env(monkeypatch, db_path="nested/relative.sqlite3")
    assert graph_cache.database_path() == str(tmp_path / "nested" / "r3-cache.sqlite3")
    for memory in ("sqlite:///:memory:", "sqlite://:memory:", ":memory:", "/:memory:"):
        _env(monkeypatch, url=memory)
        assert graph_cache.database_path() == ":memory:"
    _env(monkeypatch, db_path=":memory:")
    assert graph_cache.database_path() == ":memory:"
    _env(monkeypatch, url="postgresql://db.invalid/lumina", override=str(tmp_path / "explicit.sqlite3"))
    assert graph_cache.database_path() == str(tmp_path / "explicit.sqlite3")
    _env(monkeypatch, url="postgresql://db.invalid/lumina")
    assert graph_cache.database_path() == "/data/r3-cache.sqlite3"
