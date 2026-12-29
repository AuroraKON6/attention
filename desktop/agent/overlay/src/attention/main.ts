import Anthropic from '@anthropic-ai/sdk'
import { createInterface } from 'node:readline'
import { emit, flushStdout, type AgentEvent } from './ndjson'
import { GuardError, initRoots, type Root } from './pathGuard'
import { executeTool, TOOL_DEFINITIONS, WEB_SEARCH_TOOL, type ToolContext } from './tools'

const VERSION = '1.1.0'
const MAX_TURNS = 6
const MAX_TOOL_CALLS = 24
const RUN_TIMEOUT_MS = 10 * 60 * 1000
const MAX_TOOL_RESULT = 16000
const SYSTEM_PROMPT = [
  '你是 Attention 的全库 AI 学习助手。只能使用 Read、Glob、Grep 读取授权目录中的资料。',
  '回答必须使用中文，引用资料时标注来源名称或给定编号；不得声称修改了任何文件。',
  '资料不足时直接说明，不要编造引用。',
].join('\n')

interface Startup {
  run_id?: string
  prompt?: string
  roots?: unknown
  web_search?: boolean
}

interface PendingTool {
  id: string
  name: string
  partial: string
  input: Record<string, unknown>
  parseError: boolean
}

function scrubEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (/^(?:CLAUDE_|OPENAI_|DASHSCOPE_|BAILIAN_|ATTENTION_RELAY_|ANTHROPIC_API_KEY|AWS_|GOOGLE_)/i.test(key)) {
      delete process.env[key]
    }
  }
}

function parseArgs(): string | null {
  const args = process.argv.slice(2)
  if (args.includes('--version') || args.includes('-V')) return 'version'
  if (args.includes('--help') || args.includes('-h')) return 'help'
  return null
}

function clampResult(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_TOOL_RESULT) return text
  let out = ''
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, 'utf8') > MAX_TOOL_RESULT) break
    out += ch
  }
  return out
}

function errorDetail(error: unknown): { detail: string; status?: number } {
  const raw = error as { status?: unknown; error?: { type?: unknown }; name?: unknown; message?: unknown } | null
  const status = typeof raw?.status === 'number' ? raw.status : undefined
  if (status === 401) return { detail: 'unauthorized', status }
  if (status === 402) return { detail: 'membership_required', status }
  if (status === 413) return { detail: 'body_too_large', status }
  if (status === 422) return { detail: 'invalid_request', status }
  if (status === 429) return { detail: 'ai_quota', status }
  if (status && status >= 500) return { detail: 'upstream_failed', status }
  if (raw?.name === 'AbortError' || raw?.name === 'APIUserAbortError') return { detail: 'interrupted' }
  if (status) return { detail: 'upstream_failed', status }
  return { detail: 'engine_failed' }
}

function readStartup(timeoutMs: number): Promise<Startup> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        rl.close()
        reject(new GuardError('startup_timeout'))
      }
    }, timeoutMs)
    rl.once('line', (line) => {
      if (settled) return
      try {
        const parsed = JSON.parse(line) as Startup
        if (!parsed || typeof parsed !== 'object' || typeof parsed.prompt !== 'string') throw new Error('bad')
        settled = true
        clearTimeout(timer)
        resolve(parsed)
        onReady(rl)
      } catch {
        settled = true
        clearTimeout(timer)
        rl.close()
        reject(new GuardError('invalid_startup'))
      }
    })
    rl.once('close', () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new GuardError('interrupted'))
      }
    })
  })
}

type AbortFn = (detail: string) => void
let abortRun: AbortFn = () => {}
let rlRef: ReturnType<typeof createInterface> | null = null
let parentClosed = false

function onReady(rl: ReturnType<typeof createInterface>): void {
  rlRef = rl
  rl.on('line', () => { /* ignore extra input */ })
  rl.on('close', () => {
    parentClosed = true
    abortRun('interrupted')
  })
}

function watchParent(): void {
  if (parentClosed) {
    abortRun('interrupted')
    return
  }
  if (rlRef) rlRef.once('close', () => { parentClosed = true; abortRun('interrupted') })
  if (process.stdin.isTTY) {
    process.stdin.on('end', () => { parentClosed = true; abortRun('interrupted') })
  }
}

