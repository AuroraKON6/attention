import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { Bell, BellOff, ChevronDown, Coffee, Pause, Play, Plus, RotateCcw, Settings2, SlidersHorizontal, Square, Target, Timer, Volume2, VolumeX, X } from 'lucide-react'
import { Button, Dialog } from '../components/ui'
import { useApp } from '../state/app'
import { useSettingValue } from '../lib/settingsFlags'
import { navigate } from '../lib/hooks'
import { allowAlerts, enableSound } from './pomodoroAudio'
import { PomodoroRing } from './FocusTimer'
import { useClock, useFocus } from './FocusTimer'
import { usePomodoroPrefs } from './pomodoroStore'
import { newPresetId, type PomodoroPreset } from './pomodoroPresets'
import { PomodoroMixer } from './PomodoroMixer'

function BodyDialog(props: Parameters<typeof Dialog>[0]) {
  if (typeof document === 'undefined') return null
  return createPortal(<Dialog {...props} />, document.body)
}

const clampInt = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, Number.isFinite(value) ? Math.round(value) : min))

function CustomRhythm({ round, apply, close }: {
  round: { minutes: number; rest: number }; apply: (minutes: number, rest: number) => void; close: () => void
}) {
  return <BodyDialog title="自定义节奏" onClose={close}>
    <form className="pomo-custom" onSubmit={e => {
      e.preventDefault()
      const data = new FormData(e.currentTarget)
      apply(clampInt(Number(data.get('minutes')), 1, 99), clampInt(Number(data.get('rest')), 1, 60))
    }}>
      <label>专注分钟<input autoFocus name="minutes" required type="number" min={1} max={99} defaultValue={round.minutes}/></label>
      <label>休息分钟<input name="rest" required type="number" min={1} max={60} defaultValue={round.rest}/></label>
      <p>每完成 4 轮，休息时长翻倍，至少 15 分钟。</p>
      <Button variant="primary" type="submit">应用</Button>
    </form>
  </BodyDialog>
}

function PresetRow({ preset, canDelete, onRename, onDelete }: {
  preset: PomodoroPreset
  canDelete: boolean
  onRename: (name: string) => void
  onDelete: () => void
}) {
  const [name, setName] = useState(preset.name)
  useEffect(() => setName(preset.name), [preset.name])
  const commit = () => {
    const next = name.replace(/\s+/g, ' ').trim().slice(0, 24)
    if (!next) { setName(preset.name); return }
    if (next !== preset.name) onRename(next)
    else setName(next)
  }
  return <div className="preset-row" data-preset-id={preset.id}>
    <input aria-label={`重命名预设 ${preset.name}`} value={name} maxLength={24}
      onChange={event => setName(event.target.value)} onBlur={commit}
      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur() } }}/>
    <span>{preset.minutes} / {preset.rest}</span>
    <Button variant="ghost" size="sm" disabled={!canDelete} aria-label={`删除预设 ${preset.name}`}
      title={canDelete ? '删除预设' : '至少保留一个预设'} icon={<X size={15}/>} onClick={onDelete}/>
  </div>
}

function PresetManager({ presets, selectedId, onChange, onClose }: {
  presets: PomodoroPreset[]
  selectedId: string
  onChange: (presets: PomodoroPreset[], selectedId: string) => void
  onClose: () => void
}) {
  const [name, setName] = useState('我的番茄')
  const [minutes, setMinutes] = useState('30')
  const [rest, setRest] = useState('5')
  const full = presets.length >= 8
  const rename = (id: string, value: string) =>
    onChange(presets.map(preset => preset.id === id ? { ...preset, name: value } : preset), selectedId)
  const remove = (id: string) => {
    if (presets.length <= 1) return
    const next = presets.filter(preset => preset.id !== id)
    onChange(next, id === selectedId ? next[0].id : selectedId)
  }
  const add = (event: FormEvent) => {
    event.preventDefault()
    if (full) return
    const label = name.replace(/\s+/g, ' ').trim().slice(0, 24) || '自定义番茄'
    const preset: PomodoroPreset = {
      id: newPresetId(presets), name: label,
      minutes: clampInt(Number(minutes), 1, 99), rest: clampInt(Number(rest), 1, 60),
    }
    onChange([...presets, preset], presets.some(item => item.id === selectedId) ? selectedId : preset.id)
    setName('我的番茄'); setMinutes('30'); setRest('5')
  }
  return <BodyDialog title="番茄钟预设" onClose={onClose}>
    <div className="preset-manager">
      <p className="preset-hint">最多 8 组预设；切换、增删或重命名都不会打断正在进行的计时。</p>
      <div className="preset-list">
        {presets.map(preset => <PresetRow key={preset.id} preset={preset} canDelete={presets.length > 1}
          onRename={value => rename(preset.id, value)} onDelete={() => remove(preset.id)}/>)}
      </div>
      <form className="preset-add" onSubmit={add}>
        <label>名称<input aria-label="新预设名称" value={name} maxLength={24} required onChange={e => setName(e.target.value)}/></label>
        <label>专注<input aria-label="新预设专注分钟" type="number" min={1} max={99} required value={minutes} onChange={e => setMinutes(e.target.value)}/></label>
        <label>休息<input aria-label="新预设休息分钟" type="number" min={1} max={60} required value={rest} onChange={e => setRest(e.target.value)}/></label>
        <Button variant="primary" type="submit" disabled={full} aria-label="添加预设" icon={<Plus size={15}/>}>{full ? '已达 8 组' : '添加预设'}</Button>
      </form>
    </div>
  </BodyDialog>
}

