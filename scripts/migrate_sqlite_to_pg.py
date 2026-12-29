#!/usr/bin/env python3
"""Offline snapshot migration. Freeze source writes before a real cutover."""

import argparse
import hashlib
import json
import math
import os
import sqlite3
import struct
import sys
from contextlib import closing, contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from lumina import db, schema_upgrade

TABLES = schema_upgrade.TABLES
LOCK = f"LOCK TABLE {', '.join(TABLES)} IN SHARE ROW EXCLUSIVE MODE"
COLUMNS = {t: {name: kind for name, kind, *_ in specs} for t, specs in schema_upgrade.EXPECTED.items()}
LEGACY = {t: dict(list(COLUMNS[t].items())[:n]) for t, n in schema_upgrade.BASE.items()}
V82 = {t: {name: kind for name, kind, *_ in specs} for t, specs in schema_upgrade.V3_82.items()}
KEYS = {"edges": ("user_id", "to_id", "prereq_key"), "study_days": ("user_id", "local_day")}


def order(table, collation):
    keys = KEYS.get(table, ("id",))
    return ", ".join(f'{k} COLLATE "{collation}"' for k in keys)


def select(table, collation="BINARY", schema=COLUMNS):
    return f"SELECT {', '.join(schema[table])} FROM {table} ORDER BY {order(table, collation)}"


