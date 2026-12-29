<p align="center">
  <img src="docs/assets/logo-peak.svg" width="116" alt="Attention 01-Peak logo" />
</p>

<h1 align="center">Attention</h1>

<p align="center"><strong><em>attention is all we need</em></strong></p>

<p align="center">
  A local-first study workspace that turns reading, notes and review into one traceable loop —
  papers, PDFs, videos and your own writing stay on your device, with AI as an explicit, auditable assistant.
</p>

<p align="center">
  <a href="https://github.com/AuroraKON6/attention"><img alt="Source v1.4.2" src="https://img.shields.io/badge/source-v1.4.2-c96442?style=flat-square" /></a>
  <a href="LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-217058?style=flat-square" /></a>
  <img alt="Platforms" src="https://img.shields.io/badge/platform-macOS%20arm64%20%C2%B7%20Windows%20x64-574e46?style=flat-square" />
  <img alt="Stack" src="https://img.shields.io/badge/stack-Python%203.12%20%C2%B7%20React%2019%20%C2%B7%20Electron-535c98?style=flat-square" />
  <img alt="Tests" src="https://img.shields.io/badge/tests-2%2C096%2B-736960?style=flat-square" />
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#why-attention">Why Attention</a> ·
  <a href="#feature-tour">Feature Tour</a> ·
  <a href="#install-and-build-v142">Install &amp; build</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#local-development">Development</a> ·
  <a href="#self-hosting">Self-hosting</a> ·
  <a href="#license--acknowledgements">License</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/01-today-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/01-today-light.png" />
    <img src="docs/assets/01-today-light.png" width="100%" alt="Attention Today dashboard — light and dark themes: smart rail, Today hero, Pomodoro timer, daily reflection and yearly activity heatmap" />
  </picture>
</p>

## Why Attention

- **Local-first by construction.** Notes, sources, reviews and study days live in an eight-table
  SQLite database with a private library folder. There is no required cloud account or hosted
  backend. Desktop runs a loopback-only sidecar (`127.0.0.1`, random port, per-launch JWT secret)
  and keeps every file under your user data directory.
- **Reading and writing come first.** Default reading and note-taking never start tutoring,
  WebSockets or heavy animation. Companion supervision, 3D companions and AI are opt-in.
- **AI is explicit, auditable and optional.** Local extractive search works without any model.
  When you choose a cloud model, a same-source outbound preview first shows a metadata summary
  (purpose, target service/model, version, character and image/speech counts, `context_hash`) for
  confirmation — not a full-text diff. Confirmed calls are kept in a redacted audit ring and never
  include notes marked **AI-invisible**.
- **Everything traces back to the source.** PDF box selections, web/video excerpts and paper-matrix
  cells keep citation links that jump back to the exact page, rectangle, timestamp or passage;
  `attention-flow` diagrams are inline visual blocks embedded in notes.
- **Privacy has a physical switch.** Per-note `ai_excluded` locks cascade to descendants and derived
  sources. Locked material is invisible to search reranking, Studio, Vibe, concepts, gloss, graph
  insight, strict quiz, the agent and outbound preview — returning the same 404 as a missing item.
- **Engineering discipline against bit-rot.** A fixed eight-table, 84-column, 11-foreign-key,
  8-index schema verified on SQLite and PostgreSQL; text files capped at 600 lines; cold-start
  gzip budgets enforced by tests; 2,096 backend tests, 193 desktop tests, 15 agent tests and a
  suite of real Chrome end-to-end checks.

## Feature Tour

### 1 · Read anything, cite everything

<table>
<tr>
<td width="58%"><img src="docs/assets/02-reader-pdf-citation-light.png" alt="Workbench split view: PDF formula box-selection next to a Markdown note with KaTeX, wikilinks and a citation card that jumps back to page 2" /></td>
<td width="42%">

- **Three readers in one workbench:** PDF.js reader (up to 1,000 pages), a clean article reader
  with SSRF-guarded fetching, and official Bilibili / YouTube embeds with timestamped cues.
