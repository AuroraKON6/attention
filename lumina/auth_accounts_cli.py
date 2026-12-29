"""Operator CLI core for invited accounts in the central auth SQLite database."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sqlite3
import secrets
import sys
from contextlib import suppress
from datetime import datetime, timezone

from . import auth_passwords, auth_server

PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
PASSWORD_LENGTH = 16
USERNAME_MAX = 32
LIST_FIELDS = ("username", "display_name", "role", "plan", "ai_unlimited", "disabled", "has_password", "is_test")


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def default_db_path() -> str:
    raw = os.getenv("ATTENTION_AUTH_DB", "").strip()
    if not raw:
        return str(Path.home() / ".attention-relay" / "auth.sqlite3")
    return raw if raw == ":memory:" else str(Path(raw).expanduser())


def generate_password(length: int = PASSWORD_LENGTH) -> str:
    return "".join(secrets.choice(PASSWORD_ALPHABET) for _ in range(length))


def open_db(path: str | None = None) -> sqlite3.Connection:
    target = path or default_db_path()
    if target != ":memory:":
        file_path = Path(target)
        file_path.parent.mkdir(parents=True, exist_ok=True)
        if not file_path.exists():
            os.close(os.open(file_path, os.O_CREAT | os.O_RDWR, 0o600))
        with suppress(OSError):
            os.chmod(file_path, 0o600)
    conn = sqlite3.connect(target, timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.executescript(auth_server.SCHEMA)
    auth_passwords.migrate(conn)
    from .auth_season import migrate as migrate_season
    migrate_season(conn)
    conn.commit()
    return conn


def validate_username(username: str) -> str:
    if not isinstance(username, str):
        raise ValueError("invalid username")
    value = username.strip()
    if len(value) > USERNAME_MAX or not auth_passwords.USERNAME_RE.fullmatch(value):
        raise ValueError("invalid username: start with lowercase letter, 2-32 chars [a-z0-9_.-]")
    return value


_validate_username = validate_username


def _identifier_conflict(conn: sqlite3.Connection, username: str, exclude_user_id: str | None = None) -> bool:
    rows = conn.execute(
        "SELECT user_id FROM auth_accounts WHERE lower(user_id)=lower(?) OR lower(username)=lower(?)"
        " OR lower(email)=lower(?) OR phone=?",
        (username, username, username, username),
    ).fetchall()
    return any(row["user_id"] != exclude_user_id for row in rows)


def _require_password(password: str | None, generated: bool) -> tuple[str, bool]:
    if bool(password) == bool(generated):
        raise ValueError("provide exactly one of --password or --generate-password")
    if generated:
        return generate_password(), True
    if not auth_passwords.valid_password(password):
        raise ValueError("password must be 1..256 characters")
    return password, False


def create_account(conn: sqlite3.Connection, *, username: str, display_name: str,
                   password: str, email: str | None = None, phone: str | None = None,
                   role: str = "user", plan: str = "free", ai_unlimited: bool = False) -> sqlite3.Row:
    username = validate_username(username)
    if conn.execute("SELECT 1 FROM auth_accounts WHERE lower(username)=lower(?)", (username,)).fetchone():
        raise ValueError("username already exists")
    if _identifier_conflict(conn, username):
        raise ValueError("username conflicts with an existing login identifier")
    if not auth_passwords.valid_password(password):
        raise ValueError("password must be 1..256 characters")
    if role not in ("user", "admin"):
        raise ValueError("invalid role")
    if plan not in ("free", "pro"):
        raise ValueError("invalid plan")
    email = email.strip().lower() if email else None
    phone = phone.strip() if phone else None
    user_id = "u_" + secrets.token_hex(6)
    conn.execute(
        "INSERT INTO auth_accounts (user_id,email,phone,display_name,role,is_test,disabled,created_at,"
        "plan,plan_until,username,password_hash,ai_unlimited,token_version)"
        " VALUES (?,?,?,?,?,0,0,?,?,NULL,?,?,?,1)",
        (user_id, email, phone, display_name.strip(), role, _iso_now(), plan, username,
         auth_passwords.hash_password(password), int(bool(ai_unlimited))),
    )
    conn.commit()
    return conn.execute("SELECT * FROM auth_accounts WHERE user_id=?", (user_id,)).fetchone()


def _require_account(conn: sqlite3.Connection, identifier: str) -> sqlite3.Row:
    if not isinstance(identifier, str) or not identifier.strip():
        raise ValueError("identifier required")
    value = identifier.strip()
    matches = auth_passwords.lookup_account_by_identifier(conn, value)
    if len(matches) == 1:
        return matches[0]
    if not matches:
        raise LookupError("account not found")
    ids = ", ".join(sorted(match["user_id"] for match in matches))
    raise LookupError(f"ambiguous identifier ({ids}); use exact user_id")


def set_password(conn: sqlite3.Connection, identifier: str, password: str) -> sqlite3.Row:
    if not auth_passwords.valid_password(password):
        raise ValueError("password must be 1..256 characters")
    row = _require_account(conn, identifier)
    conn.execute(
        "UPDATE auth_accounts SET password_hash=?, token_version=token_version+1 WHERE user_id=?",
        (auth_passwords.hash_password(password), row["user_id"]),
    )
    conn.commit()
    return conn.execute("SELECT * FROM auth_accounts WHERE user_id=?", (row["user_id"],)).fetchone()


def set_username(conn: sqlite3.Connection, identifier: str, username: str) -> sqlite3.Row:
    username = validate_username(username)
    row = _require_account(conn, identifier)
    clash = conn.execute("SELECT 1 FROM auth_accounts WHERE lower(username)=lower(?) AND user_id<>?",
                         (username, row["user_id"])).fetchone()
    if clash:
        raise ValueError("username already exists")
    if _identifier_conflict(conn, username, exclude_user_id=row["user_id"]):
        raise ValueError("username conflicts with an existing login identifier")
    conn.execute("UPDATE auth_accounts SET username=? WHERE user_id=?", (username, row["user_id"]))
    conn.commit()
    return conn.execute("SELECT * FROM auth_accounts WHERE user_id=?", (row["user_id"],)).fetchone()


def set_unlimited(conn: sqlite3.Connection, identifier: str, enabled: bool) -> sqlite3.Row:
    row = _require_account(conn, identifier)
    conn.execute("UPDATE auth_accounts SET ai_unlimited=? WHERE user_id=?",
                 (int(bool(enabled)), row["user_id"]))
    conn.commit()
    return conn.execute("SELECT * FROM auth_accounts WHERE user_id=?", (row["user_id"],)).fetchone()


def set_disabled(conn: sqlite3.Connection, identifier: str, disabled: bool) -> sqlite3.Row:
    row = _require_account(conn, identifier)
    if disabled:
        conn.execute("UPDATE auth_accounts SET disabled=1, token_version=token_version+1 WHERE user_id=?",
                     (row["user_id"],))
    else:
        conn.execute("UPDATE auth_accounts SET disabled=0 WHERE user_id=?", (row["user_id"],))
    conn.commit()
    return conn.execute("SELECT * FROM auth_accounts WHERE user_id=?", (row["user_id"],)).fetchone()


def purge_seeded_tests(conn: sqlite3.Connection) -> int:
    cursor = conn.execute("DELETE FROM auth_accounts WHERE is_test=1")
    conn.commit()
    return int(cursor.rowcount)


def list_accounts(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute(
        "SELECT username, display_name, role, plan, ai_unlimited, disabled, password_hash, is_test"
        " FROM auth_accounts ORDER BY COALESCE(LOWER(username), user_id), user_id"
    ).fetchall()
    return [{
        "username": row["username"],
        "display_name": row["display_name"],
        "role": row["role"],
        "plan": row["plan"],
        "ai_unlimited": bool(row["ai_unlimited"]),
        "disabled": bool(row["disabled"]),
        "has_password": bool(row["password_hash"]),
        "is_test": bool(row["is_test"]),
    } for row in rows]


def _print_table(rows: list[dict]) -> None:
    widths = {key: len(key) for key in LIST_FIELDS}
    rendered = []
    for row in rows:
        values = {key: ("yes" if row[key] else "no") if isinstance(row[key], bool)
                  else ("-" if row[key] is None else str(row[key])) for key in LIST_FIELDS}
        for key, value in values.items():
            widths[key] = max(widths[key], len(value))
        rendered.append(values)
    header = "  ".join(key.ljust(widths[key]) for key in LIST_FIELDS)
    print(header)
    print("  ".join("-" * widths[key] for key in LIST_FIELDS))
    for values in rendered:
        print("  ".join(values[key].ljust(widths[key]) for key in LIST_FIELDS))


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Manage Attention invited accounts")
    parser.add_argument("--db", default=None, help="SQLite auth DB path (default: ATTENTION_AUTH_DB)")
    parser.add_argument("--json", action="store_true", dest="as_json", help="JSON output for list")
    sub = parser.add_subparsers(dest="command", required=True)

    create = sub.add_parser("create")
    create.add_argument("--username", required=True)
    create.add_argument("--display-name", required=True)
    create.add_argument("--email")
    create.add_argument("--phone")
    create.add_argument("--role", choices=("user", "admin"), default="user")
    create.add_argument("--plan", choices=("free", "pro"), default="free")
    create.add_argument("--ai-unlimited", action="store_true")
    create.add_argument("--password")
    create.add_argument("--generate-password", action="store_true")

    password = sub.add_parser("set-password")
    password.add_argument("--identifier", required=True)
    password.add_argument("--password")
    password.add_argument("--generate-password", action="store_true")

    username = sub.add_parser("set-username")
    username.add_argument("--identifier", required=True)
    username.add_argument("--username", required=True)

    unlimited = sub.add_parser("set-unlimited")
    unlimited.add_argument("--identifier", required=True)
    state = unlimited.add_mutually_exclusive_group(required=True)
    state.add_argument("--on", action="store_true")
    state.add_argument("--off", action="store_true")

    for name in ("disable", "enable"):
        cmd = sub.add_parser(name)
        cmd.add_argument("--identifier", required=True)

    sub.add_parser("purge-seeded-tests")
    listing = sub.add_parser("list")
    listing.add_argument("--json", action="store_true", dest="list_json", default=None)
    return parser


def main(argv: list[str] | None = None) -> int:
    raw = list(sys.argv[1:] if argv is None else argv)
    db_arg = None
    for index, item in enumerate(raw):
        if item == "--db" and index + 1 < len(raw):
            db_arg = raw[index + 1]
            del raw[index:index + 2]
            break
        if item.startswith("--db="):
            db_arg = item.split("=", 1)[1]
            del raw[index]
            break
    args = _parser().parse_args(raw)
    if args.db is None and db_arg is not None:
        args.db = db_arg
    try:
        conn = open_db(args.db)
    except (OSError, sqlite3.Error) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    try:
        if args.command == "create":
            password, generated = _require_password(args.password, args.generate_password)
            row = create_account(conn, username=args.username, display_name=args.display_name,
                                 password=password, email=args.email, phone=args.phone,
                                 role=args.role, plan=args.plan, ai_unlimited=args.ai_unlimited)
            print(f"created {row['username']} ({row['user_id']})")
            if generated:
                print(f"password: {password}")
        elif args.command == "set-password":
            password, generated = _require_password(args.password, args.generate_password)
            row = set_password(conn, args.identifier, password)
            print(f"password updated for {row['username'] or args.identifier} (token_version={row['token_version']})")
            if generated:
                print(f"password: {password}")
        elif args.command == "set-username":
            row = set_username(conn, args.identifier, args.username)
            print(f"username updated for {row['user_id']}: {row['username']}")
        elif args.command == "set-unlimited":
            row = set_unlimited(conn, args.identifier, bool(args.on))
            print(f"ai_unlimited={'on' if row['ai_unlimited'] else 'off'} for {row['username'] or args.identifier}")
        elif args.command in ("disable", "enable"):
            row = set_disabled(conn, args.identifier, args.command == "disable")
            print(f"{'disabled' if row['disabled'] else 'enabled'} {row['username'] or args.identifier}")
        elif args.command == "purge-seeded-tests":
            count = purge_seeded_tests(conn)
            if args.as_json:
                print(json.dumps({"deleted": count}))
            else:
                print(f"deleted {count} seeded test accounts")
        elif args.command == "list":
            rows = list_accounts(conn)
            as_json = args.list_json if getattr(args, "list_json", None) is not None else args.as_json
            if as_json:
                print(json.dumps(rows, ensure_ascii=False, indent=2))
            else:
                _print_table(rows)
        return 0
    except (ValueError, LookupError, sqlite3.IntegrityError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    finally:
        conn.close()
