# Third-Party Notices

Attention is licensed under the MIT License (see `LICENSE`). This file lists the
third-party software distributed with Attention or required by its runtime,
build, and optional features, together with their license terms.

## Vibe Learning attribution

Portions of the Vibe Learning feature are derived from
[Tasihi89/vibe-learning](https://github.com/Tasihi89/vibe-learning), used under
the MIT License:

- `lumina/vibe_prompts.py`
- `web/src/views/vibe/parser.ts`
- `web/src/views/vibe/VibeViews.tsx`
- `web/src/views/vibe/sanitizeSvg.ts`

```
MIT License

Copyright (c) 2026 Tasihi89

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## PDF rendering (`pdfjs-dist` 6.5.438)

The web client bundles `pdfjs-dist` 6.5.438 for local PDF parsing and rendering.
It is distributed under the Apache License 2.0 and includes third-party
components under their own licenses. Verbatim texts are shipped in the web
bundle under `web/public/licenses/` (also served at `/licenses/` by the
self-hosted server) and indexed by `web/public/THIRD_PARTY_NOTICES.txt`:

| Component | License | Verbatim text |
| --- | --- | --- |
| PDF.js core | Apache-2.0 | `licenses/LICENSE_PDFJS.txt` |
| Liberation fonts (`standard_fonts`) | GPL-2.0 with font embedding exception | `licenses/LICENSE_LIBERATION.txt` |
| PDFium / Foxit Software | BSD-3-Clause | `licenses/LICENSE_FOXIT.txt` |
| Adobe CMap resources (`cmaps`) | BSD-3-Clause | `licenses/LICENSE_ADOBE_CMAP.txt` |
| JBIG2, OpenJPEG, QCMS, QuickJS WASM modules | permissive (see file) | `licenses/LICENSE_WASM.txt` |

## Desktop application

- **Electron 45.4.1** — MIT License; distributes Chromium and its third-party
  components under their own licenses (BSD-3-Clause and others), Node.js (MIT),
  and V8 (BSD-3-Clause). The installed Electron distribution carries the full
  `LICENSE`, `LICENSES.chromium.html`, and per-component notices.
- **electron-builder 26.18.0** — MIT License (build tooling).
- **yauzl 3.4.0** and **yazl 3.3.1** — MIT License.
- **@resvg/resvg-js 2.6.2** — MPL-2.0 (icon generation tooling).
- **TypeScript 5.9.3** — Apache-2.0 (build tooling).

## Bundled Python backend

The standalone backend is packaged with **PyInstaller 6.22.3**, distributed
under GPL-2.0-or-later with the PyInstaller bootloader exception, which permits
distribution of bundled applications under their own license.

Runtime Python dependencies:

- **FastAPI** — MIT License
- **uvicorn** — BSD-3-Clause
- **Pydantic** — MIT License
- **httpx** — BSD-3-Clause
- **websockets** — BSD-3-Clause
- **python-multipart 0.0.34** — Apache-2.0
- **pypdf 7.3.1** — BSD-3-Clause
- **trafilatura 2.4.0** — Apache-2.0
- **Pillow 13.0.0** — MIT-CMU / HPND
- **markdown-it-py** — MIT License
- **psycopg 3** — LGPL-3.0-only, optional PostgreSQL driver installed only with
  the `pg` extra or the optional Docker PostgreSQL setup; unmodified and
  dynamically linked.

## Web frontend

- **React 19.3.1** and **React DOM 19.3.1** — MIT License
- **CodeMirror 6** (`@codemirror/*`, `@lezer/*`) — MIT License
- **@xyflow/react 13.1.0** — MIT License
- **@dagrejs/dagre 3.1.5** — MIT License
- **KaTeX 0.19.1** — MIT License
- **three 0.187.0** — MIT License
- **@pixiv/three-vrm 3.6.1** — MIT License
- **ogl 1.0.11** — The Unlicense
- **lucide-react 1.91.0** — ISC License
- **pdfjs-dist 6.5.438** — Apache-2.0 with bundled notices listed above
- Build and test tooling: **Vite 8.4.2** (MIT), **@vitejs/plugin-react 6.3.1**
  (MIT), **TypeScript 7.0.2** (Apache-2.0), **playwright-core 1.64.0**
  (Apache-2.0)

## Desktop agent engine

The standalone `attention-agent` binary is an original MIT-licensed
implementation. Its pinned runtime dependencies are:

- **@anthropic-ai/sdk 0.80.0** — MIT License
- **zod 4.3.6** — MIT License
- **picomatch 4.0.4** — MIT License
- **@vscode/ripgrep 1.18.0** — MIT License (bundled `rg` binary is MIT /
  Unlicense)

## Full license texts

- `LICENSE` — MIT License for Attention.
- `web/public/THIRD_PARTY_NOTICES.txt` — notice index shipped in the web build.
- `web/public/licenses/LICENSE_PDFJS.txt`, `LICENSE_LIBERATION.txt`,
  `LICENSE_FOXIT.txt`, `LICENSE_ADOBE_CMAP.txt`, `LICENSE_WASM.txt` — verbatim
  license texts for PDF.js and its bundled assets.
- `web/public/licenses/LICENSE_WEB_RUNTIME.txt` — verbatim license texts for the bundled web runtime packages.
- Installed npm and Python packages retain their own license files in
  `node_modules` and `.venv`.