- **Box-select formulas and figures** on a PDF page to crop them into a citation card with
  normalized rectangles; clicking the card jumps back to the page and highlights the exact box.
- **Markdown + CodeMirror 6** with live preview, KaTeX math, `[[wikilinks]]`, inline citation
  cards, ink annotations and local drafts.
- **`attention-flow` diagrams** are inline visual blocks inside notes: validated JSON fenced blocks
  with an inline SVG preview and a fullscreen React Flow editor (auto-layout, undo/redo, SVG/PNG
  export).

</td>
</tr>
</table>

<p align="center">
  <img src="docs/assets/03-notes-flowchart-dark.png" width="100%" alt="Dark theme fullscreen attention-flow editor with a compact seven-node Transformer flowchart, readable edge labels and SVG/PNG export buttons" />
</p>

### 2 · Today: rhythm, reflection and review

See the hero image above — the Today dashboard in both light and dark themes.

- **Today hero** picks the next action: due reviews, the current plan item, or your most recent note.
- **Pomodoro + Electron mini timer:** 25/5, 45/10 and 50/10 presets, ambient mixer tracks, and a
  frameless **280×112** always-on-top mini timer that follows you across routes.
- **Daily reflection:** five states (great / steady / calm / tired / stressed) and one 280-character
  line, with a read-only reflection calendar and optimistic concurrency. Reflection never changes
  check-in or heatmap levels.
- **Yearly activity heatmap** aggregates focus, reviews, notes and annotations, with streaks.
- **Three supervision modes:** free, gentle (automatic check-in) and strict (a two-minute
  original-material question must pass before check-in).
- **FSRS-6 spaced repetition** with 21 fixed weights, a 90% retention target, ratings 1–4,
  previewed intervals and a review calendar.

### 3 · Full-library AI & Vibe Learning

<table>
<tr>
<td width="42%">

- **`#/index` searches four channels** — notes, sources, course nodes and excerpts — with BM25+
  hybrid ranking and an optional embedding reranker (50/50 rank-1 on the search benchmark).
- **Answer with citations** across four effort levels, with cloud models, local extractive
  answers, read-aloud TTS and voice dictation.
- **Vibe Learning** streams structured blocks: interactive sanitized SVG diagrams, step-through
  explanations, comparative tables, formulas, trees, timelines, flows and more (13 view kinds).
- **Recall and retell:** explain the model in your own words; Vibe draws “your model” next to the
  corrected one, keeps a learning map, and can save the whole session as a note.

</td>
<td width="58%"><img src="docs/assets/06-vibe-diagram-dark.png" alt="Dark theme Vibe Learning session about scaled dot-product attention with an SVG architecture diagram, step controls and library citations" /></td>
</tr>
</table>

### 4 · Studio: ten creation formats, native `.pptx`

<table>
<tr>
<td width="58%"><img src="docs/assets/04-studio-mindmap-light.png" alt="Light theme Studio showing a collapsible Transformer mind map with node detail, export SVG/PNG controls and the ten-tool workbench behind it" /></td>
<td width="42%">

- **Ten Studio formats:** audio overview, slides, video overview, mind map, report, flashcards,
  quiz, infographic, website and comic.
- **Collapsible mind maps** with pan/zoom, node detail, “ask about this node” and SVG/PNG export.
- **16:9 editorial or illustrated slides** with outline editing, speaker notes and **native,
  editable `.pptx` export** — real OOXML shapes and text runs (not slide screenshots), seven
  layouts, four palettes.
- **Permanently free offline exports** for flashcards and quizzes: single-file self-test HTML and
  Anki TSV. Confirmed cards can also enroll into FSRS-6.

</td>
</tr>
</table>

### 5 · Paper suite (v1.4.2): stage gate, three-pass reading, evidence matrix

<table>
<tr>
<td width="42%">

