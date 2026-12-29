import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Download, FilePlus, FolderInput, FolderPlus, Lock, Pencil, Trash2, Unlock } from 'lucide-react'
import { cx } from '../lib/format'
import { useEscape } from '../lib/shortcuts'
import { useApp } from '../state/app'

// V14-22: the tree context menu and inline rename are interaction-only, so they are
// lazy-loaded (keeps the cold entry flat) and carry the AI-invisibility lock toggle.

export type MenuAction = 'note' | 'folder' | 'rename' | 'move' | 'export' | 'delete'

export function RenameField({ initial, icon, onDone }: { initial: string; icon: ReactNode; onDone: (title: string | null) => void }) {
  const [value, setValue] = useState(initial)
  const done = useRef(false)
  const finish = (v: string | null) => {
    if (done.current) return
    done.current = true
    onDone(v?.trim() || null)
    window.setTimeout(() => { done.current = false }, 0)
  }
  return (
    <form
      className="tree-rename"
      onSubmit={(e) => {
        e.preventDefault()
        finish(value)
      }}
    >
      <span className="tree-chev" />
      {icon}
      <input
        autoFocus
        className="tree-rename-input"
        value={value}
        aria-label="新名称"
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => finish(value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            finish(null)
          }
        }}
      />
    </form>
  )
}

export function ItemMenu({ folder, aiExcluded, effectiveAiExcluded, onAiLock, onPick, onClose }: {
  folder: boolean
  aiExcluded: 0 | 1
  effectiveAiExcluded: 0 | 1
  onAiLock: (value: 0 | 1) => Promise<void>
  onPick: (a: MenuAction) => void
  onClose: () => void
}) {
  const { toast } = useApp()
  const ref = useRef<HTMLDivElement>(null)
  useEscape(true, onClose)
  useEffect(() => {
    const close = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose()
    }
    const t = window.setTimeout(() => window.addEventListener('pointerdown', close), 0)
    return () => {
      window.clearTimeout(t)
      window.removeEventListener('pointerdown', close)
    }
  }, [onClose])
  const items: [MenuAction, string, typeof Pencil][] = [
    ...(folder
      ? ([
          ['note', '在此新建笔记', FilePlus],
          ['folder', '新建子文件夹', FolderPlus],
        ] as [MenuAction, string, typeof Pencil][])
      : []),
    ['rename', '重命名', Pencil],
    ['move', '移动到…', FolderInput],
    ...(!folder ? ([['export', '导出 Markdown', Download]] as [MenuAction, string, typeof Pencil][]) : []),
    ['delete', '删除', Trash2],
  ]
  const locked = aiExcluded === 1
  const inherited = !locked && effectiveAiExcluded === 1
  return (
    <div ref={ref} className="menu tree-menu" role="menu">
      {items.map(([id, label, Icon]) => (
        <button key={id} role="menuitem" className={cx('menu-item', id === 'delete' && 'is-danger')} onClick={() => onPick(id)}>
          <Icon size={14} strokeWidth={1.7} />
          <span className="menu-label">{label}</span>
        </button>
      ))}
      <button
        type="button"
        role="menuitem"
        className="menu-item"
        data-ai-lock-toggle
        aria-pressed={locked}
        disabled={inherited}
        title={inherited ? '继承自上级文件夹的 AI 不可见锁' : '锁定后 AI 不可见，仍可阅读、编辑与本人导出'}
        onClick={() => {
          const next = locked ? 0 : 1
          onClose()
          onAiLock(next).then(
            () => toast(next ? '已设为 AI 不可见，仍可阅读、编辑与本人导出' : '已解除 AI 不可见锁'),
            () => toast('锁定状态更新失败，请刷新后重试'),
          )
        }}
      >
        {locked ? <Unlock size={14} strokeWidth={1.7} /> : <Lock size={14} strokeWidth={1.7} />}
        <span className="menu-label">{locked ? '解除 AI 不可见锁' : inherited ? 'AI 不可见（继承）' : '设为 AI 不可见'}</span>
      </button>
    </div>
  )
}
