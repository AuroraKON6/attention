import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { Copy, PanelLeftOpen, Sparkles, Square, Volume2 } from 'lucide-react'
import { docs } from '../../api'
import {
  contextLabel, openNoteRef, studio,
  type ChatMessage, type ChatPreset, type StudioCitation, type StudioSource,
} from '../../api/v3_studio'
import { RichMarkdown } from '../../components/RichMarkdown'
import { Button, Empty } from '../../components/ui'
import { navigate } from '../../lib/hooks'
import { uid } from '../../lib/format'
import { useReadAloud } from '../../lib/tts'
import { useApp } from '../../state/app'
import { OFFLINE_AI_MESSAGE } from '../../state/desktopAuth'
import { useSettingValue } from '../../lib/settingsFlags'
import { openMembershipModal } from '../../lib/paywall'
import { failText } from './read'

const PRESETS: { label: string; preset: ChatPreset; text: string }[] = [
  { label: '考前热身 3 题', preset: 'quiz', text: '根据来源出 3 道考前热身题，并给出简要解析。' },
  { label: '提炼高频易错点', preset: 'traps', text: '提炼这些资料里的高频易错点。' },
  { label: '通俗串讲脉络', preset: 'plain', text: '用大白话串讲这些资料的知识脉络。' },
  { label: '生成冲刺急救表', preset: 'cheatsheet', text: '生成一份考前冲刺急救表。' },
]

type Turn = {
  id: string
  role: 'user' | 'assistant'
  content: string
  pending?: boolean
  error?: string
  citations?: StudioCitation[]
  contextChars?: number
}

function AnswerBar({ text, ttsEnabled }: { text: string; ttsEnabled: boolean }) {
  const { toast } = useApp()
  const speech = useReadAloud(text, toast)
  const [saving, setSaving] = useState(false)
  async function save() {
    setSaving(true)
    try {
      const names = new Set((await docs.list(null)).map(d => d.title.normalize('NFKC').toLowerCase()))
      const base = 'Studio 对话摘录'
      let title = base
      for (let n = 2; names.has(title.toLowerCase()); n++) title = base + ' (' + n + ')'
      const doc = await docs.create({ kind: 'note', title, markdown: text })
      toast('已保存到笔记「' + doc.title + '」')
    } catch (e) { toast(failText(e)) }
    finally { setSaving(false) }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(text); toast('已复制') }
    catch { toast('复制失败，请手动选择文字。') }
  }
  return (
    <div className="studio-actions">
      <Button type="button" size="sm" variant="soft" disabled={saving} onClick={() => void save()}>保存到笔记</Button>
      <Button type="button" size="sm" variant="ghost" onClick={speech.toggle} disabled={!ttsEnabled}
        title={ttsEnabled ? '朗读回答' : 'TTS 语音朗读已在「设置 → 聊天与语音」中关闭'}
        icon={speech.active ? <Square size={14} /> : <Volume2 size={14} />}>
        {speech.active ? '停止朗读' : '朗读'}
      </Button>
      <Button type="button" size="sm" variant="ghost" icon={<Copy size={14} />} onClick={() => void copy()}>复制</Button>
    </div>
  )
}

export type ChatHandle = { ask: (text: string) => void }

