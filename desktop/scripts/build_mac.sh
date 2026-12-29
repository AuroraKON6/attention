#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
unset VITE_LUMINA_API VITE_LUMINA_API_BASE VITE_LUMINA_USER
(cd web && npm ci --prefer-offline --no-audit --no-fund && npm run build)
uv run --frozen --python 3.13 --with pyinstaller==6.22.3 python -m PyInstaller --noconfirm --clean desktop/attention-backend.spec
node desktop/scripts/build_agent.mjs --platform darwin-arm64
cd desktop
npm ci --prefer-offline --no-audit --no-fund
npx --no-install install-electron
node scripts/make_icons.mjs
npm test
npx --no-install electron-builder --mac dmg zip --arm64 --publish never
app=dist/mac-arm64/Attention.app
test -x "$app/Contents/Resources/agent/attention-agent"
test -x "$app/Contents/Resources/agent/rg"
codesign --verify --deep --strict "$app"
if find "$app" -iname '.env*' -print | grep -q . || LC_ALL=C grep -raEl 'sk-sp-[a-zA-Z0-9_-]{12,}' "$app"; then
  echo "Unexpected secret or environment file" >&2
  exit 1
fi
