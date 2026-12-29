"""Attention loopback-only SQLite sidecar. Set paths before importing Lumina."""

import argparse
import json
import multiprocessing
import os
from pathlib import Path
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", choices=["127.0.0.1"], default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--static-dir", type=Path)
    parser.add_argument("--apply-staged-backup", action="store_true")
    parser.add_argument("--rollback-staged-backup", action="store_true")
    parser.add_argument("--verify-staged-backup", action="store_true")
    parser.add_argument("--finalize-staged-backup", action="store_true")
    parser.add_argument("--candidate-id")
    parser.add_argument("--user-id")
    args = parser.parse_args()
    staged = [args.apply_staged_backup, args.rollback_staged_backup, args.finalize_staged_backup, args.verify_staged_backup]
    if any(staged):
        if sum(staged) != 1 or not args.candidate_id:
            parser.error("exactly one staged action and candidate id are required")
        if not getattr(sys, "frozen", False):
            sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        from scripts import backup_restore_v3 as backup
        try:
            if args.apply_staged_backup:
                result = backup.apply_staged_backup(args.data_dir, args.candidate_id, args.user_id)
            elif args.rollback_staged_backup:
                result = backup.rollback_staged_backup(args.data_dir, args.candidate_id)
            elif args.verify_staged_backup:
                result = backup.verify_staged_backup(args.data_dir, args.candidate_id)
            else:
                result = backup.finalize_staged_backup(args.data_dir, args.candidate_id)
        except Exception as exc:
            print(json.dumps({"ok": False, "error": str(exc) if isinstance(exc, backup.InvalidBackup) else type(exc).__name__}))
            return 2
        print(json.dumps(result, sort_keys=True))
        return 0
    if args.static_dir is None or not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")
    static = args.static_dir.expanduser().resolve()
    if not (static / "index.html").is_file():
        parser.error("static directory must contain index.html")
    data = args.data_dir.expanduser().resolve()
    database, library = data / "lumina.sqlite3", data / "library"
    if data.is_relative_to(static) or static.is_relative_to(data):
        parser.error("data and static directories must be separate")
    data.mkdir(mode=0o700, parents=True, exist_ok=True)
    for path in (database, library, *data.glob("lumina.sqlite3-*")):
        if path.is_symlink() or path.is_junction():
            parser.error("data files must stay inside the local directory")
    library.mkdir(mode=0o700, exist_ok=True)
    os.environ.pop("LUMINA_DATABASE_URL", None)
    os.environ.update(LUMINA_DB=str(database), LUMINA_LIBRARY_DIR=str(library), LUMINA_STATIC_DIR=str(static))
    # httpx can pick up a system proxy even without HTTP_PROXY on macOS.
    bypass = os.getenv("no_proxy") or os.getenv("NO_PROXY") or ""
    os.environ["no_proxy"] = os.environ["NO_PROXY"] = ",".join(filter(None, [bypass, "localhost", "127.0.0.1", "::1"]))
    # A developer's shell credentials must never silently enable direct paid calls.
    for key in tuple(os.environ):
        if key.startswith(("DASHSCOPE_", "OPENAI_", "BAILIAN_")) and not key.endswith("_EMBEDDING_MODEL"):
            del os.environ[key]

    if not getattr(sys, "frozen", False):
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import uvicorn
    from starlette.middleware.trustedhost import TrustedHostMiddleware
    from lumina.app import app

    local = TrustedHostMiddleware(app, allowed_hosts=[args.host, "localhost"], www_redirect=False)
    server = uvicorn.Server(uvicorn.Config(local, host=args.host, port=args.port,
                                          proxy_headers=False, access_log=False))
    if os.getenv("ATTENTION_PARENT_PIPE") == "1":
        from threading import Thread

        def watch_parent():
            try:
                os.read(0, 1)
            finally:
                server.should_exit = True

        Thread(target=watch_parent, daemon=True).start()
    server.run()


if __name__ == "__main__":
    multiprocessing.freeze_support()
    sys.exit(main())
