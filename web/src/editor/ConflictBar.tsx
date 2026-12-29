import { useMemo, useState } from 'react'
import { CopyPlus, GitCompareArrows, RotateCcw } from 'lucide-react'
import { Button, Dialog } from '../components/ui'
import { cx } from '../lib/format'
import { lineDiff } from './diff'
import type { NoteSession } from './session'

/** Gentle, non-blocking notice: the local draft is kept until the user picks a way forward. */
export function ConflictBar({ session, onSavedAsNew, toast }: { session: NoteSession; onSavedAsNew: (id: string) => void; toast: (m: string) => void }) {
  const [busy, setBusy] = useState<'compare' | 'copy' | 'reload' | null>(null)
  const [confirmReload, setConfirmReload] = useState(false)
  const [compare, setCompare] = useState<{ local: string; server: string; serverRev: number } | null>(null)
  const rev = session.conflict?.serverRev

  const run = async (kind: 'compare' | 'copy' | 'reload', fn: () => Promise<void>) => {
    setBusy(kind)
    try {
      await fn()
    } catch {
      toast('网络不可用，本地草稿仍然保留')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="conflict-bar" role="alert">
      <div className="conflict-text">
        <strong>这篇笔记已在别处更新{rev != null ? `（服务器版本 ${rev}）` : ''}</strong>
        <span>你的修改保存在本机草稿里，不会被覆盖，也不会自动上传。</span>
      </div>
      <div className="conflict-actions">
        <Button size="sm" variant="ghost" icon={<GitCompareArrows size={14} />} loading={busy === 'compare'} onClick={() => run('compare', async () => setCompare(await session.compare()))}>
          比较
        </Button>
        <Button
          size="sm"
          variant="secondary"
          icon={<CopyPlus size={14} />}
          loading={busy === 'copy'}
          onClick={() =>
            run('copy', async () => {
              const created = await session.saveAsNew()
              if (created) {
                toast('已另存为新笔记，原笔记已更新为服务器版本')
                onSavedAsNew(created.id)
              }
            })
          }
        >
          另存为新笔记
        </Button>
        {confirmReload ? (
          <Button size="sm" variant="soft" icon={<RotateCcw size={14} />} loading={busy === 'reload'} onClick={() => run('reload', session.reloadFromServer)}>
            确认放弃本地修改
          </Button>
        ) : (
          <Button size="sm" variant="ghost" icon={<RotateCcw size={14} />} onClick={() => setConfirmReload(true)}>
            重新加载
          </Button>
        )}
      </div>
      {compare && <CompareDialog {...compare} onClose={() => setCompare(null)} />}
    </div>
  )
}

function CompareDialog({ local, server, serverRev, onClose }: { local: string; server: string; serverRev: number; onClose: () => void }) {
  const lines = useMemo(() => lineDiff(local, server), [local, server])
  const changed = lines.filter((l) => l.kind !== 'same').length
  return (
    <Dialog title="比较本地草稿与服务器版本" onClose={onClose} wide>
      <div className="compare-legend">
        <span className="compare-chip is-local">仅本地草稿</span>
        <span className="compare-chip is-server">仅服务器版本 {serverRev}</span>
        <span className="subtle">{changed ? `${changed} 行不同` : '两个版本内容相同'}</span>
      </div>
      <pre className="compare-body">
        {lines.map((l, i) => (
          <div key={i} className={cx('compare-line', l.kind !== 'same' && `is-${l.kind}`)}>
            <span className="compare-sign" aria-hidden>
              {l.kind === 'local' ? '本' : l.kind === 'server' ? '服' : ' '}
            </span>
            {l.text || ' '}
          </div>
        ))}
      </pre>
    </Dialog>
  )
}
