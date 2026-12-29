import { lazy, Suspense, useEffect, useRef, useState, type RefObject } from 'react'
import { ArrowUp, BookOpen, Box, Link2, Mic, MicOff, PanelRightClose, RotateCw, Sparkles, Square, Upload, X } from 'lucide-react'
import { RichMarkdown } from '../../components/RichMarkdown'
import { TeacherOrb } from '../../components/orb/TeacherOrb'
import { useOrbPrefs } from '../../components/orb/orbPrefs'
import { Banner, Button, Segmented } from '../../components/ui'
import { BrandLoader } from '../../components/BrandLoader'
import { useApp } from '../../state/app'
import { effectiveAiUnlimited } from '../../state/authUser'
import { cx, speechSeconds } from '../../lib/format'
import { useSpeechInput } from '../../lib/speech'
import { useEscape } from '../../lib/shortcuts'
import { usePluginEnabled } from '../../lib/settingsFlags'
import type { StageState } from './VrmStage'
import { avatarFor, EMOTION_LABEL, PERSONAS, presetFor } from './personas'
import type { TutorState, Voice } from './useTutor'

const VrmStage = lazy(() => import('./VrmStage'))

const STATUS_LABEL = { connecting: '连接中', open: '实时', reconnecting: '重连中', closed: '已断开' } as const

function useVoiceLevel(voice: RefObject<Voice>, active: boolean) {
  const [level, setLevel] = useState(0)
  useEffect(() => {
    if (!active) {
      setLevel(0)
      return
    }
    let raf = 0
    let last = 0
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick)
      if (now - last < 60) return
      last = now
      const v = voice.current
      const decayed = v ? v.level * Math.exp(-(performance.now() - v.at) / 170) : 0
      setLevel((prev) => prev + (decayed - prev) * 0.35)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [active, voice])
  return level
}
const SUGGESTIONS = ['这一段的核心是什么？', '举一个具体例子', '和上一节有什么联系？']

