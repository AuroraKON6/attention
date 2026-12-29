import { ApiError } from '../../api/http'
import type { StudioArtifact, Work, WorkProgress } from '../../api/v3_studio'
import {
  abortError, emptyMeta, probe, rows, voiced, waitGate, workMeta,
} from './mockStudioData'
import { workOf } from './mockStudioJobs'

export { mockAsset, mockChat, mockMedia, mockSources } from './mockStudioData'
export {
  mockCreate, mockJob, mockList, mockPatchConfig, mockPatchOutline, mockRender, mockWork,
} from './mockStudioJobs'

export async function mockGet(id: string, signal?: AbortSignal) {
  const gate = probe().__artifactBlock
  if (gate) {
    probe().__artifactWaiting = (probe().__artifactWaiting ?? 0) + 1
    await waitGate(gate, signal)
  }
  if (signal?.aborted) throw abortError()
  const row = rows.get(id)
  if (!row) throw new ApiError(404, 'artifact_not_found')
  return row
}

export async function mockDelete(id: string) {
  if (!rows.delete(id)) throw new ApiError(404, 'artifact_not_found')
  workMeta.delete(id)
  voiced.delete(id)
}

function plain(row: StudioArtifact) {
  const c = row.content as Record<string, unknown>
  if (typeof c.markdown === 'string') return c.markdown
  if (Array.isArray(c.questions)) {
    return (c.questions as { question: string; options: string[]; answer_index: number; explanation: string }[])
      .map((q, i) => `${i + 1}. ${q.question}\n${q.options.map((o, n) => (n === q.answer_index ? '- 正确：' : '- ') + o).join('\n')}\n${q.explanation}`)
      .join('\n\n')
  }
  if (Array.isArray(c.cards)) {
    return (c.cards as { front: string; back: string }[]).map((card, i) => `## ${i + 1}. ${card.front}\n\n${card.back}`).join('\n\n')
  }
  return row.summary
}

export async function mockSave(id: string, mode: 'open_or_create' | 'copy' = 'open_or_create') {
  const row = rows.get(id)
  if (!row) throw new ApiError(404, 'artifact_not_found')
  if (!workMeta.has(id)) workMeta.set(id, emptyMeta({ status: 'ready', updated_at: row.created_at }))
  const meta = workMeta.get(id)!
  const existing = meta.note_save
  const { docs } = await import('../../api')
  if (mode !== 'copy' && existing) {
    try {
      const doc = await docs.get(existing.doc_id)
      return { doc_id: doc.id, title: doc.title, already_saved: true, rev: doc.rev }
    } catch { /* dangling mapping: create and repair below */ }
  }
  const doc = await docs.create({ kind: 'note', title: row.title.slice(0, 80), markdown: '# ' + row.title + '\n\n' + plain(row) })
  if (mode !== 'copy' || !existing) {
    workMeta.set(id, {
      ...meta, rev: meta.rev + 1, updated_at: new Date().toISOString(),
      note_save: { doc_id: doc.id, title: doc.title },
    })
  }
  return { doc_id: doc.id, title: doc.title, already_saved: false, rev: doc.rev }
}

export async function mockEnroll(id: string, indices?: number[]) {
  const row = rows.get(id)
  if (!row) throw new ApiError(404, 'artifact_not_found')
  if (!workMeta.has(id)) workMeta.set(id, emptyMeta({ status: 'ready', updated_at: row.created_at }))
  const meta = workMeta.get(id)!
  const c = row.content as { cards?: unknown[]; questions?: unknown[] } | null
  const n = c?.cards?.length || c?.questions?.length || 0
  if (!n) throw new ApiError(422, 'cards_or_quiz_required')
  const picked = [...new Set(indices ?? Array.from({ length: n }, (_, i) => i))].sort((a, b) => a - b)
  if (!picked.length || picked.length > 16 || picked.some((i) => !Number.isInteger(i) || i < 0 || i >= n))
    throw new ApiError(422, 'invalid_indices')
  const hit = meta.enrollments.find((e) => e.content_rev === meta.content_rev &&
    e.indices.length === picked.length && e.indices.every((v, i) => v === picked[i]))
  if (hit) return { source_id: hit.source_id, enrolled: hit.indices.length, already_enrolled: true, rev: meta.rev }
  const source_id = 'src_review_' + id.slice(4, 12) + '_' + meta.content_rev + '_' + picked.join('_')
  workMeta.set(id, {
    ...meta, rev: meta.rev + 1, updated_at: new Date().toISOString(),
    enrollments: [...meta.enrollments, { content_rev: meta.content_rev, indices: picked, source_id }],
  })
  return { source_id, enrolled: picked.length, already_enrolled: false, rev: meta.rev + 1 }
}

export async function mockUpdateProgress(id: string, body: { base_rev: number; progress: WorkProgress }): Promise<Work> {
  const row = rows.get(id), meta = workMeta.get(id)
  if (!row || !meta) throw new ApiError(404, 'artifact_not_found')
  if (meta.status !== 'ready') throw new ApiError(409, 'invalid_state')
  if (body.base_rev !== meta.rev)
    throw new ApiError(409, 'revision_conflict', { detail: 'revision_conflict', current_rev: meta.rev })
  const progress: WorkProgress = {
    quiz: body.progress?.quiz ?? null,
    report: body.progress?.report ?? null,
  }
  workMeta.set(id, { ...meta, rev: meta.rev + 1, updated_at: new Date().toISOString(), progress_json: progress })
  return workOf(id)
}
