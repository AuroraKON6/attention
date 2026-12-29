# Requires Node 24, npm and uv on a Windows x64 host.
$ErrorActionPreference = 'Stop'
function Invoke-Checked([string]$Program) {
  & $Program @args
  if ($LASTEXITCODE -ne 0) { throw "$Program failed ($LASTEXITCODE)" }
}
Push-Location (Join-Path $PSScriptRoot '../..')
try {
  Remove-Item Env:VITE_LUMINA_API, Env:VITE_LUMINA_API_BASE, Env:VITE_LUMINA_USER -ErrorAction SilentlyContinue
  Set-Location web
  Invoke-Checked npm.cmd ci --no-audit --no-fund
  Invoke-Checked npm.cmd run build
  Set-Location ..
  Invoke-Checked uv run --frozen --python 3.13 --with pyinstaller==6.22.3 python -m PyInstaller --noconfirm --clean desktop/attention-backend.spec
  Invoke-Checked node desktop/scripts/build_agent.mjs --platform win32-x64
  Set-Location desktop
  Invoke-Checked npm.cmd ci --no-audit --no-fund
  Invoke-Checked npx.cmd --no-install install-electron
  Invoke-Checked node scripts/make_icons.mjs
  Invoke-Checked npm.cmd test
  Invoke-Checked npx.cmd --no-install electron-builder --win nsis zip --x64 --publish never
  if (!(Test-Path 'dist/win-unpacked/resources/backend/attention-backend.exe')) { throw 'Missing backend' }
  if (!(Test-Path 'dist/win-unpacked/resources/agent/attention-agent.exe')) { throw 'Missing agent engine' }
  if (!(Test-Path 'dist/win-unpacked/resources/agent/rg.exe')) { throw 'Missing ripgrep' }
  if (Get-ChildItem 'dist/win-unpacked' -Recurse -Force -Filter '*.node') { throw 'Unexpected native .node module' }
  if (Get-ChildItem 'dist/win-unpacked' -Recurse -Force -Filter '.env*') { throw 'Unexpected .env file' }
  $latin1 = [System.Text.Encoding]::GetEncoding(28591)
  $leak = Get-ChildItem 'dist/win-unpacked' -Recurse -Force -File | Where-Object {
    [regex]::IsMatch($latin1.GetString([System.IO.File]::ReadAllBytes($_.FullName)), 'sk-sp-[a-zA-Z0-9_-]{12,}')
  }
  if ($leak) { throw 'Unexpected secret in build output' }
} finally {
  Pop-Location
}
