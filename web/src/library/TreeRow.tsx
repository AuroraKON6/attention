import { lazy, Suspense, useState } from 'react'
import { ChevronRight, Ellipsis, FileText, Folder, FolderOpen, Pin, PinOff } from 'lucide-react'
import { apiMode } from '../api'
import type { DocMeta } from '../api/v3types'
import { BrandLoader } from '../components/BrandLoader'
import { cx } from '../lib/format'
import { useApp } from '../state/app'
import type { Library } from './useLibrary'
import { usePinnedContext } from './usePinned'
import type { MenuAction } from './TreeMenu'

// V14-22: the interaction-only menu/rename live in a lazy chunk (TreeMenu) so the
// cold entry stays flat; the lock badge below is data-driven and tiny.
const RenameField = lazy(() => import('./TreeMenu').then((m) => ({ default: m.RenameField })))
const ItemMenu = lazy(() => import('./TreeMenu').then((m) => ({ default: m.ItemMenu })))

export interface TreeActions {
  activeId: string | null
  open: (item: DocMeta) => void
  newIn: (kind: 'note' | 'folder', parent: string | null) => void
  rename: (item: DocMeta, title: string) => Promise<boolean>
  move: (item: DocMeta) => void
  remove: (item: DocMeta) => void
  exportDoc: (item: DocMeta) => void
}

export function TreeNode({ item, depth, lib, actions }: { item: DocMeta; depth: number; lib: Library; actions: TreeActions }) {
  const folder = item.kind === 'folder'
  const open = folder && lib.expanded.has(item.id)
  const kids = lib.children[item.id]
  return (
    <li role="treeitem" aria-expanded={folder ? open : undefined} aria-selected={item.id === actions.activeId}>
      <TreeRow item={item} depth={depth} open={open} onToggle={() => lib.toggle(item.id)} actions={actions} lib={lib} />
      {open && (
        <ul role="group" className="tree-group">
          {kids == null ? (
            <li className="tree-hint" style={{ ['--depth' as string]: depth + 1 }}>
              <BrandLoader variant="inline" /> 正在载入
            </li>
          ) : kids.length === 0 ? (
            <li className="tree-hint" style={{ ['--depth' as string]: depth + 1 }}>
              空文件夹
            </li>
          ) : (
            kids.map((k) => <TreeNode key={k.id} item={k} depth={depth + 1} lib={lib} actions={actions} />)
          )}
        </ul>
      )}
    </li>
  )
}

export function TreeRow({ item, depth, open, onToggle, actions, lib }: {
  item: DocMeta; depth: number; open?: boolean; onToggle?: () => void; actions: TreeActions; lib?: Library
}) {
  const folder = item.kind === 'folder'
  const { me, offline } = useApp()
  const paperOn = me?.learning_profile?.paper_suite_enabled === true && !offline && apiMode === 'live'
  const [menu, setMenu] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const active = item.id === actions.activeId
  const Icon = folder ? (open ? FolderOpen : Folder) : FileText
  const pins = usePinnedContext()
  const pinned = !folder && item.kind === 'note' && (pins?.isPinned('note', item.id) ?? false)
  const locked = item.ai_excluded === 1
  const inherited = !locked && item.effective_ai_excluded === 1

  async function toggleAiLock(value: 0 | 1) {
    if (!lib) throw new Error('no_library')
    await lib.setAiExcluded(item, value)
  }

  return (
    <div
      className={cx('tree-row', active && 'is-active', menu && 'has-menu')}
      style={{ ['--depth' as string]: depth }}
      onContextMenu={(e) => {
        e.preventDefault()
        setMenu(true)
      }}
    >
      {renaming ? (
        <Suspense fallback={null}>
          <RenameField
            initial={item.title}
            icon={<Icon size={15} strokeWidth={1.7} />}
            onDone={async (title) => {
              if (title && title !== item.title && !(await actions.rename(item, title))) return
              setRenaming(false)
            }}
          />
        </Suspense>
      ) : (
        <button className="tree-main" onClick={() => (folder ? onToggle?.() : actions.open(item))} title={item.title}>
          {folder ? <ChevronRight size={14} className={cx('tree-chev', open && 'is-open')} /> : <span className="tree-chev" />}
          <Icon size={15} strokeWidth={1.7} className="tree-icon" />
          <span className="tree-title">{item.title}</span>
          {(locked || inherited) && (
            <span className={cx('tree-ai-lock', inherited && 'is-inherited')} data-ai-lock={locked ? 'own' : 'inherited'}
              title={locked ? 'AI 不可见（本人锁定）' : 'AI 不可见（继承自上级）'} aria-label="AI 不可见">🔒</span>
          )}
        </button>
      )}
      {!renaming && pins && !folder && item.kind === 'note' && (
        <button type="button" className={cx('tree-pin', pinned && 'is-pinned')} aria-pressed={pinned}
          aria-label={pinned ? `取消置顶 ${item.title}` : `置顶 ${item.title}`} title={pinned ? '取消置顶' : '置顶到常用'}
          onClick={() => pins.toggle('note', item.id)}>
          {pinned ? <PinOff size={14} strokeWidth={1.8} /> : <Pin size={14} strokeWidth={1.8} />}
        </button>
      )}
      {!renaming && folder && paperOn && (
        <button type="button" className="tree-more" style={{ opacity: 1, fontSize: 12 }}
          data-paper-matrix-open="" data-paper-parent={item.id} aria-label="论文证据矩阵" title="论文证据矩阵"
          onClick={() => window.dispatchEvent(new CustomEvent('attention:open-paper-matrix', { detail: item.id }))}>
          ▦
        </button>
      )}
      {!renaming && (
        <button className="tree-more" aria-label={`${item.title} 的更多操作`} aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
          <Ellipsis size={15} />
        </button>
      )}
      {menu && (
        <Suspense fallback={null}>
          <ItemMenu
            folder={folder}
            aiExcluded={locked ? 1 : 0}
            effectiveAiExcluded={item.effective_ai_excluded === 1 ? 1 : 0}
            onAiLock={(value) => toggleAiLock(value)}
            onClose={() => setMenu(false)}
            onPick={(what: MenuAction) => {
              setMenu(false)
              if (what === 'note' || what === 'folder') actions.newIn(what, item.id)
              if (what === 'rename') setRenaming(true)
              if (what === 'move') actions.move(item)
              if (what === 'export') actions.exportDoc(item)
              if (what === 'delete') actions.remove(item)
            }}
          />
        </Suspense>
      )}
    </div>
  )
}