- **Learning-stage gate:** five stages (`general`, `middle_high`, `exam_self`, `undergrad`,
  `grad_research`). The paper suite unlocks only for `undergrad` and `grad_research`; the API
  rejects every other combination with `422 invalid_learning_profile`.
- **Three-pass reading template** (quick triage → method and evidence critique → reproduction),
  inserted from the note toolbar with one-step undo and frontmatter protection.
- **Read-only evidence matrix** across a folder: bounded to 30 notes, 8 citations per cell and a
  512 KiB response, using a read snapshot that never mutates notes. Verified PDF citations open
  the exact annotation; foreign or missing citations stay unverified. Exports byte-identical
  Markdown.

</td>
<td width="58%"><img src="docs/assets/05-paper-matrix-light.png" alt="Light theme read-only paper evidence comparison matrix with three synthetic papers, pass badges, verified PDF citation controls, unverified chips and an export .md button" /></td>
</tr>
</table>

### 6 · Eleven original themes, a clean sign-in, and guest practice

- **11 built-in skins:** the default warm paper plus ten original procedural backgrounds —
  MatrixCascade, SignalGrid, OrbitalDots, ContourLines, AuroraVeil, SilkFibers, PrismWaves,
  HarmonicGrid, LightSlats and StarfieldText — each with light/dark palettes, page scopes
  (`index`, `learn`, `graph`, `today`, `review`), overlay opacity and blur controls.
- **Custom local background:** PNG/JPEG/WebP up to 30 MB, downscaled to 1920 px and compressed to
  a JPEG data URL under 1.8 MB, stored per account on your device.
- **Clean MIT sign-in:** split authentication gate with the original pure-SVG/CSS 01-Peak
  brand hero (five prisms, rainbow refraction, orbital rings). No video reels, no remote assets.
- **Try before signing in:** the guest practice mode runs deterministic cloze/reveal/export drills
  locally with zero learning API or WebSocket traffic.

<p align="center">
  <img src="docs/assets/07-auth-brand-light.png" width="100%" alt="Attention light theme sign-in gate with the original 01-Peak SVG brand hero, OTP/password/register tabs, guest practice entry and clean server status" />
</p>

## Install and build v1.4.2

This repository is the **clean MIT source** of Attention at its **v1.4.2 functional baseline**;
everything needed to build and run the web app, local backend and Electron desktop shell is here.
Earlier prebuilt `v1.4.2` installers published on `AuroraKON6/attention-releases` predate the
open-source clean-room rewrite and were produced from the earlier private repository (`78b379e`).
They are not clean MIT builds and are not recommended. Clean, **Ed25519-signed** packages will be
published to `AuroraKON6/attention-releases` starting with the first clean release tag (`v1.4.3`
and later).

### Build from source (recommended)

