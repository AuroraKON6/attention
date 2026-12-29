import { docs } from '../../api'
import type { Doc } from '../../api/v3types'
import { Button } from '../../components/ui'
import { useApp } from '../../state/app'

/** V14-22 AI-invisibility lock toggle for the open note; no PIN, reading/editing/export stay open. */
export default function NoteAiLockButton({ doc, onChanged }: { doc: Doc; onChanged: () => void }) {
  const { toast } = useApp()
  const locked = doc.ai_excluded === 1
  const inherited = !locked && doc.effective_ai_excluded === 1
  return (
    <Button variant="ghost" size="sm" className="note-ai-lock" data-note-ai-lock
      aria-pressed={locked}
      disabled={inherited}
      title={locked ? '解除后 AI 可见；锁定不影响阅读、编辑与本人导出'
        : inherited ? '继承自上级文件夹的 AI 不可见锁' : '设为 AI 不可见（零 PIN，仍可阅读/编辑/导出）'}
      onClick={async () => {
        const value = locked ? 0 : 1
        try {
          await docs.patch(doc.id, { base_rev: doc.rev, ai_excluded: value })
          onChanged()
          toast(value ? '已设为 AI 不可见' : '已解除 AI 不可见锁')
        } catch { toast('锁定状态更新失败，请重试') }
      }}>
      <span aria-hidden>{locked || inherited ? '🔒' : '🔓'}</span>
      <span className="note-ai-lock-label">{locked ? 'AI 不可见' : inherited ? '继承锁' : 'AI 可见'}</span>
    </Button>
  )
}
