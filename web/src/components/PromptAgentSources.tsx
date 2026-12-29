import { useEffect, useRef, useState } from 'react'
import { FolderOpen, Globe, Library, Paperclip, X } from 'lucide-react'
import { ApiError } from '../api'
import { agentApi } from '../api/v3_agent'
import {
  addAgentUpload, agentDesktop, removeAgentUpload, setAgentGrant, setAgentMode,
  type AgentSourcesState,
} from '../views/indexAgent'

export interface PromptAgentSourcesProps {
  state: AgentSourcesState
  onChange: (next: AgentSourcesState) => void
  onError?: (message: string) => void
  variant?: 'index' | 'vibe'
}

const MODES: Array<{ key: 'library' | 'upload'; label: string; icon: typeof Library }> = [
  { key: 'library', label: '笔记库', icon: Library },
  { key: 'upload', label: '上传文件', icon: Paperclip },
]

export function PromptAgentSources({ state, onChange, onError, variant = 'index' }: PromptAgentSourcesProps) {
  const desktop = Boolean(agentDesktop()?.agentPickDirectory)
  const input = useRef<HTMLInputElement>(null)
  const abort = useRef<AbortController | null>(null)
  const [uploading, setUploading] = useState(false)
  const [picking, setPicking] = useState(false)

  useEffect(() => () => abort.current?.abort(), [])

  function failure(error: unknown): string {
    if (error instanceof ApiError) {
      if (error.status === 413) return '文件过大，单个文件不能超过 25 MiB。'
      if (error.status === 415) return '不支持该文件类型或文件内容无效。'
      if (error.status === 422) return '文件名或文件内容无效。'
      if (error.status === 401 || error.status === 403) return '登录已过期，请重新登录后再上传。'
      if (error.isNetwork) return '无法连接后端服务，上传失败。'
    }
    return '上传失败，请稍后重试。'
  }

  async function pickFiles(files: FileList | null) {
    const list = Array.from(files ?? [])
    if (input.current) input.current.value = ''
    if (!list.length) return
    if (state.uploads.length + list.length > 8) {
      onError?.('最多同时上传 8 个文件')
      return
    }
    const controller = new AbortController()
    abort.current = controller
    setUploading(true)
    let next = state
    try {
      for (const file of list) {
        const uploaded = await agentApi.uploadFile(file, controller.signal)
        if (controller.signal.aborted) return
        next = addAgentUpload(next, uploaded)
        onChange(next)
      }
    } catch (error) {
      if (!controller.signal.aborted) onError?.(failure(error))
    } finally {
      if (abort.current === controller) abort.current = null
      setUploading(false)
    }
  }

  async function pickFolder() {
    const bridge = agentDesktop()
    if (!bridge?.agentPickDirectory || picking) return
    setPicking(true)
    try {
      const grant = await bridge.agentPickDirectory()
      if (grant && typeof grant.grantId === 'string' && typeof grant.label === 'string') {
        onChange(setAgentGrant(state, { grantId: grant.grantId, label: grant.label }))
      }
    } catch {
      onError?.('无法授权该目录，请重试。')
    } finally {
      setPicking(false)
    }
  }

  return (
    <div className="prompt-agent-sources" data-testid="prompt-agent-sources" data-mode={state.mode}
      data-variant={variant} role="group" aria-label="AI 来源"
      onClick={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()}>
      <div className="prompt-agent-sources__modes" role="group" aria-label="选择资料范围">
        {MODES.map(({ key, label, icon: Icon }) => (
          <button key={key} type="button" className="prompt-agent-sources__mode" data-mode={key}
            aria-pressed={state.mode === key} data-on={state.mode === key ? '' : undefined}
            onClick={() => onChange(setAgentMode(state, key))}>
            <Icon size={13} aria-hidden />{label}
          </button>
        ))}
        {desktop && (
          <button type="button" className="prompt-agent-sources__mode" data-mode="folder"
            aria-pressed={state.mode === 'folder'} data-on={state.mode === 'folder' ? '' : undefined}
            disabled={picking} onClick={() => void pickFolder()}>
            <FolderOpen size={13} aria-hidden />本机文件夹
          </button>
        )}
      </div>
      <div className="prompt-agent-sources__chips">
        {state.mode === 'upload' && !state.uploads.length && (
          <button type="button" className="prompt-agent-sources__pick" disabled={uploading}
            onClick={() => input.current?.click()}>
            <Paperclip size={12} aria-hidden />{uploading ? '上传中…' : '选择文件'}
          </button>
        )}
        {state.uploads.map((item) => (
          <span key={item.upload_id} className="prompt-agent-sources__chip" data-testid="agent-upload-chip"
            title={item.name}>
            <span>{item.name}</span>
            <button type="button" aria-label={'移除 ' + item.name}
              onClick={() => onChange(removeAgentUpload(state, item.upload_id))}><X size={12} /></button>
          </span>
        ))}
        {state.grant && (
          <span className="prompt-agent-sources__chip" data-testid="agent-grant-chip" data-mode="folder"
            title={state.grant.label}>
            <span>{state.grant.label}</span>
            <button type="button" aria-label={'移除 ' + state.grant?.label}
              onClick={() => onChange(setAgentGrant(state, null))}><X size={12} /></button>
          </span>
        )}
        {picking && <span className="prompt-agent-sources__hint">正在选择文件夹…</span>}
        {uploading && state.uploads.length > 0 && <span className="prompt-agent-sources__hint">上传中…</span>}
      </div>
      <button type="button" className="prompt-agent-sources__web" data-testid="agent-web-search"
        aria-pressed={state.webSearch} data-on={state.webSearch ? '' : undefined}
        title="联网搜索由服务端执行，默认关闭"
        onClick={() => onChange({ ...state, webSearch: !state.webSearch })}>
        <Globe size={13} aria-hidden />联网搜索
      </button>
      <input ref={input} type="file" className="prompt-agent-sources__file" multiple hidden
        data-testid="agent-upload-input" aria-hidden tabIndex={-1}
        accept=".pdf,.docx,.pptx,.png,.jpg,.jpeg,.webp,.txt,.md,.markdown,.csv,.json"
        onChange={(event) => void pickFiles(event.currentTarget.files)} />
    </div>
  )
}
