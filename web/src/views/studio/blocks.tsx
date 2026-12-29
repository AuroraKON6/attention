import type { ReactNode } from 'react'
import { RichText } from '../../components/RichText'

type Kind = 'h1' | 'h2' | 'h3' | 'li' | 'quote' | 'p'
type Block = { kind: Kind; text: string }

function split(text: string): Block[] {
  const out: Block[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('### ')) out.push({ kind: 'h3', text: line.slice(4) })
    else if (line.startsWith('## ')) out.push({ kind: 'h2', text: line.slice(3) })
    else if (line.startsWith('# ')) out.push({ kind: 'h1', text: line.slice(2) })
    else if (line.startsWith('> ')) out.push({ kind: 'quote', text: line.slice(2) })
    else if (/^[-*]\s+/.test(line)) out.push({ kind: 'li', text: line.replace(/^[-*]\s+/, '') })
    else if (/^\d+[.)]\s+/.test(line)) out.push({ kind: 'li', text: line.replace(/^\d+[.)]\s+/, '') })
    else out.push({ kind: 'p', text: line })
  }
  return out
}

/** Headings and lists stay structural; formulas inside a block still go through RichText. */
export function Blocks({ text }: { text: string }) {
  const blocks = split(text)
  const nodes: ReactNode[] = []
  for (let i = 0; i < blocks.length;) {
    if (blocks[i].kind === 'li') {
      const items = []
      let j = i
      while (j < blocks.length && blocks[j].kind === 'li') {
        items.push(<li key={j}><RichText text={blocks[j].text} /></li>)
        j++
      }
      nodes.push(<ul key={i}>{items}</ul>)
      i = j
      continue
    }
    const b = blocks[i]
    const body = <RichText text={b.text} />
    if (b.kind === 'h1') nodes.push(<h2 key={i}>{body}</h2>)
    else if (b.kind === 'h2') nodes.push(<h2 key={i}>{body}</h2>)
    else if (b.kind === 'h3') nodes.push(<h3 key={i}>{body}</h3>)
    else if (b.kind === 'quote') nodes.push(<blockquote key={i}>{body}</blockquote>)
    else nodes.push(<p key={i}>{body}</p>)
    i++
  }
  return <div className="studio-md">{nodes}</div>
}
