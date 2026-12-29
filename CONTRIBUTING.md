# Contributing to Attention

Thanks for helping improve Attention. The project is licensed under the MIT
License (see `LICENSE`).

## Development setup

Requirements: Python 3.12+, [uv](https://docs.astral.sh/uv/), Node.js 24+,
npm, and optionally Bun 1.3.5 for the desktop agent.

```sh
uv sync --extra pg
(cd web && npm ci && npm run build)
uv run uvicorn lumina.app:app --host 127.0.0.1 --port 8000
```

For a no-login UI demo or guest practice, open `/?api=mock#/learn`. For real
local development without `LUMINA_JWT_SECRET`, send the `X-User-Id: demo`
header (header dev mode; `#/learn?user=demo` in the frontend), or run the
optional `lumina.relay:app` auth/relay service. Desktop reads
`ATTENTION_DEFAULT_AUTH_SERVER` at runtime; it is unset unless provided (and
can be configured in the app). The Docker Compose stack in `deploy/` defines
three services: `lumina-app`, `postgres` and `livekit-server`.

Before a cloud model call, the outbound preview shows a metadata summary
(purpose, target service/model, version, counts and `context_hash`), not a
full-text diff. `attention-flow` is an inline visual block inside notes;
citation links come from PDF/web/video excerpts and the paper matrix.

Desktop development lives in `desktop/`:

```sh
(cd desktop && npm ci && npm run build && npm test && npm run test:agent)
```

Use isolated temporary storage (`LUMINA_DB`, `LUMINA_LIBRARY_DIR`,
`ATTENTION_AUTH_DB`) for experiments. Never commit secrets, private libraries,
user databases, or real user screenshots.

## Before opening a pull request

- Run `python3 deploy/verify_pg_sql.py` and pytest. Without system `gpg`, use the
  explicit filter `uv run pytest -W error -q -k "not gpg and not passphrase_file and not renamed_revoked_exp"`
  (2,093 pass; 3 host-gpg tests excluded); with `gpg` installed, plain
  `uv run pytest -W error -q` runs all 2,096 tests.
- Run `uv run --with ruff ruff check --select E9,F63,F7,F82,F401,F811,F841 lumina tests`
  (ruff is pulled transiently because it is not in `uv.lock`).
- For web changes run `(cd web && npm run typecheck && npm run build)`.
- For desktop changes run `(cd desktop && npm run build && npm test && npm run test:agent)`.
- Keep every added or modified text file at or under 600 lines.
- Add regression tests before changing behavior; keep legacy interfaces and the
  eight-table schema contract intact.

## Coding conventions

- Follow the existing Python, TypeScript, React, and CSS style of each area.
- Keep network I/O outside database transactions and respect `db.tx` locking
  for user writes and quota changes.
- Preserve local-first defaults: reading and note-taking must not start
  tutoring sessions or WebSockets.
- Use RFC 2606 example domains (`example.com`, `example.invalid`) in tests and
  documentation.

## Reporting security issues

Please do not open public issues for vulnerabilities. Follow `SECURITY.md`.
