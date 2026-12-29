import type { PaperCell, PaperCitation, PaperDoc, PaperMatrixSnapshot } from './types'

const HEADERS = ['笔记', '自记轮次', '研究问题', '核心方法', '关键结论', '局限与反例']
const SEPARATOR = '| --- | --- | --- | --- | --- | --- |'
const CELL_KEYS = ['question', 'method', 'finding', 'limitation'] as const

/** Escape HTML first, then Markdown table/backslash/backtick/brackets, then fold newlines. */
export function escapeTableCell(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\r\n|\r|\n/g, '<br>')
}

/** Link labels use the same inert escaping so readable labels stay plain text. */
export function escapeLinkLabel(value: string): string {
  return escapeTableCell(value)
}

function renderCitation(citation: PaperCitation): string {
  if (!citation.verified || !citation.source_id) return ''
  const title = citation.source_title || '未知文献'
  const locator = citation.page != null ? ` p.${citation.page}` : citation.label ? ` ${citation.label}` : ''
  return `[${escapeLinkLabel(title + locator)}](lumina://annotation/${citation.id})`
}

function renderCell(cell: PaperCell): string {
  const text = cell.text ?? ''
  if (!text.trim()) return ''
  const verified = cell.citations.filter((citation) => citation.verified && citation.source_id)
  if (!verified.length) return `${escapeTableCell(text)}（无出处）`
  return `${escapeTableCell(text)} ${verified.map(renderCitation).join(' ')}`
}

function renderRow(doc: PaperDoc): string {
  const note = escapeTableCell(doc.title)
  const pass = doc.read_pass ? `${escapeTableCell(doc.read_pass)}（自记）` : '—'
  const cells = CELL_KEYS.map((key) => renderCell(doc.cells[key]))
  return `| ${[note, pass, ...cells].join(' | ')} |`
}

/** Pure, deterministic Markdown export from the in-memory frozen snapshot. */
export function exportPaperMatrixMarkdown(snapshot: PaperMatrixSnapshot): string {
  const lines = [
    `| ${HEADERS.join(' | ')} |`,
    SEPARATOR,
    ...snapshot.docs.map(renderRow),
  ]
  return lines.join('\n') + '\n'
}
