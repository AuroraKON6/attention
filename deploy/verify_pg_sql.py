"""Offline parity check. Run with Python 3.12+, no imports from the app or DB server."""

import ast
from contextlib import closing
from difflib import unified_diff
from pathlib import Path
import re
import sqlite3

HERE = Path(__file__).resolve().parent
TABLES = ("users", "sources", "nodes", "edges", "review_logs", "documents", "annotations", "study_days")

def sqlite_ddl() -> tuple[str, ...]:
    tree = ast.parse((HERE.parent / "lumina" / "db.py").read_text(encoding="utf-8"))
    [ddl] = [node.value for node in tree.body if isinstance(node, ast.Assign)
             and any(isinstance(t, ast.Name) and t.id == "DDL" for t in node.targets)]
    return ast.literal_eval(ddl)


def normalized(sql: str) -> list[str]:
    # Restricted syntax used here. Preserve quoted literals and dollar tags.
    tokens = re.findall(r"'(?:''|[^'])*'|--[^\n]*|\$\w+\$|\w+|\S", sql)
    words = (t.lower() if t.isidentifier() else t for t in tokens if not t.startswith("--"))
    return " ".join(words).replace(" ; ", ";\n").splitlines()


def verify_refund_sql() -> None:
    source = (HERE.parent / "lumina" / "entitlements.py").read_text(encoding="utf-8")
    compact = re.sub(r"\s+", "", source)
    if re.search(r"MAX\s*\(\s*[^)]+,", source):
        raise ValueError("PostgreSQL scalar MAX with two arguments is not supported")
    if "ai_used=CASEWHENai_used>0THENai_used-1ELSE0END" not in compact:
        raise ValueError("missing portable reservation refund SQL")
    if "WHEREid=?ANDai_day=?ANDai_used>0" not in compact:
        raise ValueError("refund must be pinned to its reservation billing day")


def verify(pg: str) -> None:
    verify_refund_sql()
    ddl = sqlite_ddl()
    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("PRAGMA foreign_keys=ON")
        for statement in ddl:
            db.execute(statement)
        names = tuple(r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY rowid"))
        if names != TABLES:
            raise ValueError(f"unexpected tables: {names}")
        columns = sum(len(db.execute(f"PRAGMA table_info({name})").fetchall()) for name in names)
        foreign_keys = sum(len({r[0] for r in db.execute(f"PRAGMA foreign_key_list({name})")}) for name in names)
        indexes = db.execute("SELECT count(*) FROM sqlite_master WHERE type='index' AND sql IS NOT NULL").fetchone()[0]
        if (columns, foreign_keys, indexes) != (84, 11, 8):
            raise ValueError(f"unexpected schema: {columns=} {foreign_keys=} {indexes=}")
    expected = "BEGIN;\n" + ";\n".join(ddl) + ";\nCOMMIT;"
    diff = list(unified_diff(normalized(expected), normalized(pg), "lumina/db.py",
                             "deploy/postgres_init.sql", n=1, lineterm=""))
    if diff:
        raise ValueError("schema drift:\n" + "\n".join(diff))
    print(f"PASS: {len(names)} tables, {columns} columns, {foreign_keys} FKs, {indexes} indexes and constraints match.")


if __name__ == "__main__":
    try:
        verify((HERE / "postgres_init.sql").read_text(encoding="utf-8"))
    except (ValueError, SyntaxError, sqlite3.Error, OSError) as error:
        raise SystemExit(f"FAIL: {error}") from error
