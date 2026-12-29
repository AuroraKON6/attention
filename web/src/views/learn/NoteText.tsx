import { Fragment } from 'react'
import { cx, highlight } from '../../lib/format'

// Only strip paired delimiters. The editable body stays verbatim, including HTML.
const inline = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\$\$[^$\n]+\$\$|\$[^$\n]+\$|\\\(.+?\\\)|\\\[.+?\\\])/g

function paragraph(line: string, quotes: string[], hovered?: string) {
  const parts = line.split(inline).map((raw, i) => {
    if (i % 2 === 0) return { tag: Fragment, text: raw }
    const tag = raw[0] === '`' ? 'code' : raw[0] === '*' ? 'strong' : 'var'
    const trim = tag === 'code' || (raw.startsWith('$') && !raw.startsWith('$$')) ? 1 : 2
    return { tag, text: raw.slice(trim, -trim) }
  })

  // Match on visible text, then split the mark across formatting boundaries.
  const segments = highlight(parts.map((p) => p.text).join(''), quotes)
  let index = 0
  let offset = 0
  return parts.map(({ tag: Tag, text }, i) => {
    const children = []
    let left = text.length
    while (left > 0) {
      const segment = segments[index]
      const piece = segment.text.slice(offset, offset + left)
      const hover = hovered && hovered.toLowerCase() === segment.text.toLowerCase()
      children.push(segment.hit ? <mark key={index} className={cx('l1-mark', hover && 'is-hover')}>{piece}</mark> : piece)
      left -= piece.length
      offset += piece.length
      if (offset === segment.text.length) {
        index++
        offset = 0
      }
    }
    return <Tag key={i}>{children}</Tag>
  })
}

export function NoteText({ body, quotes, hovered }: { body: string; quotes: string[]; hovered?: string }) {
  return body.split(/\r?\n/).map((line, i) => line.trim() ? (
    <p key={i} className={cx(line.startsWith('补充：') && 'is-appended')}>
      {paragraph(line, quotes, hovered)}
    </p>
  ) : null)
}