export function FocusTimer({ busy, tasks, due = null, onDueRefresh }: {
  busy: boolean
  tasks: { id: string; label: string }[]
  due?: number | null
  onDueRefresh?: () => Promise<void> | void
}) {
  const { frame, pending, change, action, error } = useFocus()
  const { toast, me, authUser } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? ''
  const pomodoroAlert = useSettingValue(userId, 'pomodoroNotify', true)
  const [custom, setCustom] = useState(false)
  const [manage, setManage] = useState(false)
  const [mixerOpen, setMixerOpen] = useState(false)
  const [finished, setFinished] = useState(false)
  const [prefs, setPrefs] = usePomodoroPrefs(userId)
  const { round: r, day } = frame!
  const { sum, total, seconds, resting, rest, long } = useClock(frame)!
  const prevPhase = useRef(r.phase)
  useEffect(() => {
    if (r.phase === 'done' && prevPhase.current !== 'done') {
      setFinished(true)
      void onDueRefresh?.()
    }
    prevPhase.current = r.phase
  }, [r.phase, onDueRefresh])
  const active = day.running || r.phase === 'break'
  const paused = r.phase === 'paused' || r.phase === 'breakPaused'
  const done = r.phase === 'done'
  const remote = r.phase === 'remote'
  const locked = busy || pending
  const editable = !active && !paused && !locked
  const matches = prefs.presets.map((preset, index) => ({ preset, index }))
    .filter(item => item.preset.minutes === r.minutes && item.preset.rest === r.rest)
  const selected = matches.find(item => item.preset.id === prefs.selectedId)?.index ?? matches[0]?.index ?? -1
  const alerts = pomodoroAlert && r.alerts && 'Notification' in window && Notification.permission === 'granted'
  const label = paused ? (resting ? '休息已暂停' : '已暂停') : remote ? '今日累计' : resting ? (long ? '长休息' : '短休息')
    : done ? '专注完成' : active ? '专注中' : '准备专注'
  const sumText = [Math.floor(sum / 3600), Math.floor(sum / 60) % 60, sum % 60].map(n => String(n).padStart(2, '0')).join(':')
  const apply = (minutes: number, rest: number, presetId?: string) => {
    if (editable) change({ minutes, rest, phase: 'ready' })
    if (presetId) setPrefs(previous => ({ ...previous, selectedId: presetId }))
    setCustom(false)
  }
  const dragMinutes = (minutes: number) => {
    if (!editable) return
    change({ minutes, phase: 'ready' })
    setPrefs(previous => {
      const match = previous.presets.find(preset => preset.minutes === minutes && preset.rest === r.rest)
      return { ...previous, selectedId: match ? match.id : previous.selectedId }
    })
  }
  const updatePresets = (presets: PomodoroPreset[], selectedId: string) =>
    setPrefs(previous => ({ ...previous, presets, selectedId }))
  const startRest = () => void action('rest')
  const finishSession = async () => {
    const wasRunning = Boolean(day.running)
    const next = await action('finish')
    if (wasRunning && !next) return
    setFinished(true)
    await onDueRefresh?.()
  }
  return <section className="study-panel study-focus" data-resting={resting}>
    <div className="study-line focus-head">
      <h2><Timer size={19}/>番茄钟</h2>
      <div className="pomo-alerts">
        <Button variant="ghost" disabled={pending} aria-label="白噪音混音" aria-pressed={mixerOpen} title="白噪音混音"
          icon={<SlidersHorizontal size={18}/>} onClick={() => { enableSound(); setMixerOpen(open => !open) }}/>
        <Button variant="ghost" disabled={pending} aria-label={r.sound ? '静音' : '开启提示音'} title={r.sound ? '静音' : '开启提示音'}
          aria-pressed={r.sound} icon={r.sound ? <Volume2 size={18}/> : <VolumeX size={18}/>}
          onClick={() => { if (!r.sound) enableSound(); change({ sound: !r.sound }) }}/>
        <Button variant="ghost" disabled={pending} aria-label={alerts ? '关闭计时通知' : '开启计时通知'} aria-pressed={alerts}
          title={alerts ? '关闭计时通知' : '开启计时通知'} icon={alerts ? <Bell size={17}/> : <BellOff size={17}/>}
          onClick={async () => {
            if (!pomodoroAlert) { toast('番茄钟完成提醒已在「设置 → 通知」中关闭'); return }
            if (alerts) return change({ alerts: false })
            if (await allowAlerts()) change({ alerts: true })
            else toast('浏览器通知未开启，仍会在应用内提示')
          }}/>
      </div>
    </div>
    <div className="focus-presets" role="group" aria-label="专注与休息分钟">
      {prefs.presets.map((preset, i) =>
        <button key={preset.id} disabled={!editable} aria-pressed={selected === i} title={preset.name}
          onClick={() => apply(preset.minutes, preset.rest, preset.id)}>{preset.minutes} / {preset.rest}</button>)}
      {selected < 0 && <button disabled={!editable} aria-pressed={true} title="自定义" aria-label="自定义" onClick={() => setCustom(true)}>
        {r.minutes} / {r.rest}
      </button>}
      <button className="focus-preset-manage" aria-label="管理预设" title="新增、重命名或删除预设" onClick={() => setManage(true)}>
        <Settings2 size={15}/>
      </button>
    </div>
    <PomodoroRing seconds={seconds} total={total} resting={resting} running={active} label={label} completed={r.count}
      editable={editable} minutes={r.minutes} onMinutesChange={dragMinutes}/>
    <div className="pomo-controls">
      {!remote && <Button variant="secondary" disabled={locked || r.phase === 'ready'} aria-label="重置" title="重置本轮，保留已专注时长"
        icon={<RotateCcw size={18}/>} onClick={() => void action('reset')}/>}
      {remote ? <Button variant="primary" disabled={locked} icon={<Square size={15}/>} onClick={() => void finishSession()}>停止</Button>
        : <Button variant="primary" disabled={locked} loading={pending}
            icon={active ? <Pause size={17} fill="currentColor"/> : <Play size={17} fill="currentColor"/>}
            onClick={() => void action(active ? 'pause' : done ? 'rest' : 'start')}>
            {active ? '暂停' : done ? '开始休息' : paused ? '继续' : '开始'}
          </Button>}
      {active || paused ? !remote && <Button variant="secondary" disabled={locked} aria-label="停止"
        title={resting ? '结束休息' : '提前结束，计入已专注时长'} icon={<Square size={15} fill="currentColor"/>}
        onClick={() => void finishSession()}/>
        : done ? <Button variant="secondary" disabled={locked} aria-label="下一轮" title="直接开始下一轮"
            icon={<Play size={17}/>} onClick={() => void action('start')}/>
          : <Button variant="secondary" disabled={locked} aria-label="开始休息" title="开始休息"
              icon={<Coffee size={18}/>} onClick={startRest}/>}
    </div>
    <div className="pomo-caption">
      {remote ? '本轮由其他设备开始' : resting ? '休息时间不计入专注' :
        <button disabled={locked} onClick={startRest}>
          {active || paused ? '结束并休息' : long ? '长休息' : '短休息'} · {rest / 60} 分钟
        </button>}
    </div>
    {error && <div className="pomo-error" role="alert">{error}</div>}
    {finished && (
      <div className="pomo-review" role="status">
        {due === null || due === undefined
          ? <span>到期数暂不可用</span>
          : due > 0
            ? <Button variant="primary" onClick={() => navigate('review')}>去复习（{due}）</Button>
            : <span>今日复习已完成</span>}
      </div>
    )}
    <div className="goal-picker" data-empty={!tasks.length}>
      <Target size={17}/>
      <input aria-label="本轮目标" maxLength={120} placeholder="写下本轮专注目标" disabled={pending}
        value={r.task ? tasks.find(t => t.id === r.task)?.label ?? '' : r.goal}
        onChange={e => change({ goal: e.target.value, task: '' })}/>
      <label>{r.task ? '换任务' : '选任务'}<ChevronDown size={14}/>
        <select aria-label="绑定今日任务" disabled={pending || !tasks.length} value={r.task}
          onChange={e => change({ task: e.target.value, goal: '' })}>
          <option value="">手写目标</option>
          {tasks.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
        </select>
      </label>
    </div>
    <div className="pomo-summary">
      <span>今日专注 <time role="timer" aria-label="今日专注">{sumText}</time></span>
      <span>已完成 <b>{r.count}</b> 轮</span>
    </div>
    {custom && <CustomRhythm round={r} apply={apply} close={() => setCustom(false)}/>}
    {manage && <PresetManager presets={prefs.presets} selectedId={prefs.selectedId}
      onChange={updatePresets} onClose={() => setManage(false)}/>}
    <PomodoroMixer open={mixerOpen} mixer={prefs.mixer}
      onChange={mixer => setPrefs(previous => ({ ...previous, mixer }))} onClose={() => setMixerOpen(false)}/>
  </section>
}
