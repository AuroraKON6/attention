import { createElement, type ReactNode } from 'react'
import { renderMarkdown, type MdHost } from './richBlocks'
import { RichText } from './RichText'

type Cite = (index: number, label: string) => ReactNode

function Inline({ line, renderInline, onCite }: {
  line: string
  renderInline?: (text: string) => ReactNode
  onCite?: Cite
}) {
  const plain = (value: string) => renderInline ? renderInline(value) : <RichText text={value} />
  if (!onCite) return <>{plain(line)}</>
  return <>{line.split(/(\[\d+\])/g).map((part, i) => {
    const hit = /^\[(\d+)\]$/.exec(part)
    if (!hit) return part ? <span key={i}>{plain(part)}</span> : null
    return <span key={i}>{onCite(Number(hit[1]), part) ?? plain(part)}</span>
  })}</>
}

const host: MdHost = (tag, props, ...children) => createElement(tag, props, ...(children as ReactNode[]))

/** Safe block Markdown. Inline math, emphasis and code stay in RichText. */
export function RichMarkdown({ text, className, renderInline, onCite }: {
  text: string
  className?: string
  renderInline?: (text: string) => ReactNode
  onCite?: Cite
}) {
  return renderMarkdown(
    text,
    host,
    line => <Inline line={line} renderInline={renderInline} onCite={onCite} />,
    className ? 'rich-md ' + className : 'rich-md',
  ) as ReactNode
}
