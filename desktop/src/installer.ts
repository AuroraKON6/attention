import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { dirname, join } from 'node:path'

const mac = `
set -eu
for pid in "$ATTN_SIDE" "$ATTN_PID"; do
  if [ "$pid" -gt 0 ]; then
    while kill -0 "$pid" 2>/dev/null; do /bin/sleep 0.2; done
  fi
done
APP="$ATTN_APP"
NEW_APP="$ATTN_NEW"
[ ! -e "$APP.bak" ] && [ ! -L "$APP.bak" ] || exit 1
/bin/mv "$APP" "$APP.bak"
if ! /bin/mv "$NEW_APP" "$APP"; then
  /bin/mv "$APP.bak" "$APP"
  exit 1
fi
/usr/bin/xattr -dr com.apple.quarantine "$APP" >/dev/null 2>&1 || :
/bin/rm -rf "$APP.bak" "$ATTN_STAGE"
if [ -n "$ATTN_PROFILE" ]; then
  exec /usr/bin/open -n "$APP" --args "--user-data-dir=$ATTN_PROFILE"
fi
exec /usr/bin/open -n "$APP"
`

const windows = `
$ErrorActionPreference = 'Stop'
foreach ($id in @($env:ATTN_SIDE, $env:ATTN_PID)) {
  if ([int]$id -gt 0) {
    Get-Process -Id ([int]$id) -ErrorAction SilentlyContinue | Wait-Process
  }
}
$dir = $env:ATTN_APP
$exe = [IO.Path]::Combine($dir, 'Attention.exe')
if ($env:ATTN_KIND -eq 'nsis') {
  $hash = (Get-FileHash -LiteralPath $env:ATTN_NEW -Algorithm SHA256).Hash
  if ($hash -ne $env:ATTN_HASH) { throw 'Installer changed' }
  $process = Start-Process -FilePath $env:ATTN_NEW -ArgumentList '/S' -Wait -PassThru
  if ($process.ExitCode -ne 0) { throw 'Installer failed' }
} else {
  $backup = $dir + '.bak-' + [guid]::NewGuid().ToString('N')
  $next = $dir + '.new-' + [guid]::NewGuid().ToString('N')
  # The portable directory may live on another volume. Copy before either rename.
  Copy-Item -LiteralPath $env:ATTN_NEW -Destination $next -Recurse -Force
  if (![IO.File]::Exists([IO.Path]::Combine($next, 'Attention.exe'))) { throw 'Missing executable' }
  [IO.Directory]::Move($dir, $backup)
  try { [IO.Directory]::Move($next, $dir) }
  catch { [IO.Directory]::Move($backup, $dir); throw }
  # Keep the previous portable folder. It may include files added by the user.
}
Start-Process -FilePath $exe -WorkingDirectory $dir
[IO.Directory]::Delete($env:ATTN_STAGE, $true)
`

export function installer(platform: string, kind: 'nsis' | 'zip', app: string, next: string,
  stage: string, pid: number, side: number, hash = '', profile = '') {
  const env = {
    ATTN_APP: app, ATTN_NEW: next, ATTN_STAGE: stage, ATTN_PID: String(pid),
    ATTN_SIDE: String(side), ATTN_KIND: kind, ATTN_HASH: hash, ATTN_PROFILE: profile,
  }
  if (platform === 'darwin') return { command: '/bin/sh', args: ['-c', mac], env }
  if (platform !== 'win32') throw Error('暂不支持此平台')
  return {
    command: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', windows], env,
  }
}

export async function launchInstaller({ command, args, env }: ReturnType<typeof installer>) {
  const child = spawn(command, args, {
    detached: true, windowsHide: true, stdio: 'ignore', cwd: dirname(env.ATTN_STAGE),
    env: { ...process.env, ...env },
  })
  await once(child, 'spawn')
  child.unref()
  return child
}
