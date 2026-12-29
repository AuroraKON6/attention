// V14-29 account-free first-win practice. Pure, deterministic, zero side effects:
// no tenant/JWT, no storage writes, no learning API/WS, no cloud model. Everything
// here runs in memory and is discarded when the guest exits (frozen contract §3).

export interface GuestSample {
  id: string
  title: string
  text: string
}

export const GUEST_SAMPLES: GuestSample[] = [
  {
    id: 'cs408',
    title: '考研 408 · 数据结构短段',
    text: '栈是一种只允许在一端进行插入或删除的线性表。队列则允许在一端插入、另一端删除。二叉树的先序遍历先访问根结点，再遍历左子树和右子树。时间复杂度用来衡量算法随规模增长的趋势。',
  },
  {
    id: 'math',
    title: '高等数学 · 导数短段',
    text: '导数刻画函数在某一点的瞬时变化率。可导一定连续，但连续不一定可导。拉格朗日中值定理把函数增量与某点导数联系起来。定积分可以理解为曲边梯形面积的极限。',
  },
]

export interface GuestSentence {
  id: number
  text: string
  blanked: string
  answer: string
  start: number
  end: number
}

export interface GuestPractice {
  source: string
  fullText: string
  sentences: GuestSentence[]
}

export const GUEST_MIN = 1
export const GUEST_MAX = 4000

export function guestLength(text: string): number {
  return Array.from(text).length
}

export function validGuestText(text: string): boolean {
  const n = guestLength(text.trim())
  return n >= GUEST_MIN && n <= GUEST_MAX
}

/** FNV-1a: a stable, dependency-free hash so the same text always blanks the same spot. */
function hash(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

function splitSentences(text: string): { text: string; start: number; end: number }[] {
  const out: { text: string; start: number; end: number }[] = []
  const re = /[^。！？；!?;\n]+[。！？；!?;]?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const raw = m[0]
    const trimmed = raw.trim()
    if (!trimmed) continue
    const lead = raw.indexOf(trimmed)
    out.push({ text: trimmed, start: m.index + lead, end: m.index + lead + trimmed.length })
  }
  return out
}

const PUNCT = new Set(Array.from('，。！？；：、（）《》“”‘’…—,.!?;:()[]"\''))

/** Deterministically blank one 2..4 character keyword per sentence. */
export function buildPractice(text: string, source: string): GuestPractice {
  const sentences: GuestSentence[] = []
  splitSentences(text).forEach((s, i) => {
    const chars = Array.from(s.text)
    const candidates: number[] = []
    for (let k = 0; k < chars.length; k++) if (!PUNCT.has(chars[k]) && /\S/.test(chars[k])) candidates.push(k)
    if (candidates.length < 2) {
      sentences.push({ id: i, text: s.text, blanked: s.text, answer: '', start: s.start, end: s.end })
      return
    }
    const h = hash(s.text)
    const len = Math.min(2 + (h % 3), candidates.length)
    const pick = candidates[(h >>> 3) % candidates.length]
    const answer = chars.slice(pick, pick + len).join('')
    const blanked = chars.slice(0, pick).join('') + '____' + chars.slice(pick + len).join('')
    sentences.push({ id: i, text: s.text, blanked, answer, start: s.start, end: s.end })
  })
  return { source, fullText: text, sentences }
}

export interface CharCell {
  ch: string
  state: 'ok' | 'bad' | 'extra'
}

/** Char-by-char (Unicode code point) comparison of the closed-book answer. */
export function compareChars(expected: string, given: string): { ok: boolean; cells: CharCell[] } {
  const exp = Array.from(expected)
  const got = Array.from(given)
  const cells: CharCell[] = []
  const n = Math.max(exp.length, got.length)
  for (let i = 0; i < n; i++) {
    if (i >= exp.length) cells.push({ ch: got[i], state: 'extra' })
    else if (i >= got.length) cells.push({ ch: exp[i], state: 'bad' })
    else cells.push({ ch: exp[i], state: exp[i] === got[i] ? 'ok' : 'bad' })
  }
  return { ok: exp.length === got.length && exp.every((c, i) => c === got[i]), cells }
}

/** Export a plain-text card pack (front = blanked sentence, back = answer). Local only. */
export function exportTextCard(practice: GuestPractice): string {
  const lines = ['# Attention 访客文本卡（本地导出，未上传）', '']
  practice.sentences.forEach((s, i) => {
    if (!s.answer) return
    lines.push(`卡 ${i + 1}`, `正面：${s.blanked}`, `背面：${s.answer}`, '')
  })
  return lines.join('\n')
}
