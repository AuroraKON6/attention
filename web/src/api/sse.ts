/** Minimal SSE frame reader shared by the agent stream endpoints. */
export type SSEEvent = { event: string; data: Record<string, unknown> }

export async function readEventStream(
  res: Response,
  onEvent: (event: string, data: Record<string, unknown>) => boolean | void,
): Promise<void> {
  const reader = res.body?.getReader()
  if (!reader) throw new Error('empty_stream')
  const decoder = new TextDecoder()
  let buf = ''
  const emit = (block: string): boolean => {
    let event = 'message'
    const data: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    }
    if (!data.length) return false
    let payload: unknown
    try {
      payload = JSON.parse(data.join('\n'))
    } catch {
      throw new Error('invalid_stream_payload')
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('invalid_stream_payload')
    }
    return Boolean(onEvent(event, payload as Record<string, unknown>))
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const parts = buf.split(/\r?\n\r?\n/)
      buf = parts.pop() ?? ''
      for (const part of parts) if (emit(part)) return
    }
    if (buf.trim() && !emit(buf)) throw new Error('incomplete_stream')
  } finally {
    reader.releaseLock()
  }
}
