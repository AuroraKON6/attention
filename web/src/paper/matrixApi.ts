import { apiMode } from '../api'
import { ApiError } from '../api/http'
import type { PaperMatrixSnapshot } from './types'
import { paperCall } from './request'

/** Single read-only snapshot for one root/folder; no extra /me or write. */
export function fetchPaperMatrix(parentId: string | null, signal?: AbortSignal): Promise<PaperMatrixSnapshot> {
  if (apiMode !== 'live') return Promise.reject(new ApiError(503, 'live_required'))
  const parent = parentId && parentId !== '' ? parentId : undefined
  const query = parent ? `?parent_id=${encodeURIComponent(parent)}` : ''
  return paperCall<PaperMatrixSnapshot>('GET', '/v3/documents/paper-matrix' + query, undefined, signal)
}
