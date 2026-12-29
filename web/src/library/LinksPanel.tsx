import { ArrowUpRight, CircleDashed, Link2, ListTree, RotateCw, Split, X } from 'lucide-react'
import { docs } from '../api'
import type { OutLink } from '../api/v3types'
import { Button } from '../components/ui'
import type { Heading } from '../editor/outline'
import { cx } from '../lib/format'
import { useAsync } from '../lib/hooks'

const STATUS_LABEL = { resolved: '', ambiguous: '重名', unresolved: '未创建' } as const

/** Right-hand context: live outline, outgoing `[[links]]` and backlinks of the open note. */
export function LinksPanel({
  docId,
  refreshKey,
  headings,
  links,
  linksError,
  retryLinks,
  onHeading,
  onOpenDoc,
  onOpenToken,
  onClose,
}: {
  docId: string | null
  /** Backlinks are refetched when this changes (note switch, rename). */
  refreshKey: string
  headings: Heading[]
  links: OutLink[]
  linksError: boolean
  retryLinks: () => void
  onHeading: (from: number) => void
  onOpenDoc: (id: string, offset?: number) => void
  onOpenToken: (link: OutLink) => void
  onClose?: () => void
}) {
  const backlinks = useAsync(() => docs.backlinks(docId!), [docId, refreshKey], Boolean(docId))
  const top = headings.length ? Math.min(...headings.map((h) => h.level)) : 1
  const unique = links.filter((l, i) => links.findIndex((x) => x.token === l.token && x.alias === l.alias) === i)

  return (
    <aside className="context-panel" aria-label="大纲与链接">
      {onClose && (
        <div className="context-head">
          <span>大纲与链接</span>
          <Button variant="ghost" size="sm" icon={<X size={15} />} aria-label="收起" onClick={onClose} />
        </div>
      )}
      <section className="context-section">
        <h3 className="context-label">
          <ListTree size={16} strokeWidth={1.8} /> 大纲 <span className="context-count">{headings.length || ''}</span>
        </h3>
        {headings.length === 0 ? (
          <p className="context-empty">用 # 开头写标题，这里会自动生成大纲。</p>
        ) : (
          <ol className="outline">
            {headings.map((h, i) => (
              <li key={`${h.from}-${i}`} style={{ ['--indent' as string]: h.level - top }}>
                <button className="outline-item" onClick={() => onHeading(h.from)} title={h.text}>
                  {h.text}
                </button>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="context-section">
        <h3 className="context-label">
          <Link2 size={16} strokeWidth={1.8} /> 出链 <span className="context-count">{unique.length || ''}</span>
        </h3>
        {linksError ? (
          <Button variant="ghost" size="sm" icon={<RotateCw size={12} />} aria-label="重新载入出链" onClick={retryLinks}>
            出链载入失败，重试
          </Button>
        ) : unique.length === 0 ? (
          <p className="context-empty">输入 [[ 可以链接到其他笔记。</p>
        ) : (
          <ul className="link-list">
            {unique.map((l) => (
              <li key={`${l.token}|${l.alias ?? ''}`}>
                <button className={cx('link-item', `is-${l.status}`)} onClick={() => onOpenToken(l)} title={l.path ?? l.token}>
                  {l.status === 'resolved' ? <ArrowUpRight size={13} /> : l.status === 'ambiguous' ? <Split size={13} /> : <CircleDashed size={13} />}
                  <span className="link-title">{l.alias || l.token}</span>
                  {STATUS_LABEL[l.status] && <span className="link-status">{STATUS_LABEL[l.status]}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="context-section">
        <h3 className="context-label">
          <ArrowUpRight size={16} strokeWidth={1.8} className="flip" /> 反向链接 <span className="context-count">{backlinks.data?.length || ''}</span>
        </h3>
        {backlinks.loading && !backlinks.data ? (
          <p className="context-empty">正在查找…</p>
        ) : backlinks.error != null ? (
          <Button variant="ghost" size="sm" icon={<RotateCw size={12} />} aria-label="重新载入反向链接" onClick={backlinks.reload}>
            反向链接载入失败，重试
          </Button>
        ) : !backlinks.data?.length ? (
          <p className="context-empty">还没有其他笔记链接到这里。</p>
        ) : (
          <ul className="link-list">
            {backlinks.data.map((b) => (
              <li key={`${b.doc_id}:${b.offset}`}>
                <button className="backlink" onClick={() => onOpenDoc(b.doc_id, b.offset)}>
                  <span className="link-title">{b.title}</span>
                  <span className="backlink-snippet">{b.snippet}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  )
}
