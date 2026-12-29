// V14-21 session-only outbound audit. Memory-only (never persisted), keeps the last
// 20 desensitized records, and is wiped on logout / account switch. No body, prompt,
// key, URL auth parameter or absolute path is ever stored (frozen contract §3).
export interface OutboundAuditEntry {
  time: string
  purpose: string
  service: string
  chars: number
  images: number
  speech_chars: number
  hash_prefix: string
  status: 'confirmed' | 'sent' | 'stale' | 'cancelled'
}

const LIMIT = 20
const CLEAR_EVENT = 'attention:outbound-audit-clear'
const CHANGED_EVENT = 'attention:outbound-audit-changed'
let entries: OutboundAuditEntry[] = []
let owner = ''

function notify(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGED_EVENT))
}

function clear(): void {
  entries = []
}

if (typeof window !== 'undefined') {
  window.addEventListener(CLEAR_EVENT, () => { clear(); owner = ''; notify() })
  window.addEventListener('attention:user-switch', (event) => {
    const next = (event as CustomEvent<unknown>).detail
    if (typeof next === 'string' && next !== owner) { clear(); owner = next; notify() }
  })
}

/** Record a desensitized audit row; only the hash prefix is kept, never the hash body. */
export function recordOutbound(input: {
  purpose: string
  service: string
  chars: number
  images: number
  speech_chars: number
  context_hash: string
  status: OutboundAuditEntry['status']
}, userId: string): void {
  if (owner !== userId) {
    clear()
    owner = userId
  }
  entries.push({
    time: new Date().toISOString(),
    purpose: input.purpose,
    service: input.service,
    chars: input.chars,
    images: input.images,
    speech_chars: input.speech_chars,
    hash_prefix: (input.context_hash || '').slice(0, 8),
    status: input.status,
  })
  if (entries.length > LIMIT) entries = entries.slice(-LIMIT)
  notify()
}

/** Read the current user's audit; a different account immediately empties the store. */
export function getOutboundAudit(userId: string): OutboundAuditEntry[] {
  if (owner !== userId) {
    clear()
    owner = userId
    return []
  }
  return [...entries]
}

export function clearOutboundAudit(): void {
  clear()
  owner = ''
  notify()
}

export function subscribeOutboundAudit(fn: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener(CHANGED_EVENT, fn)
  window.addEventListener(CLEAR_EVENT, fn)
  return () => {
    window.removeEventListener(CHANGED_EVENT, fn)
    window.removeEventListener(CLEAR_EVENT, fn)
  }
}

export const OUTBOUND_AUDIT_CLEAR_EVENT = CLEAR_EVENT
