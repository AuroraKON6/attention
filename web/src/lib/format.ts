export function clock(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return '--:--'
  const s = Math.max(0, Math.floor(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}

export function pct(x: number | null | undefined): string {
  if (x == null) return '—'
  return `${Math.round(x * 100)}%`
}

export function shortDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

export function relativeDays(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—'
  const days = Math.round((Date.parse(iso) - now) / 86_400_000)
  if (days <= 0) return '今天到期'
  if (days === 1) return '明天'
  return `${days} 天后`
}

export function firstSentence(body: string): string {
  const line = body.trim().split(/\n+/)[0] ?? ''
  const m = line.match(/^.*?[。！？.!?]/)
  return (m ? m[0] : line).slice(0, 80)
}

/** Positive integer seconds for an utterance, as the contract meters voice. */
export function speechSeconds(text: string): number {
  const units = text.replace(/\s+/g, '').length
  return Math.max(1, Math.ceil(units / 4))
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

export function uid(prefix = 'id'): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`
}

/** Splits text into segments, marking case-insensitive matches of any term. */
export function highlight(text: string, terms: string[]): { text: string; hit: boolean }[] {
  const clean = terms.map((t) => t.trim()).filter(Boolean)
  if (!clean.length) return [{ text, hit: false }]
  const re = new RegExp(`(${clean.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi')
  return text
    .split(re)
    .filter((s) => s !== '')
    .map((s) => ({ text: s, hit: clean.some((t) => t.toLowerCase() === s.toLowerCase()) }))
}