async function run(): Promise<void> {
  scrubEnv()
  const mode = parseArgs()
  if (mode === 'version') {
    process.stdout.write(`attention-agent ${VERSION}\n`)
    process.exit(0)
  }
  if (mode === 'help') {
    process.stdout.write('attention-agent [--version]\n')
    process.exit(0)
  }
  const baseUrl = process.env.ANTHROPIC_BASE_URL || ''
  const token = process.env.ANTHROPIC_AUTH_TOKEN || ''
  if (!baseUrl || !token) {
    emit({ type: 'error', detail: 'engine_unconfigured' })
    await flushStdout()
    process.exit(1)
  }
  const abort = new AbortController()
  let terminal = false
  let watchdog: ReturnType<typeof setTimeout> | null = null
  const finish = async (event: AgentEvent | null, code = 0): Promise<never> => {
    if (!terminal) {
      terminal = true
      if (event) emit(event)
    }
    if (watchdog) clearTimeout(watchdog)
    try { rlRef?.close() } catch { /* closed */ }
    await flushStdout()
    process.exit(code)
  }
  const stop = (detail: string) => {
    if (!terminal) {
      abort.abort()
      void finish({ type: 'error', detail })
    }
  }
  abortRun = stop
  watchdog = setTimeout(() => stop('timeout'), RUN_TIMEOUT_MS)
  process.on('SIGTERM', () => stop('interrupted'))
  process.on('SIGINT', () => stop('interrupted'))
  process.on('uncaughtException', () => { stop('engine_failed') })
  process.on('unhandledRejection', () => { stop('engine_failed') })

  let startup: Startup
  try {
    startup = await readStartup(10000)
  } catch (error) {
    const code = error instanceof GuardError ? error.code : 'invalid_startup'
    return await finish({ type: 'error', detail: code }, 1)
  }
  watchParent()
  let roots: Root[]
  try {
    roots = initRoots(startup.roots ?? [])
  } catch (error) {
    return await finish({ type: 'error', detail: error instanceof GuardError ? error.code : 'invalid_roots' }, 1)
  }
  const webSearch = startup.web_search === true
  const prompt = String(startup.prompt || '').slice(0, 16000)
  if (!prompt.trim()) return await finish({ type: 'error', detail: 'empty_prompt' }, 1)

  const apiBase = baseUrl.replace(/\/anthropic\/?$/, '')
  const ctx: ToolContext = {
    roots,
    rgPath: process.env.ATTENTION_AGENT_RG || process.env.ATTENTION_AGENT_RG_PATH || '',
    apiBase,
    token,
    signal: abort.signal,
    status: (text: string) => { if (!terminal) emit({ type: 'status', text }) },
    citation: (citation: Record<string, unknown>) => { if (!terminal) emit({ type: 'citation', citation }) },
  }
  const client = new Anthropic({
    authToken: token,
    apiKey: null as unknown as string,
    baseURL: baseUrl,
    maxRetries: 0,
    timeout: 120_000,
  } as ConstructorParameters<typeof Anthropic>[0])

  const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [
    { role: 'user', content: prompt },
  ]
  const tools = [...TOOL_DEFINITIONS, ...(webSearch ? [WEB_SEARCH_TOOL] : [])]
  let toolCalls = 0
  let lastText = ''

  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    if (abort.signal.aborted || terminal) return
    if (webSearch) ctx.status?.('正在联网检索…')
    const blocks: Array<Record<string, unknown>> = []
    const pending = new Map<number, PendingTool>()
    let stopReason = ''
    try {
      const stream = await client.messages.create({
        model: 'sonnet',
        max_tokens: 2048,
        system: SYSTEM_PROMPT,
        messages,
        tools,
        tool_choice: { type: 'auto' },
        stream: true,
      } as never, { signal: abort.signal }) as AsyncIterable<Record<string, unknown>>
      for await (const event of stream) {
        if (abort.signal.aborted || terminal) return
        const kind = event.type
        if (kind === 'content_block_start') {
          const index = Number(event.index)
          const block = (event.content_block || {}) as Record<string, unknown>
          if (block.type === 'text') {
            blocks.push({ type: 'text', text: typeof block.text === 'string' ? block.text : '' })
          } else if (block.type === 'tool_use') {
            blocks.push({ type: 'tool_use', id: String(block.id || ''), name: String(block.name || ''), input: {} })
            pending.set(index, {
              id: String(block.id || ''), name: String(block.name || ''),
              partial: '', input: (block.input && typeof block.input === 'object' ? block.input as Record<string, unknown> : {}),
              parseError: false,
            })
          }
        } else if (kind === 'content_block_delta') {
          const delta = (event.delta || {}) as Record<string, unknown>
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            const last = blocks.length ? blocks[blocks.length - 1] : null
            if (last && last.type === 'text') last.text = String(last.text || '') + delta.text
            else blocks.push({ type: 'text', text: delta.text })
            if (delta.text) {
              lastText += delta.text
              emit({ type: 'text_delta', text: delta.text })
            }
          } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const item = pending.get(Number(event.index))
            if (item) item.partial += delta.partial_json
          }
        } else if (kind === 'content_block_stop') {
          const item = pending.get(Number(event.index))
          if (item) {
            if (item.partial.trim()) {
              try {
                const parsed = JSON.parse(item.partial) as unknown
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object')
                item.input = parsed as Record<string, unknown>
              } catch {
                item.parseError = true
              }
            }
            const target = blocks.find((b) => b.type === 'tool_use' && b.id === item.id)
            if (target) target.input = item.input
          }
        } else if (kind === 'message_delta') {
          const delta = (event.delta || {}) as Record<string, unknown>
          if (typeof delta.stop_reason === 'string') stopReason = delta.stop_reason
        } else if (kind === 'message_stop') {
          break
        }
      }
    } catch (error) {
      if (abort.signal.aborted || terminal) return
      const info = errorDetail(error)
      return await finish({ type: 'error', ...info }, 1)
    }
    if (abort.signal.aborted || terminal) return
    const toolBlocks = blocks.filter((b) => b.type === 'tool_use')
    const textParts = blocks.filter((b) => b.type === 'text' && typeof b.text === 'string' && b.text)
      .map((b) => String(b.text))
    const fullText = textParts.join('\n')
    if (fullText) lastText = fullText
    if (stopReason === 'tool_use' || toolBlocks.length) {
      const results: Array<Record<string, unknown>> = []
      for (const block of toolBlocks) {
        const id = String(block.id || '')
        const name = String(block.name || '')
        const pendingItem = [...pending.values()].find((item) => item.id === id)
        toolCalls += 1
        if (toolCalls > MAX_TOOL_CALLS) {
          return await finish({ type: 'error', detail: 'tool_limit' }, 1)
        }
        if (!name) {
          results.push({ type: 'tool_result', tool_use_id: id, content: 'tool_not_allowed', is_error: true })
          continue
        }
        if (pendingItem?.parseError) {
          results.push({ type: 'tool_result', tool_use_id: id, content: 'invalid_tool_input', is_error: true })
          continue
        }
        if (name !== 'Read' && name !== 'Glob' && name !== 'Grep') {
          results.push({ type: 'tool_result', tool_use_id: id, content: 'tool_not_allowed', is_error: true })
          continue
        }
        try {
          const output = await executeTool(name, block.input, ctx)
          results.push({ type: 'tool_result', tool_use_id: id, content: clampResult(output) })
        } catch (error) {
          const code = error instanceof GuardError ? error.code : 'tool_failed'
          results.push({ type: 'tool_result', tool_use_id: id, content: code, is_error: true })
        }
      }
      if (!results.length) return await finish({ type: 'error', detail: 'invalid_tool_use' }, 1)
      messages.push({ role: 'assistant', content: blocks })
      messages.push({ role: 'user', content: results })
      if (turn === MAX_TURNS - 1) return await finish({ type: 'error', detail: 'max_turns' }, 1)
      continue
    }
    if (stopReason === 'refusal') return await finish({ type: 'error', detail: 'refused' }, 1)
    if (!lastText.trim()) return await finish({ type: 'error', detail: 'empty_answer' }, 1)
    return await finish({ type: 'result', answer: lastText, model: 'sonnet' }, 0)
  }
  return await finish({ type: 'error', detail: 'max_turns' }, 1)
}

void run().catch(() => {
  emit({ type: 'error', detail: 'engine_failed' })
  void flushStdout().finally(() => process.exit(1))
})
