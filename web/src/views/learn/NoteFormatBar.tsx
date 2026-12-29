import type { RefObject } from 'react'
import { Bold, Code, Hash, Italic, Link2, List, Quote, Sigma, Workflow, type LucideIcon } from 'lucide-react'
import { apiMode } from '../../api'
import { WarmTooltip, WarmTooltipGroup } from '../../components/WarmTooltip'
import type { EditorHandle, FormatKind } from '../../editor/NoteEditor'
import { useApp } from '../../state/app'

const ACTIONS: [FormatKind, string, string, LucideIcon][] = [
  ['bold', '加粗', '⌘B', Bold],
  ['italic', '斜体', '⌘I', Italic],
  ['heading', '标题', '#', Hash],
  ['code', '行内代码', '`', Code],
  ['math', '数学公式', '$', Sigma],
  ['wiki', '双链笔记', '[[', Link2],
  ['list', '无序列表', '-', List],
  ['quote', '引用', '>', Quote],
  ['flow', '流程图', '', Workflow],
]

/** Compact formatting shortcuts on the tag row, right of `# 添加标签`. */
export function NoteFormatBar({ handle, docId }: { handle: RefObject<EditorHandle | null>; docId?: string | null }) {
  const { me, offline, toast } = useApp()
  const paperOn = me?.learning_profile?.paper_suite_enabled === true && !offline && apiMode === 'live'

  const insertTemplate = async () => {
    const targetDocId = docId
    const editor = handle.current
    if (!editor || !targetDocId || editor.docId() !== targetDocId) {
      toast('请先打开当前笔记，再插入论文三遍模板')
      return
    }
    try {
      const { PAPER_TEMPLATE, hasFrontmatter } = await import('../../paper/template')
      const active = handle.current
      if (!active || active.docId() !== targetDocId) return
      const text = active.getText()
      if (hasFrontmatter(text)) {
        toast('已有 frontmatter，未覆盖；请手动合并论文三遍模板')
        return
      }
      const payload = text.length === 0 ? PAPER_TEMPLATE : `${PAPER_TEMPLATE}\n\n`
      if (!active.insertAtStart(payload, targetDocId)) {
        toast('请先结束输入后再插入论文三遍模板')
        return
      }
      toast('已插入论文三遍模板，可一次撤销')
    } catch {
      toast('论文模板载入失败，请稍后重试')
    }
  }

  return (
    <div className="note-format-bar" role="toolbar" aria-label="快捷格式">
      <WarmTooltipGroup delay={320} warmWindow={300} travel={300} lean={8}>
        {ACTIONS.map(([kind, label, shortcut, Icon]) => (
          <WarmTooltip key={kind} content={label} shortcut={shortcut} side="top" arrow>
            <button
              type="button"
              className="note-format-btn"
              aria-label={label}
              data-flow-insert={kind === 'flow' ? '' : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handle.current?.applyFormat(kind)}
            >
              <Icon size={15} strokeWidth={1.8} aria-hidden />
            </button>
          </WarmTooltip>
        ))}
        {paperOn && docId && (
          <WarmTooltip content="插入论文三遍模板" side="top" arrow>
            <button
              type="button"
              className="note-format-btn"
              aria-label="插入论文三遍模板"
              data-paper-template-insert=""
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void insertTemplate()}
            >
              <span aria-hidden style={{ fontSize: 11, fontWeight: 700 }}>三遍</span>
            </button>
          </WarmTooltip>
        )}
      </WarmTooltipGroup>
    </div>
  )
}
