export type DiffLine = { kind: 'same' | 'local' | 'server'; text: string }

const MAX_CELLS = 4_000_000

/** Line-level LCS diff between the local draft and the server copy. */
export function lineDiff(local: string, server: string): DiffLine[] {
  const a = local.split('\n')
  const b = server.split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const head = a.slice(0, start).map((text): DiffLine => ({ kind: 'same', text }))
  const tail = a.slice(endA).map((text): DiffLine => ({ kind: 'same', text }))
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  const n = midA.length
  const m = midB.length
  if ((n + 1) * (m + 1) > MAX_CELLS) {
    return [...head, ...midA.map((text): DiffLine => ({ kind: 'local', text })), ...midB.map((text): DiffLine => ({ kind: 'server', text })), ...tail]
  }
  const w = m + 1
  const table = new Uint32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * w + j] = midA[i] === midB[j] ? table[(i + 1) * w + j + 1] + 1 : Math.max(table[(i + 1) * w + j], table[i * w + j + 1])
    }
  }
  const mid: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      mid.push({ kind: 'same', text: midA[i] })
      i++
      j++
    } else if (table[(i + 1) * w + j] >= table[i * w + j + 1]) mid.push({ kind: 'local', text: midA[i++] })
    else mid.push({ kind: 'server', text: midB[j++] })
  }
  while (i < n) mid.push({ kind: 'local', text: midA[i++] })
  while (j < m) mid.push({ kind: 'server', text: midB[j++] })
  return [...head, ...mid, ...tail]
}
