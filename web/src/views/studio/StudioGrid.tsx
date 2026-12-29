import { lazy, Suspense, useState } from 'react'
import { Pause, Play, Plus, Trash2 } from 'lucide-react'
import {
  studio, type JobMode, type StudioArtifactSummary, type StudioKind, type Work, type WorkStatus,
} from '../../api/v3_studio'
import { Button, Dialog } from '../../components/ui'
import { useApp } from '../../state/app'
import { OFFLINE_AI_MESSAGE } from '../../state/desktopAuth'
import { stopIfAudio, toggleArtifact, useStudioAudio } from '../../state/studioAudio'
import { failText, stamp } from './read'
import { kindLabel, kindMeta, TOOLS } from './tools'
import { statusLabel } from './config/options'

const StudioConfigModal = lazy(() => import('./config/StudioConfigModal'))

function statusOfItem(item: StudioArtifactSummary): WorkStatus {
  return item.status ?? 'ready'
}

type ConfigState = { kind: StudioKind; draft: Work | null } | null

function tileMark(items: StudioArtifactSummary[], kind: StudioKind) {
  if (items.some((item) => item.studio_kind === kind && statusOfItem(item) === 'running')) return { tone: 'run', text: '生成中' }
  const drafts = items.filter((item) => item.studio_kind === kind && statusOfItem(item) === 'draft').length
  if (drafts) return { tone: 'wait', text: `草稿 ${drafts}` }
  const outline = items.some((item) => item.studio_kind === kind && statusOfItem(item) === 'outline_ready')
  if (outline) return { tone: 'wait', text: '待审大纲' }
  return null
}

export function StudioGrid({
  refs, items, active, onOpen, onDeleted, onRefresh,
}: {
  refs: string[]
  items: StudioArtifactSummary[]
  active: boolean
  onOpen: (id: string) => void
  onDeleted: () => void
  onRefresh?: () => void
}) {
  const { toast, offline } = useApp()
  const air = useStudioAudio()
  const [config, setConfig] = useState<ConfigState>(null)
  const [confirm, setConfirm] = useState<StudioArtifactSummary | null>(null)
  const [loading, setLoading] = useState<string | null>(null)

  function refresh() {
    onRefresh?.()
    window.dispatchEvent(new Event('studio-artifact'))
  }

  function created(work: Work, mode: JobMode) {
    setConfig(null)
    refresh()
    if (mode !== 'draft') onOpen(work.id)
  }

  async function editDraft(item: StudioArtifactSummary) {
    if (loading) return
    setLoading(item.id)
    try {
      const work = await studio.work(item.id)
      setConfig({ kind: work.studio_kind, draft: work })
    } catch (e) { toast(failText(e)) } finally { setLoading(null) }
  }

  async function quickRender(item: StudioArtifactSummary) {
    if (offline) { toast(OFFLINE_AI_MESSAGE); return }
    if (loading) return
    setLoading(item.id)
    try {
      const work = await studio.render(item.id, { base_rev: item.rev ?? 0 })
      toast('已开始生成')
      refresh()
      onOpen(work.id)
    } catch (e) { toast(failText(e)) } finally { setLoading(null) }
  }

  async function remove(item: StudioArtifactSummary) {
    try {
      await studio.remove(item.id)
      stopIfAudio(item.id)
      setConfirm(null)
      toast('已删除')
      onDeleted()
    } catch (e) { toast(failText(e)) }
  }

  return (
    <aside className={`studio-side${active ? ' is-on' : ''}`} aria-label="Studio">
      <header className="studio-pane-head"><h2>Studio</h2></header>
      <div className="studio-side-scroll">
        <div className="studio-grid" aria-label="Studio 创作工具">
          {TOOLS.map((tool) => {
            const Icon = tool.icon
            const mark = tileMark(items, tool.kind)
            return (
              <button
                key={tool.kind}
                type="button"
                className="studio-tile"
                style={{ ['--tile' as string]: tool.tint }}
                aria-label={kindLabel(tool.kind)}
                title={tool.hint}
                aria-busy={mark?.tone === 'run'}
                onClick={() => setConfig({ kind: tool.kind, draft: null })}
              >
                <span className="studio-tile-top">
                  <span className="studio-tile-ico"><Icon size={16} /></span>
                  {mark && <span className={`studio-tile-badge is-${mark.tone}`} aria-hidden><i />{mark.text}</span>}
                </span>
                <strong>{kindLabel(tool.kind)}</strong>
                <small>{tool.hint}</small>
              </button>
            )
          })}
        </div>
        {!refs.length && <p className="studio-muted">可以直接打开工具，在配置页里选择 1–50 份来源。</p>}
        <h3 className="studio-hist-title">作品与草稿</h3>
        {items.length === 0 && <p className="studio-muted">生成的作品和保存的草稿会留在这里。</p>}
        <ul className="studio-hist-list">
          {items.map((item) => {
            const status = statusOfItem(item)
            const meta = kindMeta(item.studio_kind)
            const Icon = meta.icon
            const onAir = air?.id === item.id && air.playing
            const isDraft = status === 'draft'
            const busyRow = loading === item.id
            return (
              <li key={item.id} className={`${onAir ? 'is-playing' : ''} is-status-${status}`} data-status={status}>
                <button
                  type="button"
                  className="studio-hist-open"
                  aria-label={isDraft ? `继续配置草稿 ${item.title}` : `打开${item.title}`}
                  disabled={busyRow}
                  onClick={() => isDraft ? void editDraft(item) : onOpen(item.id)}
                >
                  <Icon size={16} />
                  <span>
                    <strong>{item.title}</strong>
                    <small>
                      {kindLabel(item.studio_kind)} · {item.source_count} 份来源 · {stamp(item.created_at)}
                      <span className="studio-hist-status" data-status={status}>{busyRow ? '读取中…' : statusLabel(status)}</span>
                    </small>
                  </span>
                </button>
                {isDraft && (
                  <button
                    type="button"
                    className="studio-hist-play"
                    aria-label={`立即生成草稿 ${item.title}`}
                    title="按已保存配置立即生成"
                    disabled={busyRow}
                    onClick={() => void quickRender(item)}
                  ><Plus size={16} /></button>
                )}
                {item.studio_kind === 'audio' && status === 'ready' && (
                  <button type="button" className="studio-hist-play" aria-label={`${onAir ? '暂停' : '播放'} ${item.title}`} onClick={() => void toggleArtifact(item.id, item.title)}>
                    {onAir ? <Pause size={16} /> : <Play size={16} />}
                  </button>
                )}
                <button type="button" className="studio-hist-del" aria-label={`删除 ${item.title}`} onClick={() => setConfirm(item)}><Trash2 size={15} /></button>
              </li>
            )
          })}
        </ul>
      </div>
      {config && (
        <Suspense fallback={null}>
          <StudioConfigModal
            kind={config.kind}
            refs={refs}
            draft={config.draft}
            onClose={() => setConfig(null)}
            onCreated={created}
          />
        </Suspense>
      )}
      {confirm && (
        <div className="studio-confirm">
          <Dialog title="删除作品" onClose={() => setConfirm(null)} footer={<>
            <Button type="button" variant="ghost" onClick={() => setConfirm(null)}>取消</Button>
            <Button type="button" className="btn-danger" onClick={() => void remove(confirm)}>确认删除</Button>
          </>}>
            <p className="dialog-text">删除「{confirm.title}」后无法恢复。</p>
          </Dialog>
        </div>
      )}
    </aside>
  )
}
