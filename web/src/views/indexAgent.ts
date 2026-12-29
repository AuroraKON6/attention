import type { AgentSourceMode, AgentUpload } from '../api/v3_agent'

export interface AgentGrantChip {
  grantId: string
  label: string
}

export interface AgentSourcesState {
  mode: AgentSourceMode
  uploads: AgentUpload[]
  grant: AgentGrantChip | null
  webSearch: boolean
}

export interface AgentDesktopBridge {
  agentPickDirectory?: () => Promise<{ grantId: string; label: string } | null>
  agentRevoke?: () => Promise<void>
}

export function agentDesktop(): AgentDesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as Window & { attentionDesktop?: AgentDesktopBridge }).attentionDesktop
}

export function initialAgentSources(): AgentSourcesState {
  return { mode: 'library', uploads: [], grant: null, webSearch: false }
}

export type AgentCapability = { ai_mode?: string; agent_available?: boolean }

export const AGENT_BYOK_BOUNDARY =
  '自带 Key（BYOK）仅用于文本模型直连：文本问答/文本 Studio 在端点可用时使用自己的服务商额度。' +
  '文件、目录、联网 Agent 在 v1.3.0 的 BYOK 模式不可用，不提供第二套 Agent；' +
  'Agent 图片文件工具只给元数据，不等于图片理解，只有 capabilities 明确 vision_enabled 的既有直连视觉路径才宣称视觉可用；' +
  'Agent PDF 上限 64 页，主阅读器上限 1000 页，两者不混写；BYOK 不免会员、不绕过 plan 到期和中心功能门槛。' +
  '中转服务与 BYOK 的可用能力分别展示。'

export function agentCapabilityIssue(state: AgentSourcesState, caps?: AgentCapability | null, local = false): string | null {
  if (state.mode === 'library' && !state.webSearch) return null
  const custom = caps?.ai_mode === 'custom'
  if (custom || caps?.agent_available === false) return custom
    ? '当前为自带密钥直连模式，文件、目录和联网分析需切换至云端中转（v1.3.0 BYOK 不支持，仅文本模型直连可用，不提供第二套 Agent）。'
    : '未启用云端中转引擎，文件、目录和联网分析暂不可用。'
  return local ? '本地提炼仅支持笔记库来源，文件、目录和联网分析需切换至云端模型。' : null
}

export function agentSourcesIssue(state: AgentSourcesState, caps?: AgentCapability | null, local = false): string | null {
  if (state.mode === 'upload' && !state.uploads.length) return '请先选择要上传的文件'
  if (state.mode === 'folder' && !state.grant) {
    return agentDesktop()?.agentPickDirectory ? '请先授权本机文件夹' : '网页端不支持本机文件夹'
  }
  if (state.uploads.length > 8) return '最多同时上传 8 个文件'
  return agentCapabilityIssue(state, caps, local)
}

export function agentRequestFields(state: AgentSourcesState): {
  source: AgentSourceMode
  upload_ids?: string[]
  grant_ids?: string[]
  web_search: boolean
} {
  if (state.mode === 'upload') {
    return { source: 'upload', upload_ids: state.uploads.map((item) => item.upload_id), web_search: state.webSearch }
  }
  if (state.mode === 'folder' && state.grant) {
    return { source: 'folder', grant_ids: [state.grant.grantId], web_search: state.webSearch }
  }
  return { source: 'library', web_search: state.webSearch }
}

export function addAgentUpload(state: AgentSourcesState, upload: AgentUpload): AgentSourcesState {
  if (state.uploads.some((item) => item.upload_id === upload.upload_id)) return { ...state, mode: 'upload' }
  return { ...state, mode: 'upload', uploads: [...state.uploads, upload].slice(0, 8) }
}

export function removeAgentUpload(state: AgentSourcesState, uploadId: string): AgentSourcesState {
  const uploads = state.uploads.filter((item) => item.upload_id !== uploadId)
  return { ...state, uploads, mode: state.mode === 'upload' && !uploads.length ? 'library' : state.mode }
}

export function setAgentGrant(state: AgentSourcesState, grant: AgentGrantChip | null): AgentSourcesState {
  return { ...state, grant, mode: grant ? 'folder' : state.mode === 'folder' ? 'library' : state.mode }
}

export function setAgentMode(state: AgentSourcesState, mode: AgentSourceMode): AgentSourcesState {
  if (mode === 'folder' && !agentDesktop()?.agentPickDirectory) return state
  return { ...state, mode }
}
