import type { Capabilities } from '../api/v3_ai'
import type { AgentSourcesState } from './indexAgent'

export type PreviewRequest = {
  question: string; purpose: 'search_answer' | 'agent'; target?: string; scope: string
  source?: string; uploadIds?: string[]; grantIds?: string[]; webSearch?: boolean; notice?: string
}

/** V14-21: preview exactly the material/target the selected ask path will send. */
export function buildPreviewRequest(input: {
  question: string; active: string; filter: string
  agentSources: AgentSourcesState; capabilities?: Capabilities
}): PreviewRequest {
  const { agentSources: s, capabilities: caps } = input
  const direct = s.mode === 'library' && !s.webSearch &&
    (caps?.ai_mode === 'custom' || caps?.agent_available !== true)
  const provider = caps?.provider
  const base: PreviewRequest = {
    question: input.question, purpose: direct ? 'search_answer' : 'agent',
    target: direct ? (provider ? `${provider}/${input.active}` : undefined) : `bailian/${input.active}`,
    scope: input.filter,
  }
  if (direct) return base
  return {
    ...base, source: s.mode,
    ...(s.mode === 'upload' ? { uploadIds: s.uploads.map((u) => u.upload_id) } : {}),
    ...(s.mode === 'folder' && s.grant ? { grantIds: [s.grant.grantId] } : {}),
    webSearch: s.webSearch,
  }
}
