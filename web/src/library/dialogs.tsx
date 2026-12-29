import { useState } from 'react'
import { ChevronRight, Folder, FolderOpen, Library as LibraryIcon } from 'lucide-react'
import { docs } from '../api'
import type { DocMeta } from '../api/v3types'
import { Banner, Button, Dialog } from '../components/ui'
import { cx } from '../lib/format'
import { describeError, type Library } from './useLibrary'

export function MoveDialog({ item, lib, onMove, onClose }: { item: DocMeta; lib: Library; onMove: (parent: string | null) => Promise<void>; onClose: () => void }) {
  const [target, setTarget] = useState<string | null>(item.parent_id)
  const [open, setOpen] = useState<Set<string>>(() => new Set())
  const [local, setLocal] = useState<Record<string, DocMeta[]>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const kidsOf = (id: string) => (local[id] ?? lib.children[id])?.filter((d) => d.kind === 'folder')

  const expand = (id: string) => {
    setOpen((s) => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    if (!local[id] && !lib.children[id]) {
      docs.list(id).then(
        (items) => setLocal((l) => ({ ...l, [id]: items })),
        () => setLocal((l) => ({ ...l, [id]: [] })),
      )
    }
  }

  const renderFolders = (list: DocMeta[] | undefined, depth: number) =>
    list?.map((f) => {
      const self = f.id === item.id
      const isOpen = open.has(f.id)
      return (
        <li key={f.id}>
          <div className={cx('pick-row', target === f.id && 'is-picked', self && 'is-disabled')} style={{ ['--depth' as string]: depth }}>
            <button className="pick-chev" aria-label={isOpen ? '收起' : '展开'} disabled={self} onClick={() => expand(f.id)}>
              <ChevronRight size={14} className={cx('tree-chev', isOpen && 'is-open')} />
            </button>
            <button className="pick-main" disabled={self} onClick={() => setTarget(f.id)}>
              {isOpen ? <FolderOpen size={15} strokeWidth={1.7} /> : <Folder size={15} strokeWidth={1.7} />}
              <span className="tree-title">{f.title}</span>
            </button>
          </div>
          {isOpen && !self && <ul>{renderFolders(kidsOf(f.id), depth + 1)}</ul>}
        </li>
      )
    })

  return (
    <Dialog
      title={`移动「${item.title}」`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={target === item.parent_id}
            onClick={async () => {
              setBusy(true)
              setError(null)
              try {
                await onMove(target)
                onClose()
              } catch (e) {
                setError(describeError(e, '移动失败，请重试'))
              } finally {
                setBusy(false)
              }
            }}
          >
            移动到这里
          </Button>
        </>
      }
    >
      {error && <Banner tone="danger" title={error} />}
      <ul className="pick-tree" role="tree" aria-label="目标文件夹">
        <li>
          <div className={cx('pick-row', target === null && 'is-picked')} style={{ ['--depth' as string]: 0 }}>
            <span className="pick-chev" />
            <button className="pick-main" onClick={() => setTarget(null)}>
              <LibraryIcon size={15} strokeWidth={1.7} />
              <span className="tree-title">笔记库根目录</span>
            </button>
          </div>
        </li>
        {renderFolders(lib.children[''], 0)}
      </ul>
    </Dialog>
  )
}

export function DeleteDialog({ item, onDelete, onClose }: { item: DocMeta; onDelete: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const folder = item.kind === 'folder'
  return (
    <Dialog
      title={`删除${folder ? '文件夹' : '笔记'}「${item.title}」？`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            className="btn-danger"
            loading={busy}
            onClick={async () => {
              setBusy(true)
              setError(null)
              try {
                await onDelete()
                onClose()
              } catch (e) {
                setError(describeError(e, '删除失败，请重试'))
              } finally {
                setBusy(false)
              }
            }}
          >
            删除
          </Button>
        </>
      }
    >
      {error && <Banner tone="warn" title={error} />}
      <p className="dialog-text">
        {folder
          ? '只能删除空文件夹。里面还有笔记时，请先移走或逐一删除。'
          : '删除后，其他笔记里指向它的双链会显示为「未创建」。资料、摘录与复习记录都不受影响。'}
      </p>
    </Dialog>
  )
}
