import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, ListChecks, RefreshCw } from 'lucide-react'
import { api, ApiError, apiMode, docs } from '../api'
import { study, type Entry, type Task, type Ticket, type Result, type Settings } from '../api/v3_study'
import { Banner, Button } from '../components/ui'
import { BrandLoader } from '../components/BrandLoader'
import { clock } from '../lib/format'
import { openMembershipModal } from '../lib/paywall'
import { navigate } from '../lib/hooks'
import { useApp } from '../state/app'
import { effectiveAiUnlimited } from '../state/authUser'
import { labels, ModeSettings } from './ModeSettings'
import { useFocus } from './FocusTimer'
import { FocusTimer } from './FocusTimerPanel'
import { StrictQuizDialog } from './StrictQuizDialog'
import { EntitlementsCard } from './EntitlementsCard'
import TodayHero from './TodayHero'
import ReflectionCard from './ReflectionCard'
import ReflectionCalendar from './ReflectionCalendar'
import ActivityHeatmap from './ActivityHeatmap'
import '../styles/study.css'
import '../styles/activity-heatmap.css'

const messages: Record<string, string> = {
  multiple_sources: '免费计划一次支持一份资料，请先移出其他资料。',
  invalid_request: '请检查时区、分钟数和提醒时间。',
  invalid_ticket: '题目已过期或失效，请重新取题。',
  invalid_progress: '请核对本段已读范围。',
  model_missing: '评分服务尚未配置，学习进度已保留。',
  grading_failed: '评分服务未能及时返回，请重新取题。',
  invalid_grade: '评分结果无效，未记成绩。请重新取题。',
  quota_exceeded: '本月语音额度不足，可改用文字。',
  ai_quota: '今日 AI 次数已用完，学习进度已保留。',
  no_quiz_text: '这段资料没有可用于出题的文字。',
  timezone_overlap: '新时区仍在上一学习日，下一本地日可继续。',
}
function describe(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code in messages) return messages[error.code]
    if (error.isConflict) return '今天的状态已改变，已重新读取。请核对后再操作。'
    if (error.status === 401) return '登录已失效，请重新登录。'
    if (error.status === 404) return '资料已不可用，请检查计划。'
  }
  return '暂时无法同步，请检查网络后重试。'
}

async function dueTotal() {
  const res = await api.due(1)
  return typeof res.total === 'number' ? res.total : res.items.length
}

async function snapshot() {
  const [day, preferences, info, sources, due, documents] = await Promise.all([
    study.today(), study.settings(), study.benefits(), docs.sources(),
    dueTotal().catch(() => null),
    docs.list(null).catch(() => []),
  ])
  const notes = documents
    .filter((item) => item.kind === 'note')
    .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))
    .slice(0, 3)
    .map((item) => ({ id: item.id, title: item.title, updated_at: item.updated_at || '' }))
  return { day, preferences, info, sources, due, notes }
}

function position(i: Task, offset: number) {
  if (i.unit === 'ms') return clock(offset / 1000) + (offset % 1000 ? '.' + String(offset % 1000).padStart(3, '0') : '')
  return offset.toLocaleString()
}

function RangeControl({ item: i, busy, save }: { item: Task; busy: boolean; save: (through: number) => void }) {
  const factor = i.unit === 'ms' ? 1000 : 1
  const [value, setValue] = useState('')
  const step = Number(value) * factor
  const through = Math.round(step)
  return <div className="study-progress">
    <Button variant="soft" disabled={busy} icon={<Check size={15}/>} onClick={() => save(i.to)}>确认读完本段</Button>
    {i.to - i.through > 1 && <details>
      <summary>只完成了一部分</summary>
      <form onSubmit={event => { event.preventDefault(); save(through) }}>
        <label>{i.unit === 'ms' ? '已看到第几秒' : '已读到第几字'}
          <input type="number" required min={(i.through + 1) / factor} max={i.to / factor} step={1 / factor}
            value={value} onChange={event => setValue(event.target.value)}/>
        </label>
        <Button disabled={busy || !value}>保存进度</Button>
      </form>
    </details>}
  </div>
}