def check_source(src):
    if [r[0] for r in src.execute("PRAGMA integrity_check")] != ["ok"]:
        raise ValueError("SQLite integrity_check failed")
    if src.execute("PRAGMA foreign_key_check").fetchone():
        raise ValueError("SQLite foreign_key_check failed")
    names = {r[0] for r in src.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
    if names == LEGACY.keys():
        schema = LEGACY
    elif names == COLUMNS.keys():
        counts = {t: len(src.execute(f"PRAGMA table_info({t})").fetchall()) for t in names}
        if all(counts[t] == len(V82[t]) for t in names):
            schema = V82
        elif all(counts[t] == len(COLUMNS[t]) for t in names):
            schema = COLUMNS
        else:
            raise ValueError("incompatible columns")
    else:
        raise ValueError("incompatible tables")
    for table, columns in schema.items():
        specs = schema_upgrade.EXPECTED[table][:len(columns)]
        info = src.execute(f"PRAGMA table_xinfo({table})").fetchall()
        keys = [r[1] for r in sorted(info, key=lambda r: r[5]) if r[5]]
        if (schema_upgrade.columns(src, table) != specs or len(info) != len(columns)
                or tuple(keys) != KEYS.get(table, ("id",))):
            raise ValueError(f"{table}: incompatible columns")
    checks = schema_upgrade.CHECKS if schema is COLUMNS else schema_upgrade.V3_82_CHECKS if schema is V82 else []
    if schema_upgrade.sqlite_checks(src) != checks:
        raise ValueError("incompatible CHECK constraints")
    if schema is not LEGACY and schema_upgrade.indexes(src) != schema_upgrade.INDEXES:
        raise ValueError("incompatible indexes")
    expected = [fk for fk in schema_upgrade.FOREIGN_KEYS if fk[0] in schema and fk[1] in schema
                and (schema is not LEGACY or fk[0] != "sources")]
    if schema_upgrade.foreign_keys(src) != expected:
        raise ValueError("incompatible foreign keys")


def legacy_projection(src, dump=None):
    report = {t: digest(t, src.execute(select(t, schema=LEGACY)), dump, LEGACY) for t in LEGACY}
    if dump:
        for table, expected in report.items():
            print(sql_check(table, expected, LEGACY), file=dump)
    return report


@contextmanager
def prepared(src):
    """Never ALTER the input file. Verify old bytes before and after upgrading its copy."""
    if src.execute("PRAGMA table_info(documents)").fetchone():
        counts = {t: len(src.execute(f"PRAGMA table_info({t})").fetchall()) for t in TABLES}
        if all(counts[t] == len(COLUMNS[t]) for t in TABLES):
            yield src  # already 84 columns
            return
        before = {t: digest(t, src.execute(select(t, schema=V82)), None, V82) for t in TABLES}
        with closing(db.connect(":memory:")) as copy:
            src.backup(copy)
            schema_upgrade.upgrade(copy)
            if {t: digest(t, copy.execute(select(t, schema=V82)), None, V82) for t in TABLES} != before:
                raise ValueError("legacy content changed")
            if copy.execute("SELECT count(*) FROM review_logs WHERE evidence_json<>'{}'").fetchone()[0]:
                raise ValueError("evidence_json default changed")
            if copy.execute("SELECT count(*) FROM documents WHERE ai_excluded<>0").fetchone()[0]:
                raise ValueError("ai_excluded default changed")
            yield copy
        return
    before = legacy_projection(src)
    with closing(db.connect(":memory:")) as copy:
        src.backup(copy)
        schema_upgrade.upgrade(copy)
        if legacy_projection(copy) != before:
            raise ValueError("legacy content changed")
        yield copy


def write_rows(src, table, schema=COLUMNS):
    if table != "documents":
        return src.execute(select(table, schema=schema))
    # Keep digest order independent from FK insertion order.
    cols = ", ".join(f"d.{name}" for name in schema[table])
    rows = src.execute("WITH RECURSIVE tree(id,depth) AS ("
                       "SELECT id,0 FROM documents WHERE parent_id IS NULL UNION ALL "
                       "SELECT d.id,depth+1 FROM documents d JOIN tree ON d.parent_id=tree.id)"
                       f" SELECT {cols} FROM tree JOIN documents d USING(id) ORDER BY depth,id").fetchall()
    if len(rows) != src.execute("SELECT count(*) FROM documents").fetchone()[0]:
        raise ValueError("document cycle or missing parent")
    return rows


def cell(value, kind):
    if value is None:
        return "-"
    if kind == "TEXT" and isinstance(value, str) and "\0" not in value:
        return value.encode("utf-8").hex()
    if kind == "INTEGER" and isinstance(value, int) and -(2**31) <= value < 2**31:
        return str(value)
    if kind == "BIGINT" and type(value) is int and -(2**63) <= value < 2**63:
        return str(value)
    if kind == "DOUBLE PRECISION" and isinstance(value, float) and math.isfinite(value):
        return struct.pack(">d", value).hex()
    raise ValueError(f"invalid PostgreSQL {kind}")


def literal(value):
    if value is None:
        return "NULL"
    if isinstance(value, str):
        # One expression even for thousands of lines. psql must not normalize CR/LF.
        if "\r" in value or "\n" in value:
            return f"convert_from(decode('{value.encode().hex()}', 'hex'), 'UTF8')"
        return "'" + value.replace("'", "''") + "'"  # standard_conforming_strings = on
    return repr(value)


def insert(table, values, schema=COLUMNS):
    return f"INSERT INTO {table} ({', '.join(schema[table])}) VALUES ({values}) ON CONFLICT DO NOTHING"


def digest(table, rows, dump=None, schema=COLUMNS):
    columns = schema[table]
    checksum = hashlib.sha256()
    count = 0
    for count, row in enumerate(rows, 1):
        fields = []
        for (name, kind), value in zip(columns.items(), row, strict=True):
            try:
                if name in KEYS.get(table, ("id",)) and value is None:
                    raise ValueError("NULL primary key")
                fields.append(cell(value, kind))
            except ValueError as exc:
                raise ValueError(f"{table}.{name} row {count}: {exc}") from exc
        checksum.update(hashlib.sha256("|".join(fields).encode("ascii")).digest())
        if dump:
            print(insert(table, ", ".join(map(literal, row)), schema) + ";", file=dump)
    return {"columns": list(columns), "rows": count, "sha256": checksum.hexdigest()}


def sql_check(table, expected, schema=COLUMNS):
    """Reproduce digest() in PG so replay over divergent rows aborts before COMMIT."""
    encodings = {
        "TEXT": "encode(convert_to({}, 'UTF8'), 'hex')",
        "INTEGER": "{}::text", "BIGINT": "{}::text",
        "DOUBLE PRECISION": "encode(float8send({}), 'hex')",
    }
    fields = [f"coalesce({encodings[kind].format(name)}, '-')" for name, kind in schema[table].items()]
    row = f"sha256(convert_to(concat_ws('|', {', '.join(fields)}), 'UTF8'))"
    hashes = f"string_agg({row}, ''::bytea ORDER BY {order(table, 'C')})"
    return f"""DO $verify$
BEGIN
  IF (SELECT count(*) <> {expected['rows']} OR
      encode(sha256(coalesce({hashes}, ''::bytea)), 'hex') <> '{expected['sha256']}' FROM {table})
  THEN RAISE EXCEPTION '{table} checksum mismatch'; END IF;
END $verify$;"""


def target_signatures():
    """Each record is compared as JSONB data. Preserve expression literals and positional key order."""
    for table, specs in schema_upgrade.EXPECTED.items():
        for ordinal, (name, kind, required, default) in enumerate(specs, 1):
            yield [table, "column", ordinal, name, kind, required, default or ""]
    for table, parent, local, remote, _ in schema_upgrade.FOREIGN_KEYS:
        yield [table, "f", local, parent, remote, True]
    for table, kind, keys in schema_upgrade.INDEXES[0]:
        yield [table, kind, keys, True]
    for table, clause in schema_upgrade.PG_CHECKS:
        yield [table, "c", clause, True]
    for sql in db.DDL:
        if "INDEX IF NOT EXISTS" in sql:
            # Match pg_get_indexdef without losing spaces inside COALESCE literals.
            head, columns = " ".join(sql.split()).replace(" IF NOT EXISTS", "").split("(", 1)
            definition = head + " USING btree (" + columns.replace(",", ", ").replace("''", "''::text")
            yield [head.split()[-1], "index", definition, True]


def sql_structure():
    """Direct and replay share one locked preflight. Only a completely empty target gets DDL."""
    records = ",\n      ".join(f"({literal(json.dumps(row))}::jsonb)" for row in target_signatures())
    tables = ", ".join(map(literal, sorted(TABLES)))
    ddl = ";\n    ".join(db.DDL)
    return f"""DO $structure$
BEGIN
  IF NOT EXISTS (SELECT FROM information_schema.tables WHERE table_schema=current_schema()) THEN
    {ddl};
  END IF;
  IF ARRAY(SELECT table_name::text FROM information_schema.tables WHERE table_schema=current_schema()
           ORDER BY table_name::text COLLATE "C") <> ARRAY[{tables}]
  THEN RAISE EXCEPTION 'incompatible target schema: tables'; END IF;
  {LOCK};
  IF EXISTS (
    WITH expected(signature) AS (VALUES {records}),
    constraints AS (
      SELECT t.relname AS tbl, c.* FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
      WHERE t.relnamespace=current_schema()::regnamespace AND t.relname IN ({tables})
    ), actual AS (
      SELECT jsonb_build_array(table_name,'column',ordinal_position,column_name,upper(data_type),
             is_nullable='NO',regexp_replace(coalesce(column_default,''),'::(text|bigint)$',''))
      FROM information_schema.columns WHERE table_schema=current_schema()
      UNION ALL
      SELECT jsonb_build_array(tbl,'f',conkey,confrelid::regclass::text,confkey,
             convalidated AND confdeltype='a' AND confupdtype='a' AND NOT condeferrable)
      FROM constraints WHERE contype='f'
      UNION ALL
      SELECT jsonb_build_array(tbl,contype::text,conkey,convalidated AND NOT condeferrable)
      FROM constraints WHERE contype IN ('p','u')
      UNION ALL
      SELECT jsonb_build_array(tbl,'c',pg_get_constraintdef(oid,true),convalidated)
      FROM constraints WHERE contype='c'
      UNION ALL
      SELECT jsonb_build_array(t.relname,'index',
             replace(pg_get_indexdef(i.indexrelid),' ON '||quote_ident(current_schema())||'.',' ON '),
             i.indisvalid AND i.indisready)
      FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid
      WHERE t.relnamespace=current_schema()::regnamespace AND t.relname IN ({tables})
        AND NOT EXISTS (SELECT FROM constraints WHERE conindid=i.indexrelid AND contype IN ('p','u'))
    )
    (SELECT * FROM actual EXCEPT ALL SELECT * FROM expected)
    UNION ALL (SELECT * FROM expected EXCEPT ALL SELECT * FROM actual)
  ) THEN RAISE EXCEPTION 'incompatible target schema: columns, keys, indexes or checks'; END IF;
END $structure$;"""


def verify_objects(src, root):
    """Hash private objects separately from the row manifest, without logging storage keys."""
    result = {}
    for table, key, length, sha in (("sources", "blob_key", "blob_bytes", "snapshot_hash"),
                                    ("annotations", "image_key", "image_bytes", "NULL")):
        for ident, path, size, digest in src.execute(
                f"SELECT id,{key},{length},{sha} FROM {table} WHERE {key} IS NOT NULL OR {length}<>0"):
            if root is None or not path or Path(path).is_absolute():
                raise ValueError(f"{table}: private object root and relative key required")
            file = (root / path).resolve(strict=True)
            if not file.is_relative_to(root.resolve()) or file.stat().st_size != size:
                raise ValueError(f"{table}: private object path or size mismatch")
            with file.open("rb") as data:
                value = hashlib.file_digest(data, "sha256").hexdigest()
            if table == "sources" and value != digest:
                raise ValueError("private source digest mismatch")
            result[table, ident] = value
    return result


def snapshot(src, dump=None, schema=COLUMNS):
    if dump:
        for sql in ("BEGIN", "SET LOCAL standard_conforming_strings = on",
                    "SET LOCAL client_encoding = 'UTF8'"):
            print(sql + ";", file=dump)
        print(sql_structure(), file=dump)
    manifest = {}
    for table in TABLES:
        ordered = table == "documents"
        manifest[table] = digest(table, src.execute(select(table, schema=schema)), None if ordered else dump, schema)
        if ordered:
            rows = write_rows(src, table, schema)
            if dump:
                for row in rows:
                    print(insert(table, ", ".join(map(literal, row)), schema) + ";", file=dump)
    if dump:
        for table, expected in manifest.items():
            print(sql_check(table, expected, schema), file=dump)
        print("COMMIT;", file=dump)
    return manifest


def export(src, path):
    manifest_path = Path(str(path) + ".manifest.json")
    # Never truncate the source, an earlier dump or an unrelated file.
    if path.exists() or manifest_path.exists():
        raise FileExistsError("output or manifest already exists")
    with NamedTemporaryFile("w", encoding="utf-8", dir=path.parent) as out:
        manifest = snapshot(src, out)
        out.flush()
        os.link(out.name, path)
    with manifest_path.open("x", encoding="utf-8") as out:
        print(json.dumps(manifest, indent=2), file=out)
    return manifest


def migrate(src, pg, expected):
    with db.tx(pg):
        pg.execute(sql_structure())
        with pg.raw.cursor() as cursor:
            for table, columns in COLUMNS.items():
                cursor.executemany(insert(table, ", ".join(["%s"] * len(columns))), write_rows(src, table))
        for table, columns in COLUMNS.items():
            with pg.raw.cursor(name="lumina_check") as cursor:
                cursor.execute(select(table, "C"))
                rows = (tuple(row[c] for c in columns) for row in cursor)
                if digest(table, rows) != expected[table]:
                    raise ValueError(f"{table}: checksum mismatch, rolling back")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sqlite", nargs="?", type=Path, default=os.getenv("LUMINA_DB", db.DEFAULT_DB))
    parser.add_argument("--dry-run", action="store_true", help="never connect to the target")
    parser.add_argument("--dump-sql", type=Path, help="new SQL file and adjacent .manifest.json")
    parser.add_argument("--pg-url", help="postgresql:// URL of a dedicated empty or matching target")
    parser.add_argument("--object-root", type=Path, help="private files associated with the SQLite snapshot")
    parser.add_argument("--target-object-root", type=Path, help="independent destination copy of private files")
    args = parser.parse_args(argv)
    if args.pg_url and not args.pg_url.startswith(("postgresql://", "postgres://")):
        parser.error("--pg-url must be a PostgreSQL URL")
    uri = args.sqlite.resolve(strict=True).as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as src:
        src.execute("BEGIN")  # one read-only snapshot including committed WAL pages
        check_source(src)
        with prepared(src) as ready:
            objects = verify_objects(ready, args.object_root)
            if objects:
                print(f"{len(objects)} private objects verified, SHA-256 "
                      + hashlib.sha256(repr(sorted(objects.items())).encode()).hexdigest(), file=sys.stderr)
                if args.target_object_root or (args.pg_url and not args.dry_run):
                    if verify_objects(ready, args.target_object_root) != objects:
                        raise ValueError("private object digest mismatch")
            expected = export(ready, args.dump_sql) if args.dump_sql else snapshot(ready)
            if args.pg_url and not args.dry_run:
                with closing(db.connect(args.pg_url)) as pg:
                    migrate(ready, pg, expected)
                print("PostgreSQL readback verified and committed", file=sys.stderr)
            print(json.dumps(expected, indent=2))


if __name__ == "__main__":
    main()
