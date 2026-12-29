import { createTransport } from './http'
import type { SourceKindV3, SourceItem, SourceOwnership } from './v3types'

/** A study source as the UI lists it: `GET /v3/sources` merged with this browser's import registry. */
export interface SourceMeta {
  id: string
  title: string
  kind: SourceKindV3
  url: string | null
  ownership?: SourceOwnership
}

export interface DeleteSourceResult {
  source_id: string
  action: 'deleted' | 'removed'
  freed_bytes: number
  deleted_nodes: number
  deleted_annotations: number
  deleted_review_logs: number
}

const key = (scope: string) => `lumina.sources.${scope}`

/** Identity-scoped cache of sources imported from this browser; the server list stays authoritative. */
export function loadSources(scope: string): SourceMeta[] {
  if (!scope) return []
  try {
    const raw = localStorage.getItem(key(scope))
    return raw ? (JSON.parse(raw) as SourceMeta[]) : []
  } catch {
    return []
  }
}

export function rememberSource(scope: string, meta: SourceMeta): void {
  if (!scope) return
  const list = loadSources(scope).filter((s) => s.id !== meta.id)
  localStorage.setItem(key(scope), JSON.stringify([meta, ...list]))
}

/** Remove a deleted source from the requesting account's browser-local import registry only. */
export function forgetSource(sourceId: string, scope: string): void {
  if (!scope) return
  try {
    const keyName = 'lumina.sources.' + scope
    const raw = localStorage.getItem(keyName)
    if (!raw) return
    const list = JSON.parse(raw) as SourceMeta[]
    if (!Array.isArray(list)) return
    const next = list.filter((item) => item?.id !== sourceId)
    if (next.length !== list.length) localStorage.setItem(keyName, JSON.stringify(next))
  } catch { /* local cache is best-effort */ }
}

const base = import.meta.env.VITE_LUMINA_API_BASE ?? (import.meta.env.PROD ? '' : '/api')
const user = new URLSearchParams(location.search).get('user') ?? import.meta.env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)

/** DELETE /v3/sources/{id} for the signed-in tenant; resolves only after the server commits. */
export async function deleteSource(sourceId: string): Promise<DeleteSourceResult> {
  if (transport.hasToken && !transport.scope) await transport.me()
  const originScope = transport.scope
  const result = await transport.call<DeleteSourceResult>('DELETE', '/v3/sources/' + encodeURIComponent(sourceId))
  forgetSource(sourceId, originScope)
  return result
}

/** Server items win; local entries the server does not know yet stay visible. */
export function mergeSources(server: SourceItem[], local: SourceMeta[]): SourceMeta[] {
  const out = server.map((s) => ({
    id: s.source_id,
    title: s.title || local.find((l) => l.id === s.source_id)?.title || '未命名资料',
    kind: s.kind === 'video' ? 'course' : s.kind,
    url: s.url ?? null,
    ownership: s.ownership === 'shared' ? 'shared' as const : 'private' as const,
  }))
  const known = new Set(out.map((s) => s.id))
  return [...out, ...local.filter((s) => !known.has(s.id)).map((s) => ({ ...s, ownership: s.ownership ?? 'private' }))]
}
