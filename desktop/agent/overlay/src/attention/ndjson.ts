export type StatusEvent = { type: 'status'; text: string }
export type DeltaEvent = { type: 'text_delta'; text: string }
export type CitationEvent = { type: 'citation'; citation: Record<string, unknown> }
export type ResultEvent = { type: 'result'; answer: string; model: string }
export type ErrorEvent = { type: 'error'; detail: string; status?: number }
export type AgentEvent = StatusEvent | DeltaEvent | CitationEvent | ResultEvent | ErrorEvent

export function emit(event: AgentEvent): void {
  if (event.type === 'status') {
    event = { type: 'status', text: scrub(event.text).slice(0, 200) }
  } else if (event.type === 'text_delta') {
    event = { type: 'text_delta', text: String(event.text) }
  } else if (event.type === 'error') {
    event = { type: 'error', detail: scrub(event.detail).slice(0, 120), ...(typeof event.status === 'number' ? { status: event.status } : {}) }
  }
  process.stdout.write(JSON.stringify(event) + '\n')
}

export function scrub(text: string): string {
  return String(text ?? '')
    .replace(/\x00/g, '')
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, '[path]')
    .replace(/(?:^|[\s"'`(])\/(?:Users|home|private|tmp|var|Volumes|mnt)\/[^\s"'`)]+/g, ' [path]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g, '[redacted]')
}

export async function flushStdout(): Promise<void> {
  await new Promise<void>((resolve) => {
    if (process.stdout.write('', () => resolve())) {
      resolve()
    }
  })
}