export default function TodayView() {
  const { me, refreshMe, bump, aiRequiresMembership, authUser } = useApp()
  const [data, setData] = useState<Omit<Awaited<ReturnType<typeof snapshot>>, 'day'>>()
  const { frame, accept: setDay, pending, action } = useFocus()
  const [saving, setBusy] = useState(false)
  const busy = saving || pending
  const [error, setError] = useState('')
  const [ticket, setTicket] = useState<Ticket>()
  const [answer, setAnswer] = useState<Result>()
  const [draft, setDraft] = useState('')
  const [heatRev, setHeatRev] = useState(0)
  const [refRev, setRefRev] = useState(0)
  const [showReviewPrompt, setShowReviewPrompt] = useState(false)
  const epoch = useRef(0)
  const refresh = useCallback(async () => {
    const id = ++epoch.current
    try {
      const { day, ...next } = await snapshot()
      if (epoch.current === id) {
        setDay(day)
        setData(next)
        setError('')
        setHeatRev((value) => value + 1)
        refreshMe()
      }
    } catch (e) {
      if (epoch.current === id) setError(describe(e))
    }
  }, [refreshMe, setDay])
  const refreshDue = useCallback(async () => {
    try {
      const total = await dueTotal()
      setData((prev) => (prev ? { ...prev, due: total } : prev))
    } catch {
      setData((prev) => (prev ? { ...prev, due: null } : prev))
    }
  }, [])

  useEffect(() => {
    if (me && apiMode === 'live') void refresh()
    return () => { ++epoch.current }
  }, [me?.user_id, refresh])
  useEffect(() => {
    const day = frame?.day
    if (!data || !day || busy || ticket) return
    const sync = () => { if (!document.hidden) void refresh() }
    window.addEventListener('focus', sync)
    document.addEventListener('visibilitychange', sync)
    const timer = window.setInterval(() => {
      const today = new Intl.DateTimeFormat('sv-SE', { timeZone: day.tz }).format()
      if (today !== day.local_day || day.quiz_state === 'grading') sync()
    }, 3000)
    return () => {
      window.removeEventListener('focus', sync)
      document.removeEventListener('visibilitychange', sync)
      clearInterval(timer)
    }
  }, [data, frame?.day, busy, ticket, refresh])

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError('')
    ++epoch.current
    try {
      await action()
    } catch (e) {
      setTicket(undefined)
      await refresh()
      setError(describe(e))
    } finally {
      setBusy(false)
    }
  }

  const warning = error && <Banner tone="warn" title={error} action={<Button disabled={busy}
    onClick={() => me ? void refresh() : location.reload()}>刷新</Button>}/>
  if (apiMode !== 'live') return <div className="study-page"><p>今日计划需要连接学习服务。</p></div>
  if (!data || !me || !frame) return <div className="study-page">{warning || (me ?
    <BrandLoader variant="panel" label="正在读取今日计划…" /> :
    <Button onClick={() => location.reload()}>重新连接账户</Button>)}</div>
  const { preferences, info, sources, notes } = data
  const aiUnlimited = effectiveAiUnlimited(authUser, info)
  const { day } = frame
  const reflectionEnabled = 'reflection' in day
  const s = preferences.settings
  const tasks = day.items.filter((i): i is Task => 'item_id' in i)
  const records = day.items.filter((i): i is Entry => 'kind' in i)
  const current = tasks.find(i => i.through < i.to)
  const count = tasks.filter(i => i.to === i.through).length
  const canQuiz = day.mode === 'strict' && !day.checked_at && !current && day.quiz_state !== 'none'
  const pauseForQuiz = frame.round.phase === 'focus'
  const openQuiz = () => {
    if (aiRequiresMembership) { openMembershipModal({ feature: 'AI 严苛打卡评分' }); return }
    return run(async () => {
    // A focus write invalidates a live ticket. Pause before requesting the ticket at its new revision.
    const latest = pauseForQuiz ? await action('pause') : day
    if (!latest) return
    setAnswer(undefined)
    setTicket(await study.challenge(latest))
  }) }
  const update = (patch: Partial<Settings>) => run(async () => {
    await study.update(preferences.rev, patch)
    setAnswer(undefined)
    await refresh()
    window.dispatchEvent(new Event('study-reminders'))
  })
  const date = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'short', timeZone: 'UTC' })
    .format(new Date(day.local_day))
  const focusReflection = () => {
    document.querySelector<HTMLElement>('[data-reflection-card]')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    document.querySelector<HTMLInputElement>('[data-reflection-text]')?.focus({ preventScroll: true })
  }

  return <div className="study-page">
    <div className="study-wrap">
      <header className="study-line">
        <div className="study-title"><h1>今日学习</h1><p title={day.tz}>{date}</p><p className="study-due" role="status">{data.due === null ? '到期数暂不可用' : `今天还有 ${data.due} 张到期`}</p></div>
        <Button variant="ghost" disabled={busy} aria-label="刷新今日计划" icon={<RefreshCw size={17}/>} onClick={refresh}/>
      </header>
      {warning}
      <TodayHero due={data.due} notes={notes} tasks={tasks} onReflect={focusReflection} />
      <div className="study-grid">
        <FocusTimer busy={busy} due={data.due} onDueRefresh={refreshDue} tasks={tasks.map((item, i) => ({
          id: item.item_id,
          label: `${i + 1} · ${sources.find(s => s.source_id === item.source_id)?.title || '学习任务'}` +
            (item.unit === 'ms' ? ` · ${position(item, item.from)} – ${position(item, item.to)}` : ''),
        }))}/>
        <aside className="study-aside">
          <section className="study-panel study-list">
            <div className="study-line">
              <h2><ListChecks size={19}/>{day.mode === 'free' ? '自主记录' : '今日任务'}</h2>
              {day.checked_at ? <strong className="study-done">{day.mode === 'strict' ? '已通过验真' : '已打卡'}</strong>
                : tasks.length > 0 && <span>{count} / {tasks.length} 段</span>}
            </div>
            {day.checked_at && <p>今日按{labels[day.mode]}模式结算，计划变更从下一学习日生效。</p>}
            {day.mode === 'free' ? <form onSubmit={e => {
              e.preventDefault()
              void run(async () => {
                setDay(await study.record(day, draft.trim())); setDraft(''); setShowReviewPrompt(true); await refreshDue()
              })
            }}>
              <textarea rows={3} maxLength={4000} aria-label="自主记录" value={draft} disabled={busy}
                onChange={e => setDraft(e.target.value)} placeholder="今天学到了什么？"/>
              <Button variant="primary" disabled={busy || !draft.trim()}>保存记录</Button>
            </form> : tasks.length > 0 ? <p>每读完一段，手动确认学习进度。</p> :
              <p>{canQuiz ? '上次读完的内容还有一道待验题。' : s.source_ids.length ?
                '暂无可排内容。已读完可更换资料，纯链接请先补交字幕。' : '在下方加入计划资料，系统会按每天的学习时长分段。'}</p>}
            {canQuiz && <div className="study-check">
              <p>{!aiUnlimited && info.ai_used >= info.ai_limit ? messages.ai_quota :
                aiUnlimited ? '内测特权 · AI 无限额度，无需担心今日次数。' :
                (pauseForQuiz ? '取题时会暂停专注。' : '') + '取题后 120 秒内作答，每次评分使用 1 次 AI。'}</p>
              <Button variant="primary" disabled={busy || day.quiz_state === 'grading' || (!aiUnlimited && info.ai_used >= info.ai_limit)}
                onClick={openQuiz}>
                {day.quiz_state === 'grading' ? '正在评分' : day.quiz_state === 'ready' ? '开始两分钟验真' : '重新取题'}
              </Button>
            </div>}
            {answer && answer.checked_at === day.checked_at && <p role="status">{answer.passed ? '已通过' : '暂未通过'} · {answer.feedback}</p>}
            {day.checked_at && s.recall && <Button variant="soft" onClick={() => navigate('review')}>去复习</Button>}
            {showReviewPrompt && (
              <div className="study-review-prompt" role="status">
                {data.due === null
                  ? <span>到期数暂不可用，请稍后到复习页查看</span>
                  : data.due > 0
                    ? <Button variant="primary" onClick={() => navigate('review')}>去复习（{data.due}）</Button>
                    : <span>今日复习已完成</span>}
              </div>
            )}
            <ol className="study-tasks">{tasks.map((item, index) => {
              const source = sources.find(src => src.source_id === item.source_id)
              const active = item === current
              const done = item.through === item.to
              return <li key={item.item_id} data-active={active}>
                <span className="study-number">{done ? <Check size={15}/> : index + 1}</span>
                <div>
                  <button className="study-source" onClick={() => navigate('learn', {
                    source: item.source_id, node: item.node_id, t: item.unit === 'ms' ? (done ? item.from : item.through) / 1000 : undefined,
                  })}>{source?.title || '打开资料'} <ArrowUpRight size={15}/></button>
                  <p>{item.unit === 'page' ? '图页' : (item.unit === 'char' ? '段内字符 ' : '视频 ') +
                    position(item, item.from) + ' – ' + position(item, item.to)} · 约 {clock(Math.ceil(item.budget_sec))}
                    {active && item.through > item.from && ' · 已到 ' + position(item, item.through)}</p>
                  {active && <RangeControl key={item.through} item={item} busy={busy}
                    save={value => run(async () => {
                      setDay(await study.progress(day, item.item_id, value)); setShowReviewPrompt(true); await refreshDue()
                    })}/>}
                </div>
              </li>
            })}</ol>
            {records.length > 0 && <>
              {day.mode !== 'free' && <h3>自主记录</h3>}
              <ol className="study-tasks">{records.map((item, index) =>
                <li key={index} className="study-entry">
                  <time className="muted" dateTime={item.at}>{new Date(item.at).toLocaleTimeString('zh-CN', {
                    timeZone: day.tz, hour: '2-digit', minute: '2-digit',
                  })}</time>
                  <span>{item.text}</span>
                </li>)}</ol>
            </>}
          </section>
          <ModeSettings settings={s} sources={sources} multiple={info.features.multiple_sources} busy={busy} save={update}/>
          <EntitlementsCard info={info}/>
        </aside>
      </div>
      <ReflectionCard day={day} onSaved={() => setRefRev((value) => value + 1)} />
      <ReflectionCalendar enabled={reflectionEnabled} tz={day.tz} refreshKey={refRev} />
      <ActivityHeatmap userId={me.user_id} tz={day.tz} reflectionEnabled={reflectionEnabled}
        signature={`${day.local_day}:${day.rev}:${day.focus_sec}:${day.checked_at ?? ''}:${day.running ? 1 : 0}:${day.items.length}`}
        refreshKey={heatRev}/>
    </div>
    {ticket && <StrictQuizDialog ticket={ticket} busy={busy}
      close={() => { setTicket(undefined); void refresh() }}
      send={(text, seconds) => {
        if (aiRequiresMembership) { openMembershipModal({ feature: 'AI 严苛打卡评分' }); setTicket(undefined); return }
        void run(async () => {
        const result = await study.checkin(day, ticket, text, seconds)
        setAnswer(result)
        setTicket(undefined)
        bump()
        await refresh()
        setShowReviewPrompt(true)
        await refreshDue()
        })
      }}/>}
  </div>
}
