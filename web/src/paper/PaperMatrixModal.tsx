import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ApiError } from '../api'
import { navigate } from '../lib/hooks'
import { exportPaperMatrixMarkdown } from './export'
import { fetchPaperMatrix } from './matrixApi'
import type { PaperCell, PaperCitation, PaperDoc, PaperMatrixSnapshot } from './types'
import './paper-matrix.css'

const CELL_COLUMNS: { key: 'question' | 'method' | 'finding' | 'limitation' | 'source'; label: string }[] = [
  { key: 'question', label: '研究问题' },
  { key: 'method', label: '核心方法' },
  { key: 'finding', label: '关键结论' },
  { key: 'limitation', label: '局限与反例' },
  { key: 'source', label: '来源' },
]

function errorInfo(error: unknown): string {
  if (!(error instanceof ApiError)) return '加载失败，请稍后重试'
  if (error.status === 401) return '登录已过期，请重新登录（401）'
  if (error.status === 403) return '未开启论文套件或无权访问（403）'
  if (error.status === 404) return '目录不存在或已删除（404）'
  if (error.status === 413) return '矩阵内容过大，请缩小目录后重试（413）'
  if (error.status === 429) return '请求过于频繁，请稍后重试（429）'
  if (error.isNetwork) return '网络不可用，请检查连接后重试'
  return `加载失败（HTTP ${error.status}），请稍后重试`
}

function diagnostic(doc: PaperDoc): string {
  if (doc.parse_status === 'invalid_frontmatter') return `非法 frontmatter：${doc.parse_reason || 'unknown'}`
  if (doc.parse_status === 'no_frontmatter') return '无 frontmatter'
  return ''
}

function CitationView({ citation, onJump }: { citation: PaperCitation; onJump: (c: PaperCitation) => void }) {
  if (!citation.verified) {
    return <span className="pm-cite pm-cite-muted">未验证出处</span>
  }
  const where = citation.page != null ? `第 ${citation.page} 页` : citation.label || ''
  const text = `${citation.source_title || '未知文献'}${where ? ` · ${where}` : ''}`
  return (
    <button
      type="button"
      className="pm-cite pm-cite-jump"
      data-paper-citation-jump=""
      title={`打开出处：${text}`}
      onClick={() => onJump(citation)}
    >
      {text}
    </button>
  )
}

function CellView({ cell, onJump }: { cell: PaperCell; onJump: (c: PaperCitation) => void }) {
  const text = cell.text ?? ''
  if (!text.trim()) return <span className="pm-empty">—</span>
  const hasVerified = cell.citations.some((citation) => citation.verified)
  return (
    <div className="pm-cell-body">
      <span className="pm-cell-text">{text}</span>
      {!hasVerified && <span className="pm-no-evidence" data-paper-no-evidence="">无出处</span>}
      {cell.citations.length > 0 && (
        <span className="pm-cites">
          {cell.citations.map((citation, index) => (
            <CitationView key={`${citation.id}-${index}`} citation={citation} onJump={onJump} />
          ))}
        </span>
      )}
    </div>
  )
}

export default function PaperMatrixModal({ parentId, onClose }: { parentId: string; onClose: () => void }) {
  const [snapshot, setSnapshot] = useState<PaperMatrixSnapshot | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const run = useRef(0)

  const load = useCallback(async () => {
    const id = ++run.current
    setLoading(true)
    setError('')
    try {
      const next = await fetchPaperMatrix(parentId || null)
      if (id !== run.current) return
      setSnapshot(next)
    } catch (cause) {
      if (id !== run.current) return
      setSnapshot(null)
      setError(errorInfo(cause))
    } finally {
      if (id === run.current) setLoading(false)
    }
  }, [parentId])

  useEffect(() => {
    void load()
    return () => { run.current += 1 }
  }, [load])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const jump = useCallback((citation: PaperCitation) => {
    if (!citation.verified || !citation.source_id) return
    onClose()
    navigate('learn', { source: citation.source_id, annotation: citation.id })
  }, [onClose])

  const download = useCallback(() => {
    if (!snapshot) return
    const markdown = exportPaperMatrixMarkdown(snapshot)
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = 'paper-matrix.md'
    anchor.rel = 'noopener'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }, [snapshot])

  return createPortal(
    <div className="pm-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="pm-dialog" role="dialog" aria-modal="true" aria-label="论文证据对比矩阵" data-testid="paper-matrix-modal">
        <header className="pm-head">
          <div className="pm-heading">
            <h2>论文证据对比矩阵</h2>
            <p>只读快照 · 单目录最多 30 篇 · 不改写原笔记</p>
          </div>
          <div className="pm-actions">
            <button type="button" className="pm-btn" data-paper-matrix-refresh="" disabled={loading} onClick={() => void load()}>
              {loading ? '刷新中…' : '刷新'}
            </button>
            <button type="button" className="pm-btn pm-btn-primary" data-paper-matrix-export="" disabled={!snapshot || loading} onClick={download}>
              导出 .md
            </button>
            <button type="button" className="pm-btn pm-close" aria-label="关闭矩阵" onClick={onClose}>×</button>
          </div>
        </header>

        {snapshot?.over_limit && (
          <div className="pm-warning" data-paper-matrix-over-limit="" role="status">
            超过 30 篇，仅显示前 30 篇，请缩小目录
          </div>
        )}

        {error && (
          <div className="pm-error" data-paper-matrix-error="" role="alert">
            <span>{error}</span>
            <button type="button" className="pm-btn" data-paper-matrix-retry="" onClick={() => void load()}>重试</button>
          </div>
        )}

        {loading && !snapshot && !error && (
          <div className="pm-loading" data-paper-matrix-loading="" aria-busy="true">正在读取只读快照…</div>
        )}

        {snapshot && (
          <div className="pm-table-wrap">
            <table className="pm-table" data-paper-matrix-table="">
              <thead>
                <tr>
                  <th scope="col">笔记</th>
                  <th scope="col">自记轮次</th>
                  {CELL_COLUMNS.map((column) => <th key={column.key} scope="col">{column.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {snapshot.docs.length === 0 ? (
                  <tr><td colSpan={2 + CELL_COLUMNS.length} className="pm-empty-row">此目录暂无笔记</td></tr>
                ) : snapshot.docs.map((doc) => (
                  <tr key={doc.id} data-paper-doc-id={doc.id} data-paper-parse-status={doc.parse_status}>
                    <th scope="row" className="pm-note-cell">
                      <span className="pm-note-title">{doc.title}</span>
                      {diagnostic(doc) && (
                        <span className="pm-diagnostic" data-paper-parse-diagnostic="">{diagnostic(doc)}</span>
                      )}
                    </th>
                    <td>
                      <span className="pm-pass" data-paper-pass-badge="">{doc.read_pass ? `${doc.read_pass}（自记）` : '—（自记）'}</span>
                    </td>
                    {CELL_COLUMNS.map((column) => (
                      <td key={column.key}>
                        <CellView cell={doc.cells[column.key]} onJump={jump} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