export function Companion({
  tutor,
  docId,
  sourceId,
  open,
  onOpenChange,
}: {
  tutor: TutorState
  docId: string | null
  sourceId: string | null
  open: boolean
  onOpenChange: (v: boolean) => void
}) {
  const { me, authUser, setAvatar, toast } = useApp()
  const orbEnabled = usePluginEnabled(authUser?.user_id ?? me?.user_id, 'orb3d')
  const preset = presetFor(me?.avatar)
  const orbPrefs = useOrbPrefs(me?.user_id)
  const material = docId && sourceId ? '笔记和资料' : docId ? '笔记' : sourceId ? '资料' : ''
  // null follows the saved avatar. Local files stay in memory for this classroom only.
  const saved = me?.avatar.vrm_url ?? ''
  const remote = /^https?:\/\//i.test(saved) ? saved : ''
  const [choice, setChoice] = useState<File | string | null>(null)
  const model = choice ?? remote
  const [crystal, setCrystal] = useState(false)
  const showCrystal = orbEnabled && crystal && !model
  const [vrmState, setVrmState] = useState<StageState | null>(null)
  const [dragging, setDragging] = useState(false)
  const [vrmPanel, setVrmPanel] = useState(false)
  const [urlDraft, setUrlDraft] = useState('')
  const { draft, edit, start, stop, recording, stopping, seconds, measured, supported, error } = useSpeechInput()
  const listRef = useRef<HTMLDivElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const voiceLevel = useVoiceLevel(tutor.voice, tutor.speaking && open && !model && !showCrystal)

  useEscape(open && vrmPanel, () => setVrmPanel(false))

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' })
  }, [tutor.messages])

  useEffect(() => {
    if (!open || tutor.status !== 'open') stop()
  }, [open, tutor.status, stop])

  const unlimited = effectiveAiUnlimited(authUser, me)
  const quotaLeft = unlimited ? Number.MAX_SAFE_INTEGER : me ? me.voice_limit_sec - me.voice_used_sec : 0
  const overQuota = Boolean(me) && seconds > quotaLeft
  const canSend = tutor.status === 'open' && draft.trim().length > 0 && !overQuota && !recording
  const micLabel = recording ? '停止语音输入' : supported ? '开始语音输入' : '浏览器不支持语音识别，请手动输入'

  const send = (suggestion?: string) => {
    if (recording || tutor.status !== 'open') return
    tutor.say(suggestion ?? draft.trim(), suggestion ? undefined : seconds)
    edit('')
  }

  const pickPersona = (id: string) => {
    const p = PERSONAS.find((x) => x.id === id)!
    void setAvatar(avatarFor(p, remote))
  }

  const onStage = (state: StageState) => {
    setVrmState(state)
    if (state.status === 'error') {
      setChoice('')
      setCrystal(false)
    }
    if (state.status === 'ready' && typeof choice === 'string' && choice && choice !== remote) {
      void setAvatar(avatarFor(preset, choice))
    }
  }

  const loadVrm = (source: File | string) => {
    setVrmPanel(false)
    if (source && source === model) return
    setCrystal(false)
    setChoice(source)
    setVrmState(source ? { status: 'loading' } : null)
    if (!source && remote) void setAvatar(avatarFor(preset, ''))
  }

  const chooseFile = (files: FileList) => {
    const file = files[0]
    if (files.length !== 1 || !/\.vrm$/i.test(file.name) || file.size < 20) {
      setVrmPanel(false)
      onStage({ status: 'error', message: '请选择一个完整的 .vrm 文件。' })
      return
    }
    loadVrm(file)
  }

  if (!open) {
    return (
      <button className="capsule" onClick={() => onOpenChange(true)} aria-label={`展开伴学导师 ${preset.name}`}>
        {orbEnabled && <span
          className={cx('capsule-orb', tutor.speaking && 'is-speaking')}
          style={{
            ['--c1' as string]: orbPrefs.color,
            ['--c2' as string]: orbPrefs.highlight,
            ['--c3' as string]: `color-mix(in srgb, ${orbPrefs.highlight} 55%, white)`,
          }}
        />}
        <span className="capsule-name">{preset.name}</span>
        <span className="capsule-state">{tutor.speaking ? '正在讲解' : STATUS_LABEL[tutor.status]}</span>
      </button>
    )
  }

  return (
    <aside
      className={cx('dock', dragging && 'is-dragging')}
      aria-label="二次元伴学导师"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDragging(false)
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        setDragging(false)
        chooseFile(e.dataTransfer.files)
      }}
    >
      <header className="dock-head">
        <Segmented
          size="sm"
          label="人设与皮套"
          value={preset.id}
          onChange={pickPersona}
          options={PERSONAS.map((p) => ({ value: p.id, label: p.name }))}
        />
        <div className="dock-head-actions">
          {orbEnabled && <Button
            variant="ghost"
            size="sm"
            icon={<Box size={15} strokeWidth={1.7} />}
            aria-label={model ? '加载 .vrm 皮套' : '3D 舞台'}
            title={model ? '加载 .vrm 皮套' : showCrystal ? '恢复光球' : '切换到 3D 舞台'}
            aria-expanded={model ? vrmPanel : undefined}
            aria-pressed={model ? undefined : showCrystal}
            onClick={() => {
              if (model) return setVrmPanel((v) => !v)
              setVrmPanel(false)
              setVrmState(null)
              setCrystal(!crystal)
            }}
          />}
          <Button
            variant="ghost"
            size="sm"
            icon={<PanelRightClose size={15} strokeWidth={1.7} />}
            aria-label="收起伴学舱"
            title="收起"
            onClick={() => onOpenChange(false)}
          />
        </div>
      </header>

      {vrmPanel && (
        <div className="vrm-panel">
          <div className="vrm-panel-title">
            加载 VRM 皮套 <span className="subtle">端侧渲染 · 不经云端 GPU</span>
          </div>
          <form
            className="vrm-panel-row"
            onSubmit={(e) => {
              e.preventDefault()
              if (/^https?:\/\//i.test(urlDraft.trim())) loadVrm(urlDraft.trim())
            }}
          >
            <Link2 size={14} className="subtle" />
            <input
              className="input input-bare"
              placeholder="https://…/model.vrm"
              value={urlDraft}
              onChange={(e) => setUrlDraft(e.target.value)}
            />
            <Button size="sm" variant="soft" type="submit" disabled={!/^https?:\/\//i.test(urlDraft.trim())}>
              加载
            </Button>
          </form>
          <div className="vrm-panel-row">
            <Button size="sm" variant="ghost" icon={<Upload size={14} />} onClick={() => fileRef.current?.click()}>
              选择本地 .vrm
            </Button>
            {(model || remote) && (
              <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={() => loadVrm('')}>
                恢复光球
              </Button>
            )}
            <input
              ref={fileRef}
              type="file"
              accept=".vrm"
              hidden
              onChange={(e) => {
                if (e.target.files?.length) chooseFile(e.target.files)
                e.target.value = ''
              }}
            />
          </div>
          <span className="subtle">也可拖入 .vrm 文件，仅在本次课堂使用。</span>
        </div>
      )}

      <div className={cx('dock-stage', showCrystal && 'is-crystal')} data-companion-orb={orbEnabled ? 'on' : 'off'}>
        {!orbEnabled ? (
          <div className="companion-orb-wrap" data-companion-orb-off>
            <p className="companion-orb-off">3D 动态球已在「设置 → 插件」中关闭</p>
          </div>
        ) : model || showCrystal ? (
          <Suspense fallback={<div className="stage-loading" role="status"><BrandLoader variant="panel" label="准备 3D 舞台…" /></div>}>
            <VrmStage source={model} emotion={tutor.emotion} voice={tutor.voice} onState={onStage} />
          </Suspense>
        ) : (
          <div className="companion-orb-wrap">
            <TeacherOrb
              size={156}
              state={recording ? 'listening' : tutor.speaking ? 'speaking' : tutor.status === 'connecting' ? 'thinking' : 'idle'}
              level={tutor.speaking ? Math.max(0.22, voiceLevel) : undefined}
              customizable
            />
          </div>
        )}
        <div className={cx('stage-status', `is-${tutor.status}`)}>
          <span className="dot" />
          {STATUS_LABEL[tutor.status]}
        </div>
        {(model || showCrystal) && vrmState?.status === 'loading' && (
          <div className="stage-loading" role="status">
            <BrandLoader variant="panel" label={vrmState.message ?? '载入皮套…'} />
            <progress max={1} value={vrmState.progress} aria-label="3D 舞台加载进度" />
          </div>
        )}
        {dragging && (
          <div className="stage-drop">
            <Upload size={20} strokeWidth={1.6} />
            <strong>松开以更换 .vrm 皮套</strong>
            <span>仅在此设备上加载</span>
          </div>
        )}
        {orbEnabled && showCrystal && (
          <button type="button" className="crystal-upload" aria-expanded={vrmPanel} onClick={() => setVrmPanel((v) => !v)}>
            <Upload size={13} strokeWidth={1.6} />
            拖入 .vrm 替换为 3D 动漫角色
          </button>
        )}
        <div className="stage-caption">
          <span className="stage-name">{preset.name}</span>
          <span className="stage-meta">
            {preset.style} · {EMOTION_LABEL[tutor.emotion] ?? tutor.emotion}
          </span>
        </div>
      </div>

      {vrmState?.status === 'error' && (
        <div className="dock-banner">
          <Banner tone="warn" title="皮套加载失败，已回到光球" onClose={() => setVrmState(null)}>
            {vrmState.message}
          </Banner>
        </div>
      )}
      {tutor.status === 'closed' && (
        <div className="dock-banner">
          <Banner
            tone="danger"
            title="伴学连接已断开"
            action={
              <Button size="sm" variant="secondary" icon={<RotateCw size={13} />} onClick={tutor.reconnect}>
                重连
              </Button>
            }
          >
            WebSocket 未连通，笔记与播放不受影响。
          </Banner>
        </div>
      )}

      {me && !unlimited && quotaLeft <= 0 && tutor.status !== 'closed' && (
        <div className="dock-banner">
          <Banner tone="warn" title="本月语音额度已用完">
            {me.voice_used_sec} / {me.voice_limit_sec} 秒，下月 1 日自动重置；笔记与复习不受影响。
          </Banner>
        </div>
      )}

      <div className="companion-context" role="status">
        <BookOpen size={14} strokeWidth={1.7} aria-hidden />
        {!material ? '打开笔记后可直接针对内容提问'
          : tutor.status === 'open' ? '已同步当前' + material : '连接后可针对当前内容提问'}
      </div>
      <div className="chat" ref={listRef}>
        {tutor.messages.length === 0 ? (
          <div className="chat-empty">
            <Sparkles size={15} strokeWidth={1.6} />
            <p>看到不懂的地方，暂停或直接问我。</p>
            <div className="chat-suggest">
              {SUGGESTIONS.map((s) => (
                <button key={s} className="chip" disabled={recording || tutor.status !== 'open' || (Boolean(me) && speechSeconds(s) > quotaLeft)} onClick={() => send(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          tutor.messages.map((m) =>
            m.role === 'system' ? (
              <div key={m.id} className="msg-system">
                {m.text}
              </div>
            ) : m.role === 'user' ? (
              <div key={m.id} className="msg-user">
                {m.text}
              </div>
            ) : (
              <div key={m.id} className="msg-tutor">
                {m.error === 'quota_exceeded' ? (
                  <span className="msg-error">本月语音额度已用完，已停止回复。</span>
                ) : m.error === 'ai_quota' ? (
                  <span className="msg-error">今日 AI 次数已用完，本次没有扣语音时长。</span>
                ) : m.error === 'invalid_seconds' ? (
                  <span className="msg-error">没有识别到有效秒数，请重新输入。</span>
                ) : m.error === 'upstream_failed' ? (
                  <span className="msg-error">模型服务暂不可用，请稍后再试。</span>
                ) : m.error === 'field_echo' ? (
                  <span>我没能把这段讲清楚。能告诉我你最想弄懂哪一句吗？</span>
                ) : (
                  <>
                    <RichMarkdown text={m.text} />
                    {m.streaming && <span className="caret" />}
                  </>
                )}
                {m.interrupted && <span className="msg-tag">已打断</span>}
              </div>
            ),
          )
        )}
      </div>

      <div className="barge">
        <button className="barge-btn" disabled={!tutor.speaking} onClick={tutor.bargeIn}>
          <Mic size={14} strokeWidth={1.8} />
          随时打断
        </button>
        <span className="barge-latency mono">
          {tutor.lastLatency != null ? `上次打断 ${tutor.lastLatency} ms` : '支持随时打断'}
        </span>
      </div>

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault()
          if (canSend) send()
        }}
      >
        <textarea
          className="composer-input"
          rows={1}
          placeholder={tutor.status === 'open' ? `问 ${preset.name}…` : '连接恢复后可继续提问'}
          value={draft}
          disabled={tutor.status !== 'open'}
          readOnly={recording}
          onChange={(e) => edit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              if (canSend) send()
            }
          }}
        />
        {error && <span className="subtle" role="status">{error}</span>}
        <div className="composer-foot">
          <span className={cx('composer-meter mono', overQuota && 'is-over')}>
            {recording ? `聆听中 ${measured} 秒` : measured ? `${seconds} 秒` : draft.trim() ? `≈ ${seconds} 秒` : '按秒计量'}
            {me && ` · 剩余 ${quotaLeft} 秒`}
          </span>
          <Button
            type="button"
            variant={recording ? 'soft' : 'ghost'}
            size="sm"
            icon={recording ? <Square size={12} fill="currentColor" /> : supported ? <Mic size={15} /> : <MicOff size={15} />}
            aria-label={micLabel}
            title={micLabel}
            disabled={stopping || (!recording && (tutor.status !== 'open' || (Boolean(me) && quotaLeft <= 0)))}
            onClick={recording ? stop : supported ? start : () => toast(micLabel)}
          />
          <Button type="submit" variant="primary" size="sm" icon={<ArrowUp size={14} strokeWidth={2} />} disabled={!canSend} aria-label="发送" />
        </div>
      </form>
    </aside>
  )
}
