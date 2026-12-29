import json
import shutil
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path

import pytest

from deploy import backup_relay_auth as backup
from lumina.auth_accounts import SCHEMA

PASSPHRASE = "test-only-passphrase-2026"
SECRET = "test-only-signing-secret-with-at-least-32-bytes"


def run(*args):
    command = [sys.executable, str(Path(backup.__file__)), *map(str, args)]
    result = subprocess.run(command, capture_output=True, text=True, timeout=60, check=False)
    assert PASSPHRASE not in result.stdout + result.stderr
    assert SECRET not in result.stdout + result.stderr
    return result


@pytest.fixture
def auth_store(tmp_path):
    assert shutil.which("gpg"), "gpg is required for the real encryption drill"
    database = tmp_path / "auth.sqlite3"
    with closing(sqlite3.connect(database)) as conn:
        conn.executescript(SCHEMA)
        conn.execute("INSERT INTO auth_accounts (user_id,email,display_name,created_at,password_hash)"
                     " VALUES ('account-1','a@example.test','Learner','2026-01-01','hash')")
        conn.commit()
    secret = tmp_path / "secret"
    secret.write_text(SECRET)
    secret.chmod(0o600)
    passphrase = tmp_path / "passphrase"
    passphrase.write_text(PASSPHRASE)
    passphrase.chmod(0o600)
    return database, secret, passphrase


def test_real_gpg_backup_verify_restore_canary(auth_store, tmp_path):
    database, secret, passphrase = auth_store
    output = tmp_path / "backups"
    created = run("backup", "--auth-db", database, "--secret-file", secret,
                  "--output-dir", output, "--passphrase-file", passphrase)
    assert created.returncode == 0, created.stdout + created.stderr
    result = json.loads(created.stdout)
    archive = output / result["archive"]
    assert archive.stat().st_mode & 0o077 == 0
    assert SECRET.encode() not in archive.read_bytes()
    assert b"SQLite format 3" not in archive.read_bytes()
    checked = run("verify", "--archive", archive, "--passphrase-file", passphrase)
    assert checked.returncode == 0, checked.stdout + checked.stderr
    assert json.loads(checked.stdout)["accounts"] == 1
    target = tmp_path / "independent-restore"
    restored = run("restore", "--archive", archive, "--target", target, "--passphrase-file", passphrase)
    assert restored.returncode == 0, restored.stdout + restored.stderr
    assert target.stat().st_mode & 0o077 == 0
    assert (target / "signing.secret").stat().st_mode & 0o077 == 0
    assert (target / "signing.secret").read_text() == SECRET
    with closing(sqlite3.connect(target / "auth.sqlite3")) as original, closing(sqlite3.connect(database)) as expected:
        assert backup._account_snapshot(original) == backup._account_snapshot(expected)
    backup._canary((target / "signing.secret").read_bytes())
    assert run("restore", "--archive", archive, "--target", target,
               "--passphrase-file", passphrase).returncode == 2
    state = json.loads((output / ".backup-relay-auth-state.json").read_text())
    assert set(state) == {"last_backup_at", "last_verify_at", "last_restore_at"}


def test_wrong_passphrase_and_insecure_passphrase_file_fail_closed(auth_store, tmp_path):
    database, secret, passphrase = auth_store
    output = tmp_path / "backups"
    assert backup.backup(database, secret, output, passphrase)["ok"]
    archive = next(output.glob("*.gpg"))
    wrong = tmp_path / "wrong"
    wrong.write_text("incorrect-test-passphrase")
    wrong.chmod(0o600)
    checked = run("verify", "--archive", archive, "--passphrase-file", wrong)
    assert checked.returncode == 2
    assert json.loads(checked.stdout)["error"] == "gpg operation failed"
    passphrase.chmod(0o644)
    with pytest.raises(backup.BackupError, match="0600"):
        backup.verify(archive, passphrase)
