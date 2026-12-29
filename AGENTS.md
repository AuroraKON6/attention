# Attention

- Public repository `AuroraKON6/attention`, licensed under the MIT License (`LICENSE`).
- Python 3.12+, FastAPI, SQLite or PostgreSQL 15. Web uses React, TypeScript, Vite and CodeMirror 6.
- API and storage contracts: [v3 contract](docs/V3_BLUEPRINT_CONTRACT.md). Runtime entry points and feature map: [FEATURE_MAP.md](FEATURE_MAP.md).
- Before committing run `./verify v3-unified --base v1.4.2-clean.0`. It needs uv, npm, Docker, Chrome and HTTPS access to public RFC sites.
- Keep added or modified text files at or under 600 lines. Regenerate build outputs (`web/dist`, `node_modules`, `.venv`) with build commands instead of editing them.
- Production uses JWT. Never commit secrets, private libraries, user databases or real user screenshots. Use isolated temporary storage for tests and migration drills.
- Respect `db.tx` locking for user writes and quota changes. Reserve daily quota before calling external models; keep network I/O outside transactions.
- Keep legacy interfaces and eight-table migration checks. Default reading and note-taking must not start tutoring or WebSockets. Add regression tests before changing behavior.
