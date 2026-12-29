import { useState } from 'react'
import { BookOpen, FilePlus, Library, Pin, PinOff, Sparkles } from 'lucide-react'
import type { PinnedApi } from '../../library/usePinned'
import { cx } from '../../lib/format'
import { useApp } from '../../state/app'
import { DataManagementSection } from './DataManagementSection'
import type { NoteEntry } from './notes'
import { Badge, Card, SettingRow } from './settingsUi'
import type { UserSettings } from './settingsStore'

export function LibrarySettingsSection({
  notes, pins, settings, onOpenPlugins, onReloadNotes, onNewNote,
}: {
  notes: NoteEntry[]
  pins: PinnedApi
  settings: UserSettings
  onOpenPlugins: () => void
  onReloadNotes: () => Promise<void>
  onNewNote: () => void
}) {
  const app = useApp()
  const [loadingSample, setLoadingSample] = useState(false)
  const obsidianOn = settings.plugins.obsidian

  const loadSample = async () => {
    if (loadingSample) return
    setLoadingSample(true)
    try {
      await app.loadSample()
      await onReloadNotes().catch(() => {})
      app.toast('示例课程与示例笔记已载入')
    } catch {
      app.toast('示例课程载入失败，请稍后重试')
    } finally {
      setLoadingSample(false)
    }
  }

  const pinnedTitle = (item: { kind: 'note' | 'source'; id: string }) => {
    if (item.kind === 'note') return notes.find((note) => note.id === item.id)?.title ?? pins.noteTitles[item.id] ?? '已置顶笔记'
    return app.sources.find((source) => source.id === item.id)?.title ?? '已置顶资料'
  }

  return (
    <div className="sc-stack">
      <DataManagementSection obsidianOn={obsidianOn} onOpenPlugins={onOpenPlugins} onReloadNotes={onReloadNotes} />

      <Card
        title="示例与笔记"
        desc={`当前笔记库共 ${notes.length} 篇笔记、${app.sources.length} 份学习资料。`}
        icon={<Library size={17} />}
        testId="library-settings"
      >
        <SettingRow title="载入可选示例课程" desc="载入内置的示例课程资料与示例笔记，方便快速体验阅读、图谱与复习。">
          <button type="button" className="sc-btn" data-load-sample disabled={loadingSample} onClick={() => void loadSample()}>
            <Sparkles size={14} />{loadingSample ? '正在载入…' : '载入示例'}
          </button>
        </SettingRow>
        <div className="sc-inline-actions sc-library-new">
          <button type="button" className="sc-btn" onClick={onNewNote}>
            <FilePlus size={14} />新建笔记
          </button>
          <span className="sc-hint"><BookOpen size={12} /> 导入完成后会自动刷新左侧笔记列表与计数。</span>
        </div>
      </Card>

      <Card
        title="置顶列表管理"
        desc={`当前置顶 ${pins.items.length} 项；与工作台笔记库的置顶区保持同步。`}
        icon={<Pin size={17} />}
        testId="pinned-manage"
      >
        {pins.items.length === 0 ? (
          <p className="sc-hint">还没有置顶笔记或资料。可以在工作台悬停项目点击置顶，或在左侧笔记详情中打开「置顶这篇笔记」。</p>
        ) : (
          <ul className="sc-pin-list">
            {pins.items.map((item) => (
              <li key={item.kind + ':' + item.id} className="sc-pin-row">
                <Badge tone={item.kind === 'note' ? 'accent' : 'neutral'}>{item.kind === 'note' ? '笔记' : '资料'}</Badge>
                <span className={cx('sc-pin-title')}>{pinnedTitle(item)}</span>
                <button
                  type="button"
                  className="sc-btn sc-btn-sm"
                  aria-label={`取消置顶 ${pinnedTitle(item)}`}
                  data-unpin={`${item.kind}:${item.id}`}
                  onClick={() => pins.remove(item.kind, item.id)}
                >
                  <PinOff size={13} />取消置顶
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  )
}
