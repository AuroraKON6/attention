import { createTransport } from './http'

export type ObsidianKind = 'note' | 'folder' | 'attachment'
export type ObsidianAction = 'create' | 'skip' | 'conflict'

export interface ObsidianEntry {
  path: string
  kind: ObsidianKind
  action: ObsidianAction
  reason: string | null
  doc_id?: string | null
}

export interface ObsidianCounts {
  create: number
  skip: number
  conflict: number
  folders: number
  attachments: number
}

export interface ObsidianPreview {
  dry_run: boolean
  archive_sha256: string
  counts: ObsidianCounts
  entries: ObsidianEntry[]
  created_doc_ids?: string[]
}

const env = import.meta.env
const base = env.PROD ? '' : '/api'
const user = new URLSearchParams(location.search).get('user') ?? env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)

function headers(): Record<string, string> {
  return transport.token ? { Authorization: 'Bearer ' + transport.token } : { 'X-User-Id': user }
}

async function importZip(file: File, dryRun: boolean): Promise<ObsidianPreview> {
  const body = new FormData()
  body.append('file', file)
  const res = await fetch(base + '/v3/notes/obsidian/import-zip?dry_run=' + (dryRun ? '1' : '0'), {
    method: 'POST', body, headers: headers(),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(typeof data?.detail === 'string' ? data.detail : 'Obsidian 导入失败')
  return data as ObsidianPreview
}

export const obsidian = {
  preview: (file: File) => importZip(file, true),
  apply: (file: File) => importZip(file, false),

  async exportZip(): Promise<{ blob: Blob; filename: string; archive_sha256: string }> {
    const res = await transport.request('GET', '/v3/notes/obsidian/export-zip')
    const archive_sha256 = res.headers.get('X-Archive-SHA256') ?? ''
    return { blob: await res.blob(), filename: 'attention-obsidian.zip', archive_sha256 }
  },
}
