import { spawn } from 'node:child_process'

export interface BackupApplyOptions {
  candidateId: string
  userId: string
  dataDir: string
  stop(): Promise<void>
  restart(): Promise<void>
  verify?(): Promise<void>
  run(args: string[]): Promise<string>
}

/** Serializes backup apply with deferred quit and credential-switch IPC. */
export class BackupApplyLock {
  private active = 0
  private quitPending = false
  get busy(): boolean { return this.active > 0 }
  begin(): boolean {
    if (this.active > 0) return false
    this.active = 1
    this.quitPending = false
    return true
  }
  end(): boolean {
    this.active = 0
    const pending = this.quitPending
    this.quitPending = false
    return pending
  }
  blockQuit(): boolean {
    if (this.active === 0) return false
    this.quitPending = true
    return true
  }
}

export interface BackupRunnerOptions {
  backend: string
  dataDir: string
}

export function runBackendBackup({ backend, dataDir }: BackupRunnerOptions, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(backend, args, { cwd: dataDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString('utf8')).slice(-65536) })
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-65536) })
    child.once('error', () => reject(Error('无法启动恢复助手')))
    child.once('close', code => {
      if (code !== 0) {
        let detail = ''
        try {
          const result = JSON.parse(stdout) as { error?: unknown }
          if (typeof result.error === 'string') detail = result.error
        } catch { /* use a bounded generic failure below */ }
        reject(Error(detail || `恢复助手失败（${code ?? 'unknown'}）${stderr ? '，请查看本地日志' : ''}`))
      } else resolve(stdout)
    })
  })
}

export function manifestFromHelper(raw: string): string {
  const result = JSON.parse(raw) as { ok?: unknown; manifest_sha256?: unknown }
  if (result.ok !== true || typeof result.manifest_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(result.manifest_sha256)) {
    throw Error('恢复助手响应无效')
  }
  return result.manifest_sha256
}

/** The sidecar and Agent are stopped by stop() before any live path is renamed. */
export async function applyStagedBackup(options: BackupApplyOptions): Promise<{
  ok: true; manifest_sha256: string; restarted: true
}> {
  const { candidateId, userId } = options
  if (!/^restore_[0-9a-f]{48}$/.test(candidateId)) throw Error('恢复候选标识无效')
  await options.stop()
  let manifest = ''
  try {
    manifest = manifestFromHelper(await options.run([
      '--apply-staged-backup', '--data-dir', options.dataDir, '--candidate-id', candidateId, '--user-id', userId,
    ]))
  } catch (error) {
    try { await options.restart() } catch { /* keep original apply failure */ }
    throw error
  }
  try {
    await options.restart()
    if (options.verify) await options.verify()
    await options.run(['--finalize-staged-backup', '--data-dir', options.dataDir, '--candidate-id', candidateId])
  } catch (error) {
    try { await options.stop() } catch { /* rollback helper still runs */ }
    let rollbackError: unknown
    try {
      await options.run(['--rollback-staged-backup', '--data-dir', options.dataDir, '--candidate-id', candidateId])
    } catch (failure) { rollbackError = failure }
    try { await options.restart() } catch { /* report the original failure */ }
    throw rollbackError ?? error
  }
  return { ok: true, manifest_sha256: manifest, restarted: true }
}