export const StudioChat = forwardRef<ChatHandle, {
  sources: StudioSource[]
  picked: Set<string>
  limit?: number
  onFocus: (ref: string) => void
  collapsed: boolean
  onExpand: () => void
  active: boolean
}>(function StudioChat({
  sources, picked, limit, onFocus, collapsed, onExpand, active,
}, ref) {
  const { aiRequiresMembership, me, authUser, offline, toast } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? ''
  const streamOutput = useSettingValue(userId, 'streaming', true)
  const ttsEnabled = useSettingValue(userId, 'ttsEnabled', true)
  const [turns, setTurns] = useState<Turn[]>([])
  const [draft, setDraft] = useState('')
  const turnsRef = useRef(turns)
  const box = useRef<HTMLTextAreaElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const abort = useRef<AbortController | null>(null)
  const composing = useRef(false)
  turnsRef.current = turns
  const pending = turns.some((t) => t.pending)
  const refs = sources.filter((s) => picked.has(s.ref)).map((s) => s.ref)

  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight }) }, [turns])
  useEffect(() => () => abort.current?.abort(), [])

  async function send(text: string, preset: ChatPreset = 'free') {
    const content = text.trim()
    if (!content || !refs.length || turnsRef.current.some((t) => t.pending)) return
    if (offline) { toast(OFFLINE_AI_MESSAGE); return }
    if (aiRequiresMembership) { openMembershipModal({ feature: 'Studio 长文对话' }); return }
    const prior: ChatMessage[] = turnsRef.current
      .filter((t) => t.content && !t.pending && !t.error)
      .map((t) => ({ role: t.role, content: t.content }))
    const botId = uid('a')
    setTurns((prev) => [...prev, { id: uid('u'), role: 'user', content }, { id: botId, role: 'assistant', content: '', pending: true }])
    setDraft('')
    const ctrl = new AbortController()
    abort.current = ctrl
    const patch = (fn: (t: Turn) => Turn) => setTurns((prev) => prev.map((t) => t.id === botId ? fn(t) : t))
    try {
      await studio.chat({ source_refs: refs, messages: [...prior, { role: 'user', content }], preset, stream: streamOutput }, {
        onMeta: (meta) => patch((t) => ({ ...t, citations: meta.citations, contextChars: meta.context_chars })),
        onDelta: (chunk) => patch((t) => ({ ...t, content: t.content + chunk })),
        onDone: (done) => patch((t) => ({ ...t, pending: false, content: done.reply || t.content })),
        onError: (detail) => patch((t) => ({ ...t, pending: false, error: failText(detail) || '生成中断了。' })),
      }, ctrl.signal)
      patch((t) => t.pending ? { ...t, pending: false } : t)
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') patch((t) => ({ ...t, pending: false, content: t.content || '已停止生成。' }))
      else patch((t) => ({ ...t, pending: false, error: failText(e) }))
    } finally {
      if (abort.current === ctrl) abort.current = null
    }
  }

  const sendRef = useRef(send)
  sendRef.current = send
  useImperativeHandle(ref, () => ({ ask: (text: string) => { void sendRef.current(text) } }), [])

  function jump(c: StudioCitation) {
    const doc = openNoteRef(c.ref, c.kind)
    if (doc) { navigate('learn', { doc }); return }
    onFocus(c.ref)
  }

  return (
    <section className={`studio-chat${active ? ' is-on' : ''}`} aria-label="对话">
      <header className="studio-pane-head">
        {collapsed && <Button type="button" size="sm" variant="ghost" icon={<PanelLeftOpen size={16} />} onClick={onExpand}>展开来源</Button>}
        <p>{refs.length ? `基于 ${refs.length} 份来源 · ${contextLabel(limit)}` : '勾选来源后开始对话'}</p>
        <Button type="button" size="sm" variant="ghost" disabled={!turns.length && !pending} onClick={() => { abort.current?.abort(); setTurns([]) }}>清空对话</Button>
      </header>
      <div className="studio-presets">
        {PRESETS.map((p) => (
          <button key={p.label} type="button" className="studio-chip" disabled={!refs.length || pending} onClick={() => void send(p.text, p.preset)}>{p.label}</button>
        ))}
      </div>
      <div className="studio-log" ref={log}>
        {!refs.length && <Empty icon={<Sparkles size={28} />} title="先勾选来源">勾选来源后，可以围绕多份笔记连续追问。</Empty>}
        {!!refs.length && turns.length === 0 && <Empty icon={<Sparkles size={28} />} title="资料已就绪">在下方输入问题，或点一个快捷提示。回答保留公式、引用和多轮上下文。</Empty>}
        {turns.map((t) => (
          <article key={t.id} className={`studio-bubble is-${t.role}`}>
            {t.role === 'user' && <p>{t.content}</p>}
            {t.role === 'assistant' && (t.error
              ? <p role="alert">{t.error}</p>
              : t.content ? <RichMarkdown text={t.content} onCite={(index, label) => {
                const c = t.citations?.find(item => item.index === index)
                if (!c) return label
                return <button type="button" className="studio-cite" title={c.title} aria-label={`打开引用 ${c.index} ${c.title}`} onClick={() => jump(c)}>{label}</button>
              }} /> : <p className="studio-muted">思考中…</p>)}
            {t.role === 'assistant' && !t.pending && !t.error && t.content && <>
              {!!t.citations?.length && <div className="studio-meta">{t.citations.length} 条引用{t.contextChars ? ` · 已读 ${t.contextChars.toLocaleString('zh-CN')} 字` : ''}</div>}
              <AnswerBar text={t.content} ttsEnabled={ttsEnabled} />
            </>}
          </article>
        ))}
      </div>
      <form className="studio-compose" onSubmit={(e) => { e.preventDefault(); void send(draft) }}>
        <textarea
          ref={box}
          rows={2}
          maxLength={4000}
          aria-label="向资料提问"
          placeholder={refs.length ? '基于已选来源提问，Enter 发送，Shift+Enter 换行' : '请先勾选来源'}
          value={draft}
          disabled={!refs.length}
          onChange={(e) => setDraft(e.target.value)}
          onCompositionStart={() => { composing.current = true }}
          onCompositionEnd={() => { composing.current = false }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || composing.current || e.keyCode === 229) return
            e.preventDefault()
            void send(draft)
          }}
        />
        {pending
          ? <Button type="button" onClick={() => abort.current?.abort()}>停止生成</Button>
          : <Button type="submit" variant="primary" disabled={!draft.trim() || !refs.length}>发送</Button>}
      </form>
    </section>
  )
})
