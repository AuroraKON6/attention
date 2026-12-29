import { docs } from '../../api'
import type { DocMeta } from '../../api/v3types'
import { obsidian } from '../../api/v3_obsidian'
import { downloadZip } from '../../api/v3_backup'

export interface NoteEntry extends DocMeta {
  path: string
}

/** Walk the real notebook tree and return notes with a readable library path. */
export async function loadAllNotes(): Promise<NoteEntry[]> {
  const notes: NoteEntry[] = []
  const seen = new Set<string>()
  const walk = async (parent: string | null, trail: string[]): Promise<void> => {
    const key = parent ?? ''
    if (seen.has(key)) return
    seen.add(key)
    const items = await docs.list(parent)
    for (const item of items) {
      if (item.kind === 'folder') {
        await walk(item.id, [...trail, item.title])
      } else {
        notes.push({ ...item, path: [...trail, item.title].join(' / ') })
      }
    }
  }
  await walk(null, [])
  return notes.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))
}

export function triggerDownload(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename || 'note.md'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Legacy call site helper: one preserve-folder ZIP download, never N per-note popups. */
export async function exportAllNotes(notes: { id: string; title: string }[]): Promise<{ ok: number; failed: number }> {
  if (!notes.length) return { ok: 0, failed: 0 }
  try {
    const { blob, filename } = await obsidian.exportZip()
    downloadZip(blob, filename)
    return { ok: notes.length, failed: 0 }
  } catch {
    return { ok: 0, failed: notes.length }
  }
}
