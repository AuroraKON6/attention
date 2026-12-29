// V14-20 per-sentence evidence support. A sentence is "supported" only when, after
// stripping Markdown decoration and citation markers and normalizing whitespace, it is
// at least 6 characters and lies wholly inside ONE evidence segment. Existence is not
// proof of a correct inference; neighbouring segments are never spliced together.
import type { Citation } from '../api/v3_ai'

export interface SentenceSupport {
  text: string
  supported: boolean
}

const MARK = /`{1,3}[^`\n]*`{1,3}|\*\*|__|~~|^\s{0,3}#{1,6}\s|^\s{0,3}>\s?|^\s*[-*+]\s|^\s*\d+[.)]\s|<[^<>\n]{1,80}>|\[\\?\^?\\?\d{1,3}\\]?\]/gm
const CITE = /\[(\d{1,3})\]/g
const SENTENCE = /[^。！？!?；;\n]+[。！？!?；;]?/g

export function normalize(text: string): string {
  return (text || '').normalize('NFC').replace(MARK, '').replace(/\s+/g, ' ').trim()
}

export function splitSentences(answer: string): string[] {
  const out: string[] = []
  for (const chunk of (answer || '').split(/\n+/)) {
    for (const match of chunk.matchAll(SENTENCE)) {
      const cleaned = normalize(match[0])
      if (cleaned) out.push(cleaned)
    }
  }
  return out
}

/** `segments` are the original evidence segments; falls back to passage/snippet for old responses. */
export function sentenceSupport(answer: string, citations: Citation[]): SentenceSupport[] {
  const bodies = citations.flatMap((c) => {
    const segments = (c as Citation & { segments?: { text?: string }[] }).segments
    if (Array.isArray(segments) && segments.length) {
      return segments.map((s) => normalize(s?.text ?? '')).filter(Boolean)
    }
    return [normalize(c.passage ?? c.snippet ?? '')].filter(Boolean)
  })
  return splitSentences(answer).map((raw) => {
    const kept = raw.replace(CITE, '').trim()
    const chars = Array.from(kept).length
    const supported = chars >= 6 && bodies.some((body) => body.includes(kept))
    return { text: raw.trim(), supported }
  })
}
