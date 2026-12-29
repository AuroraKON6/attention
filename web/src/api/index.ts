import { createLiveApi, type LuminaApi } from './client'
import { createTransport } from './http'
import { createLiveDocs, type DocsApi } from './v3'
import type { DemoState } from './mock'

// Switches:
//   (default) production build served by FastAPI → same-origin `live`, base `""`
//   `npm run dev`                               → `mock` UI states; `?api=live` uses the `/api` proxy
//   ?api=live | ?api=mock | VITE_LUMINA_API      → force either mode
//   ?demo=empty|loading|error|quota|offline       → force a UI state on the mock (for screenshots)
//   ?user=<id> | VITE_LUMINA_USER                → X-User-Id
const params = new URLSearchParams(window.location.search)
const env = import.meta.env

const requested = params.get('api') ?? env.VITE_LUMINA_API
export const apiMode: 'live' | 'mock' = requested ? (requested === 'live' ? 'live' : 'mock') : env.PROD ? 'live' : 'mock'
export const demoState = (params.get('demo') as DemoState | null) ?? 'normal'
const userId = params.get('user') ?? env.VITE_LUMINA_USER ?? 'demo'

// Production is served from the backend itself, so requests go to the same origin.
// Vite dev keeps the `/api` proxy that strips the prefix before forwarding.
const apiBase = env.VITE_LUMINA_API_BASE ?? (env.PROD ? '' : '/api')

/** Legacy v1/v2 surface (courses, nodes, graph, reviews). Ready once `bootApi()` resolved. */
export let api: LuminaApi
/** v3 notebook, library, search and sources. */
export let docs: DocsApi

/** The mock and its sample data load only when explicitly requested, never in the live bundle path. */
export async function bootApi(): Promise<void> {
  if (apiMode === 'live') {
    const transport = createTransport(apiBase, userId)
    api = createLiveApi(transport)
    docs = createLiveDocs(transport)
    return
  }
  const [{ createMockApi }, { createMockDocs }] = await Promise.all([import('./mock'), import('./mockDocs')])
  api = createMockApi(demoState, userId)
  docs = createMockDocs(api, demoState)
}

export { ApiError } from './http'
export type { LuminaApi } from './client'
export type { DocsApi } from './v3'
export type { SourceMeta } from './sources'