- **Web + local backend:** follow [Local development](#local-development) — `uv sync`, build
  `web/` with Vite, and run `uv run uvicorn lumina.app:app`. Reading, notes and review work
  without an account or any external model.
- **Desktop (macOS arm64 / Windows x64):** build the sidecar, agent and Electron shell with
  `desktop/scripts/build_mac.sh` or `desktop/scripts/build_windows.ps1` (see [Desktop](#desktop)).
  Outputs land in `desktop/dist/` as `Attention-1.4.2-arm64.dmg`,
  `Attention-1.4.2-arm64-mac.zip`, `Attention-Setup-1.4.2-x64.exe` and
  `Attention-1.4.2-x64-win.zip`.

### Update signing mechanism

The bundled updater keeps its **Ed25519** trust chain for future clean releases. `latest.json` is
signed with a detached Ed25519 signature (`latest.json.sig`, Base64 of the 64-byte signature). The
public key is compiled into the desktop main process at `desktop/src/updatePublicKey.ts`
(`UPDATE_PUBLIC_KEY_SPKI_B64`, Ed25519 SPKI DER, Base64) — there is no runtime override. The
updater verifies the manifest signature before reading it, then verifies each artifact's SHA-256
and size; `mandatory`/`min_version` floors are honoured even when the feed is unreachable. The
default feed stays
`https://github.com/AuroraKON6/attention-releases/releases/latest/download/latest.json`.

> **Platform notes.** macOS builds are **ad-hoc signed and not notarized** (`identity: "-"`); on
> first launch use Finder → Open (or System Settings → Privacy & Security → Open Anyway). Windows
> builds are **not code-signed** with a commercial certificate, so SmartScreen may show an
> “Unknown publisher” prompt. Source builds target macOS arm64 and Windows x64.

**Offline & PWA note.** The desktop app is the offline mode: after a successful online sign-in,
an encrypted identity snapshot (bound to the exact auth origin) allows an explicit “enter local
data” flow when the network fails. Notes, PDFs and review remain usable; AI is disabled offline.
The web manifest makes the app installable, and `web/public/sw.js` handles notification clicks
only — it is not an offline app-shell cache.

## Architecture

```mermaid
flowchart LR
  subgraph Device["Your device (desktop)"]
    Electron["Electron 45 shell<br/>mini Pomodoro · updater · safeStorage"]
    UI["React 19 + Vite UI<br/>CodeMirror 6 · PDF.js · Studio · Vibe"]
    Sidecar["FastAPI sidecar (PyInstaller)<br/>127.0.0.1 random port · per-launch JWT"]
    DB[("SQLite — 8 tables<br/>notes · sources · reviews · study_days")]
    Blobs[("Private library folder<br/>PDFs · crops · audio")]
    Electron --> UI
    Electron -->|"spawn + IPC"| Sidecar
    UI -->|"same-origin / JWT"| Sidecar
    Sidecar --> DB
    Sidecar --> Blobs
  end
  subgraph SelfHost["Optional self-host"]
    App["lumina.app:app<br/>FastAPI + static web/dist"]
    PG[("PostgreSQL 15<br/>or SQLite")]
    Relay["lumina.relay:app<br/>auth · OpenAI-compatible proxy · rate limits"]
    App --> PG
    UI -.->|"explicit outbound only"| Relay
    Relay -.->|"Bearer relay token"| Provider["Your model provider"]
  end
  Electron -.->|"Ed25519-signed latest.json"| Feed["AuroraKON6/attention-releases"]
```

- **One process, two databases.** `lumina.app:app` serves the API and the built `web/dist`; SQLite
  is the default, PostgreSQL 15 is supported via `LUMINA_DATABASE_URL`. Writes use `db.tx`
  (`BEGIN IMMEDIATE` on SQLite, user-row `FOR UPDATE` on PostgreSQL); read snapshots use
  `db.read_tx`.
- **Eight-table core:** `users`, `sources`, `nodes`, `edges`, `review_logs`, `documents`,
  `annotations`, `study_days` — **8 tables, 84 columns, 11 foreign keys, 8 indexes**, verified by
  `deploy/verify_pg_sql.py`.
- **Optional relay & auth:** `lumina.relay:app` is a single-process gateway providing central
  auth (`/auth/*`, password login + optional OTP email/SMS, invite-only mode, self-register
  switches, 90-day season keys, BYOK unlock codes, separate auth DB) and an OpenAI-compatible
  proxy (`/relay/*`, per-token 120 req/min and concurrency 8, key masking). Self-hosting it is
  optional; desktop can also run local AI mode or BYOK.
- **Agent:** `attention-agent` v1.1.0 is an original headless agent bundle (Bun 1.3.5, Read /
  Glob / Grep tools plus bundled ripgrep, MIT dependencies only) used for file/folder agent runs
  in relay mode; it is not available in BYOK mode.

```text
.
├── lumina/        Python 3.12 FastAPI backend — 8-table DB, readers, search, FSRS-6, Studio, Vibe, paper suite, relay/auth
├── web/           React 19 + TypeScript + Vite 8 web app — CodeMirror 6 editor, PDF.js, Studio, Vibe, 11 backgrounds
├── desktop/       Electron 45 shell — sidecar control, mini Pomodoro, Ed25519 updater, backup/restore, agent build
├── deploy/        Dockerfile, docker-compose.yml, Caddyfile, PostgreSQL DDL and verification scripts
├── docs/          Architecture contracts, cloud-ops runbook, benchmarks and README screenshots (docs/assets/)
├── tests/         2,096 pytest tests (SQLite + PostgreSQL, schema, auth, paper suite, Studio, Vibe)
├── web/scripts/   Chrome end-to-end suites, unit checks and the deterministic README capture script
├── scripts/       Release signing, backup/restore, account management and verification helpers
└── verify         Unified local gate: sync → ci → ruff → tsc → vite build → lab/coord/live/pytest → Chrome E2E
```

## Local development

Requirements: **Python 3.12+** with [uv](https://docs.astral.sh/uv/), **Node.js 24+** / npm,
Docker (optional, for PostgreSQL/live checks), Google Chrome (for browser E2E), and Bun 1.3.5 for
building the desktop agent.

### Backend + web on one origin

```sh
uv sync
(cd web && npm ci && npm run build)
LUMINA_LIBRARY_DIR="$HOME/.attention/library" \
LUMINA_JWT_SECRET="$(openssl rand -base64 32)" \
  uv run uvicorn lumina.app:app --host 127.0.0.1 --port 8000
```

Open `http://127.0.0.1:8000/#/learn`. For a no-login UI demo or guest practice, open
`http://127.0.0.1:8000/?api=mock#/learn` (mock API plus guest practice, no account). For real local
development without `LUMINA_JWT_SECRET`, send the `X-User-Id: demo` header (header dev mode;
`#/learn?user=demo` in the frontend), or run the optional `lumina.relay:app` auth/relay service
described below. For PostgreSQL, add `--extra pg` and set
`LUMINA_DATABASE_URL=postgresql://lumina:password@127.0.0.1:5432/lumina`, then check the schema:

```sh
python3 deploy/verify_pg_sql.py   # PASS: 8 tables, 84 columns, 11 FKs, 8 indexes
curl -s http://127.0.0.1:8000/health
```

### Frontend

```sh
cd web
npm ci
npm run dev            # Vite on 5173; /api proxies to LUMINA_BACKEND (default http://127.0.0.1:8000)
npm run typecheck      # tsc -b
npm run build          # tsc -b && vite build → web/dist
```

### Desktop

```sh
(cd web && npm ci && npm run build)
uv run --frozen --python 3.13 --with pyinstaller==6.22.3 python -m PyInstaller --noconfirm --clean desktop/attention-backend.spec
node desktop/scripts/build_agent.mjs --platform darwin-arm64   # or win32-x64, builds the original attention-agent
(cd desktop && npm ci && npm run build && npm test && npm run test:agent)
bash desktop/scripts/build_mac.sh                              # macOS arm64: DMG + ZIP
./desktop/scripts/build_windows.ps1                            # Windows x64: NSIS + ZIP (PowerShell)
```

`desktop/scripts/build_mac.sh` and `build_windows.ps1` run the web build, PyInstaller sidecar,
agent build, desktop tests and electron-builder; artifacts land in `desktop/dist/` as
`Attention-1.4.2-arm64.dmg`, `Attention-1.4.2-arm64-mac.zip`, `Attention-Setup-1.4.2-x64.exe` and
`Attention-1.4.2-x64-win.zip`.

### Tests and verification

```sh
uv run pytest -W error -q -k "not gpg and not passphrase_file and not renamed_revoked_exp"   # without gpg: 2,093 pass + 3 host-gpg tests excluded by this filter; with gpg, plain `uv run pytest -W error -q` runs all 2,096
uv run --with ruff ruff check --select E9,F63,F7,F82,F401,F811,F841 lumina tests
python3 deploy/verify_pg_sql.py
(cd web && node scripts/test_vibe_parser.mjs && node scripts/test_rich_text.mjs)
(cd web && node scripts/e2e_v142_paper_matrix.mjs --real-server)
(cd web && node scripts/e2e_v142_readme_assets.mjs)   # regenerates docs/assets screenshots deterministically
./verify v3-unified --base v1.4.2-clean.0             # full gate; needs uv, npm, Docker, Chrome, HTTPS to public RFC sites
```

`./verify v3-unified` runs `uv sync --frozen --extra pg`, `npm ci`, ruff, `tsc -b`, Vite build,
interactive lab and reader-coordinate checks, the full pytest suite, DDL verification, live
SQLite/PostgreSQL E2E closures, pedagogy/search/streaming benchmarks, chaos and Docker-ops
checks, and the Chrome suites (`e2e_v3_unified`, `e2e_v31_unified`). It also enforces the
600-line cap on changed text files.

The README screenshots are generated by `web/scripts/e2e_v142_readme_assets.mjs`: it starts a real
local Uvicorn server with a temporary SQLite database and loopback-only model stub, seeds
synthetic Transformer / attention study data (no real people, phone numbers or private hosts),
captures all eight views at 2× density, compresses them with Pillow, and cleans up its temporary
directory.

## Self-hosting

The Docker Compose stack in `deploy/` defines three services — `lumina-app`, `postgres` and
`livekit-server` — serving the app, PostgreSQL and the optional LiveKit voice server. Ports bind
to loopback until you put a TLS reverse proxy in front (see `deploy/Caddyfile`).

```sh
export LIVEKIT_API_KEY="$(openssl rand -hex 16)"
export LIVEKIT_API_SECRET="$(openssl rand -hex 32)"
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export LUMINA_JWT_SECRET="$(openssl rand -base64 32)"
docker compose -f deploy/docker-compose.yml up --build
```

The container is read-only, runs as non-root UID 10001, drops all capabilities and stores data in
the `/data` volume. Without Docker:

```sh
uv sync --extra pg
LUMINA_LIBRARY_DIR=/var/lib/attention/library LUMINA_JWT_SECRET=... \
LUMINA_DATABASE_URL=postgresql://lumina:password@db.example.com:5432/lumina \
  uv run --extra pg uvicorn lumina.app:app --host 127.0.0.1 --port 8000
```

### Optional relay and authentication server

```sh
export ATTENTION_RELAY_HOST=127.0.0.1 ATTENTION_RELAY_PORT=8814
export ATTENTION_RELAY_TOKEN="$(openssl rand -base64 32)"
export DASHSCOPE_API_KEY="sk-placeholder"        # or OPENAI_BASE_URL / OPENAI_API_KEY / OPENAI_MODEL
export ATTENTION_AUTH_DB="$HOME/.attention-relay/auth.sqlite3"
export ATTENTION_AUTH_SECRET="$(openssl rand -base64 32)"
uv run uvicorn lumina.relay:app --host 127.0.0.1 --port 8814 --no-access-log --no-proxy-headers
curl -s http://127.0.0.1:8814/relay/health
```

Auth identity lives in its own SQLite database, separate from the learning schema. Account
management is available through `scripts/manage_accounts.py` / `lumina/auth_accounts_cli.py`.
Test-account seeding is **off by default**; enable `ATTENTION_AUTH_SEED_TEST_ACCOUNTS=true` only
in isolated development or E2E environments. Desktop reads `ATTENTION_DEFAULT_AUTH_SERVER` at
runtime; it is unset by default, so the app asks you to configure the server URL (there is no
hardcoded personal host).

### Configuration

Copy [`.env.example`](.env.example) and replace every placeholder. Core variables:

| Variable | Purpose | Safe example |
| --- | --- | --- |
| `ATTENTION_DEFAULT_AUTH_SERVER` | Default auth origin read by the desktop app at runtime; unset → ask user to configure | `https://auth.example.com` |
| `LUMINA_DB` / `LUMINA_DATABASE_URL` | SQLite file path, or PostgreSQL 15 URL (overrides `LUMINA_DB`) | `/data/lumina.sqlite3` / `postgresql://lumina:CHANGE_ME@db.example.com:5432/lumina` |
| `LUMINA_LIBRARY_DIR` | Private source/blob directory | `/data/library` |
| `LUMINA_STATIC_DIR` | Built `web/dist` served by FastAPI | `/app/web/dist` |
| `LUMINA_JWT_SECRET` | HS256 signing secret; non-empty enables JWT mode | `openssl rand -base64 32` |
| `OPENAI_BASE_URL` · `OPENAI_API_KEY` · `OPENAI_MODEL` | OpenAI-compatible model provider (optional; local fallbacks used when unset) | `https://api.example.com/v1` · `sk-placeholder` · `model-id` |
| `DASHSCOPE_API_KEY` · `DASHSCOPE_BASE_URL` · `BAILIAN_CHAT_MODEL` | Alibaba Bailian / DashScope compatible provider (optional) | `sk-placeholder` · `https://dashscope.aliyuncs.com/compatible-mode/v1` · `qwen3.8-flash` |
| `OPENAI_EMBEDDING_MODEL` · `OPENAI_VISION_MODEL` | Optional embedding rerank / vision OCR models | `embedding-model-id` · `vision-model-id` |
| `LUMINA_AI_MODE` | `local`, `relay` or `custom` sidecar AI mode | `local` |
| `LUMINA_BILIBILI_PUBLIC_META` | `1` enables public Bilibili metadata (off by default) | `0` |
| `LIVEKIT_URL` · `LIVEKIT_API_KEY` · `LIVEKIT_API_SECRET` | LiveKit voice review tokens (all three required) | `wss://livekit.example.com` · `lk-key` · `str` |
| `LUMINA_SUBTITLE_ENDPOINT` | Optional SSRF-guarded subtitle extractor webhook | `https://subtitle.example.com/extract` |
| `ATTENTION_RELAY_URL` · `ATTENTION_RELAY_TOKEN` | Desktop relay origin and static bearer token | `https://relay.example.com` · `CHANGE_ME` |
| `ATTENTION_AUTH_DB` · `ATTENTION_AUTH_SECRET` | Central auth database and shared ≥32-byte secret | `/data/auth.sqlite3` · `openssl rand -base64 32` |
| `ATTENTION_AUTH_DEV_OTP` · `ATTENTION_AUTH_SEED_TEST_ACCOUNTS` | Development OTP / test account seeding — keep off in production | `0` |
| `ATTENTION_AUTH_ALLOW_SELF_REGISTER` · `ATTENTION_AUTH_OTP_LOGIN` | Registration and OTP switches | `0` · `1` |
| `ATTENTION_AUTH_CORS_ORIGINS` | Browser origins allowed to call `/auth/*` | `https://study.example.com` |
| `ATTENTION_SMTP_HOST` · `ATTENTION_SMTP_FROM` | Email OTP delivery | `smtp.example.com` · `attention@example.com` |
| `ATTENTION_SMS_WEBHOOK_URL` | SMS OTP delivery webhook | `https://sms.example.com/webhook` |

See [`.env.example`](.env.example) for the annotated list, and
[`docs/V3_CLOUD_OPS_RUNBOOK.md`](docs/V3_CLOUD_OPS_RUNBOOK.md) for Caddy, backup verification and
PostgreSQL migration runbooks. Never place API keys in frontend build variables.

### Privacy and BYOK boundary

- **BYOK (bring your own key):** in `custom` mode you choose a Bailian or OpenAI-compatible
  endpoint, model and key. Keys are encrypted with the OS keychain through Electron `safeStorage`
  and are never written in plaintext or sent to the agent. BYOK is text-only direct connection:
  the file/folder agent is unavailable, and BYOK does not grant Pro membership, cloud quota or
  relay access. A one-time BYOK unlock code keeps the account on the free plan.
- **Free vs Pro:** free includes unlimited local notes and wikilinks, imports, full-library
  keyword search, 2D/3D graph, Pomodoro, heatmap, basic FSRS-6 and offline self-test exports.
  Cloud AI is 10 calls/day on free and 200/day on Pro; storage is 100 MiB vs 5 GiB; voice is 600
  seconds per month on free. Pro adds cloud models, Vibe Learning, Studio, 60,000-character note
  assistant, concept extraction and voice companion. Season keys are absolute 90-day windows and
  never stack.
- **Backups:** `GET /v3/backup/export` produces a local ZIP with a WAL-safe SQLite snapshot, the
  library archive, `manifest.json` and `manifest.sha256`. Restores are staged, validated against
  all eight tables and require a second confirmation in the desktop app; web/PostgreSQL instances
  hide this action fail-closed.
- **Obsidian round-trip:** import/export ZIP preserves folders, frontmatter, tags, wikilinks,
  attachments and the round-trip manifest, bounded to 10,000 entries / 5,000 notes / 2 GiB expanded.

## Repository governance

| Document | Contents |
| --- | --- |
| [`LICENSE`](LICENSE) | MIT License — Copyright (c) 2026 Attention contributors |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Development setup, test checklist, coding conventions |
| [`SECURITY.md`](SECURITY.md) | Private vulnerability reporting and deployment hardening |
| [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) | Complete dependency and license notices |
| [`FEATURE_MAP.md`](FEATURE_MAP.md) | Page-by-page map of routes, APIs and selectors |
| [`docs/V3_BLUEPRINT_CONTRACT.md`](docs/V3_BLUEPRINT_CONTRACT.md) | Eight-table storage and API contracts |
| [`docs/V3_CLOUD_OPS_RUNBOOK.md`](docs/V3_CLOUD_OPS_RUNBOOK.md) | Docker/Caddy deployment and backup runbooks |
| [`web/public/THIRD_PARTY_NOTICES.txt`](web/public/THIRD_PARTY_NOTICES.txt) | Runtime third-party notices served at `/THIRD_PARTY_NOTICES.txt` |

### License & acknowledgements

Attention is released under the [MIT License](LICENSE). All frontend components are original MIT
implementations, and the repository ships no restricted-license third-party code and no bundled
video assets.

- **Vibe Learning** is adapted from [`Tasihi89/vibe-learning`](https://github.com/Tasihi89/vibe-learning)
  (MIT, Copyright (c) 2026 Tasihi89) — see the attribution headers in
  `lumina/vibe_prompts.py`, `web/src/views/vibe/{VibeViews.tsx,parser.ts,sanitizeSvg.ts}` and
  `THIRD_PARTY_NOTICES.md`.
- **Key open-source dependencies:** React 19, CodeMirror 6, React Flow (`@xyflow/react`), Dagre,
  `pdfjs-dist` (Apache-2.0 with bundled font/CMap/wasm notices), KaTeX (MIT), three.js and
  `@pixiv/three-vrm` (MIT), `lucide-react` (ISC), `ogl` (Unlicense); FastAPI, Uvicorn, Pydantic, httpx,
  pypdf, trafilatura, Pillow, markdown-it-py; Electron 45, electron-builder, yauzl, yazl;
  `attention-agent` with `@anthropic-ai/sdk`, `zod`, `picomatch` and `@vscode/ripgrep`.

### Known platform notes

- macOS builds are ad-hoc signed only; Windows builds are unsigned. Expect one OS security
  prompt on first launch.
- A 3D companion stage (`three`, `three-vrm`) and the Studio media/agent capabilities depend on
  optional providers; without model keys the app uses deterministic local study aids.
- The browser app supports installable PWA metadata but not offline app-shell caching; use the
  desktop app for offline work.
- The paper evidence matrix is a read-only snapshot by design: it never edits notes and reports
  “无出处” for cells without a verified citation.
