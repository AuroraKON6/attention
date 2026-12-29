import { createTransport } from './http'

export interface BackupCapabilities {
  available: boolean
  reason: string
  apply: string
}

export interface StagedRestore {
  ok: true
  status: 'validated'
  candidate_id: string
  manifest_sha256: string
  files: number
  tables: Record<string, number>
  expires_at: string
}

const env = import.meta.env
const base = env.PROD ? '' : '/api'
const user = new URLSearchParams(location.search).get('user') ?? env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)

function headers(): Record<string, string> {
  return transport.token ? { Authorization: 'Bearer ' + transport.token } : { 'X-User-Id': user }
}

export function downloadZip(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function validStagedRestore(data: unknown): data is StagedRestore {
  if (!data || typeof data !== 'object') return false
  const value = data as Record<string, unknown>
  return value.ok === true && value.status === 'validated' &&
    typeof value.candidate_id === 'string' && value.candidate_id.trim().length > 0 &&
    typeof value.manifest_sha256 === 'string' && value.manifest_sha256.length > 0 &&
    typeof value.files === 'number' && Boolean(value.tables) && typeof value.tables === 'object'
}

export const backup = {
  capabilities: () => transport.call<BackupCapabilities>('GET', '/v3/backup/capabilities'),

  async export(): Promise<{ blob: Blob; filename: string; manifest_sha256: string }> {
    const res = await transport.request('GET', '/v3/backup/export')
    const manifest_sha256 = res.headers.get('X-Manifest-SHA256') ?? ''
    return { blob: await res.blob(), filename: 'attention-v3-backup.zip', manifest_sha256 }
  },

  async restore(file: File, expectedSha256?: string): Promise<StagedRestore> {
    const body = new FormData()
    body.append('file', file)
    const qs = expectedSha256 ? '?expected_sha256=' + encodeURIComponent(expectedSha256) : ''
    const res = await fetch(base + '/v3/backup/restore' + qs, { method: 'POST', body, headers: headers() })
    const data = await res.json().catch(() => null)
    if (!res.ok) throw new Error(typeof data?.detail === 'string' ? data.detail : '备份验真失败')
    if (!validStagedRestore(data)) throw new Error('备份验真响应无效：未保存候选，也不会应用恢复')
    return data
  },
}
