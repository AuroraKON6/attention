import { useMemo, useRef, useState } from 'react'
import { CheckCircle2, ChevronDown, Eye, GraduationCap, NotebookPen, RotateCw, Sparkles, CornerUpLeft, Zap } from 'lucide-react'
import { api, apiMode, ApiError } from '../api'
import type { Node, Rating, RateOut } from '../api/types'
import { Banner, Button, Empty, HealthPill, Segmented } from '../components/ui'
import { ThemeToggle } from '../components/Shell'
import { BrandLoader } from '../components/BrandLoader'
import { clock, cx, pct, shortDate } from '../lib/format'
import { navigate, useAsync } from '../lib/hooks'
import { returnToOrigin } from '../lib/originReturn'
import { useShortcut } from '../lib/shortcuts'
import { useApp } from '../state/app'
import { usePluginEnabled } from '../lib/settingsFlags'
import { ReviewCalendar } from './review/ReviewCalendar'
import { TeacherReview } from './review/TeacherReview'
import { loadSettings, updateSettings } from './settings/settingsStore'
import '../styles/review.css'

type Tab = 'note' | 'teacher'

// UI wording only; the production review view never imports the JS FSRS scheduler (V14-11).
const RATING_LABEL: Record<Rating, string> = { 1: '忘了', 2: '模糊', 3: '记牢', 4: '简单' }

/** V14-11: a fresh idempotency key per answer ([A-Za-z0-9_-]{8,64}); retries reuse it. */
function newAttemptId(): string {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36)
  return ('att_' + rand).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
}

export function ReviewView() {
  const { authUser, me } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? ''
  const fsrsEnabled = usePluginEnabled(userId, 'fsrs')
  const [tab, setTab] = useState<Tab>('note')
  const enableFsrs = () => {
    updateSettings(userId, { plugins: { ...loadSettings(userId).plugins, fsrs: true } })
  }
  return (
    <div className="page review-page">
      <header className="page-head review-head">
        <div className="page-title">
          复习 <small>FSRS-6 · 目标留存 90%</small>
        </div>
        <div className="review-head-actions">
          <Segmented
            label="复习模式"
            value={tab}
            onChange={setTab}
            options={[
              { value: 'note', label: '笔记复习', icon: <NotebookPen size={13} strokeWidth={1.8} /> },
              { value: 'teacher', label: '老师带复习', icon: <GraduationCap size={13} strokeWidth={1.8} /> },
            ]}
          />
          <ThemeToggle className="only-mobile" />
        </div>
      </header>
      <div className="review-wrap">
        {fsrsEnabled ? <>
          {tab === 'note' ? <NoteReview /> : <TeacherReview />}
          <ReviewCalendar />
          <WeekSummary />
        </> : (
          <div className="rv-card review-paused" data-fsrs-paused>
            <Banner
              tone="warn"
              title="FSRS-6 复习模块已在插件设置中暂停"
              action={<Button variant="primary" size="sm" data-enable-fsrs onClick={enableFsrs}>一键重新开启</Button>}
            >
              在「设置 → 插件 → FSRS-6 遗忘曲线」开启后，即可继续复习到期知识点与查看复习日历。
            </Banner>
          </div>
        )}
      </div>
    </div>
  )
}

function useSourceTitle() {
  const { sources } = useApp()
  return useMemo(() => new Map(sources.map((s) => [s.id, s.title])), [sources])
}

/** V14-23: overdue-first load governance; old cards are never silently rescheduled. */
function ReviewLoadBar({ due }: { due?: { overdue_total?: number; daily_new_remaining?: number; estimated_minutes?: number } }) {
  if (!due || due.overdue_total == null) return null
  return (
    <div className="rv-load" data-review-load role="status">
      <span data-overdue-total>逾期 <b>{due.overdue_total}</b></span>
      <span data-daily-new-remaining>今日新卡余量 <b>{due.daily_new_remaining ?? 0}</b></span>
      <span data-estimated-minutes>预计 <b>{due.estimated_minutes ?? 0}</b> 分钟</span>
    </div>
  )
}

function NoteReview() {
  const { bump, sources, loadSample, toast } = useApp()
  const due = useAsync(() => api.due(50), [], sources.length > 0)
  const titles = useSourceTitle()
  const [index, setIndex] = useState(0)
  const [completed, setCompleted] = useState(0)
  const [cover, setCover] = useState(true)
  const [revealed, setRevealed] = useState(false)
  const [busy, setBusy] = useState<Rating | null>(null)
  const [last, setLast] = useState<{ before: Node; out: RateOut } | null>(null)
  const [originStale, setOriginStale] = useState('')
  const [extraBusy, setExtraBusy] = useState(false)
  const [extraDone, setExtraDone] = useState(false)
  const items = due.data?.items ?? []
  const card = items[index] as Node | undefined
  const canRate = Boolean(card) && (!cover || revealed) && busy == null && !due.loading && !due.error

  // V14-11: the production UI only renders the backend four-grade preview; no local JS schedule.
  const previews = useMemo(() => (card ? ([1, 2, 3, 4] as Rating[]).map((g) => {
    const backend = card.preview_days?.[g]
    return typeof backend === 'number' && Number.isFinite(backend) ? backend : null
  }) : []), [card])

  const attemptRef = useRef<{ nodeId: string; id: string; rev: number } | null>(null)
  const rate = async (g: Rating) => {
    if (!card || !canRate) return
    setBusy(g)
    const prev = attemptRef.current
    const attempt = prev && prev.nodeId === card.node_id ? prev
      : { nodeId: card.node_id, id: newAttemptId(), rev: card.schedule_rev ?? 0 }
    attemptRef.current = attempt
    try {
      const out = await api.rate(card.node_id, { rating: g, attempt_id: attempt.id, expected_rev: attempt.rev })
      attemptRef.current = null
      setLast({ before: card, out })
      setExtraDone(false)
      setCompleted((count) => count + 1)
      if (index + 1 === items.length) {
        setIndex(-1)
        setCover(true)
        due.setData(() => undefined)
        due.reload()
      } else setIndex(index + 1)
      setRevealed(false)
      bump()
    } catch (e) {
      if (e instanceof ApiError && e.isConflict && e.code === 'revision_conflict') {
        attemptRef.current = null
        toast('排期已在别处更新，请刷新后重试')
        due.reload()
      } else {
        // Keep the same attempt_id + expected_rev so a retry is idempotent.
        toast(e instanceof ApiError ? `评分失败：${String(e.detail)}` : '评分失败')
      }
    } finally {
      setBusy(null)
    }
  }

  // V14-23: extra confusion practice — a NEW attempt, intent=extra_practice, no reschedule.
  const extraPractice = async () => {
    if (!last || extraBusy) return
    setExtraBusy(true)
    try {
      const node = last.out.node
      await api.rate(node.node_id, {
        rating: last.out.rating,
        attempt_id: newAttemptId(),
        expected_rev: last.out.schedule_rev ?? node.schedule_rev ?? 0,
        intent: 'extra_practice',
        practice_kind: 'confusion',
      })
      setExtraDone(true)
      toast('已加练一次（不重复排期、不占新卡额度）')
    } catch (e) {
      toast(e instanceof ApiError ? `加练失败：${String(e.detail)}` : '加练失败')
    } finally {
      setExtraBusy(false)
    }
  }

  // V14-18: precise return-to-source; a stale origin is surfaced, never approximated.
  const goOrigin = async () => {
    if (!card?.origin) return
    setOriginStale('')
    const result = await returnToOrigin(card.origin)
    if (!result.ok) setOriginStale(result.reason)
  }

  useShortcut((key) => {
    if (key === ' ' && card && cover && !revealed) {
      setRevealed(true)
      return true
    }
    if (!canRate || !/^[1-4]$/.test(key)) return false
    void rate(Number(key) as Rating)
    return true
  })

  if (!sources.length) {
    return (
      <Empty
        icon={<NotebookPen size={18} strokeWidth={1.5} />}
        title="还没有可以复习的笔记"
        actions={
          <Button variant="primary" icon={<Sparkles size={14} />} onClick={() => loadSample().then(due.reload, () => toast('示例课程载入失败'))}>
            载入示例深度学习公开课
          </Button>
        }
      >
        导入课程后，每条活笔记都会按 FSRS-6 自动排期。
      </Empty>
    )
  }
  if (due.error != null) {
    return (
      <Banner
        tone="danger"
        title="到期队列加载失败"
        action={
          <Button size="sm" variant="secondary" icon={<RotateCw size={13} />} onClick={due.reload}>
            重试
          </Button>
        }
      >
        复习服务暂时不可用，请稍后再试。
      </Banner>
    )
  }
  if (due.loading || !due.data) {
    return (
      <div className="rv-card" aria-busy="true">
        <BrandLoader variant="panel" label="正在加载复习队列…" />
      </div>
    )
  }

  if (index < 0 && items.length) {
    return (
      <Empty icon={<CheckCircle2 size={20} />} title="本批完成" actions={
        <Button variant="primary" onClick={() => { setIndex(0); setRevealed(false); setLast(null) }}>继续下一批</Button>
      }>下一批有 {items.length} 张笔记。</Empty>
    )
  }
  return (
    <div className="rv">
      <ReviewLoadBar due={due.data} />
      <div className="rv-progress">
        <span className="mono subtle">{items.length ? `${Math.min(index + 1, items.length)} / ${items.length}` : '0 / 0'}</span>
        <div className="progress">
          <i style={{ width: `${items.length ? (index / items.length) * 100 : 0}%` }} />
        </div>
        <label className="switch">
          <input type="checkbox" checked={cover} onChange={(e) => (setCover(e.target.checked), setRevealed(false))} />
          <span className="switch-track" />
          遮盖回忆
        </label>
      </div>

      {originStale && (
        <div data-origin-stale>
          <Banner tone="warn" title="原出处已失效" onClose={() => setOriginStale('')}>{originStale}</Banner>
        </div>
      )}
      {last && <RateResult before={last.before} out={last.out} />}
      {last && last.out.rating >= 3 && !extraDone && (
        <div className="rv-extra">
          <Button variant="soft" size="sm" icon={<Zap size={14} />} data-extra-practice loading={extraBusy} onClick={() => void extraPractice()}>
            易混，立即加练
          </Button>
        </div>
      )}

      {!card ? (
        <Empty icon={<CheckCircle2 size={20} strokeWidth={1.5} />} title={completed ? '今天的笔记复习完成了' : '现在没有到期的笔记'}>
          {completed ? `共复习 ${completed} 张。下一批会在它们快要遗忘时出现。` : '新导入的笔记会立即进入队列。'}
        </Empty>
      ) : (
        <article className="rv-card" key={card.node_id}>
          <div className="rv-meta">
            <HealthPill health={card.health} />
            <span className="mono subtle">{card.stability == null ? '新卡片' : `R ${pct(card.retrievability)}`}</span>
            <button
              className="rv-anchor"
              onClick={() => navigate('learn', { source: card.source_id, node: card.node_id, t: apiMode === 'mock' ? card.start_sec : undefined })}
            >
              {titles.get(card.source_id) ?? card.source_id}
              {card.start_sec != null && <span className="mono"> · {clock(card.start_sec)}</span>}
            </button>
            {card.origin ? (
              <Button variant="ghost" size="sm" icon={<CornerUpLeft size={13} />} data-return-origin onClick={() => void goOrigin()}>
                回到原文
              </Button>
            ) : (
              <span className="rv-no-origin" data-no-origin>原出处不可用</span>
            )}
          </div>
          <h2 className="rv-concept">{card.concept_key}</h2>
          <div className={cx('rv-body', cover && !revealed && 'is-covered')}>
            <p>{card.body}</p>
            {cover && !revealed && (
              <button className="rv-reveal" onClick={() => setRevealed(true)}>
                <Eye size={14} strokeWidth={1.8} />
                先在心里回忆，再显示
                <span className="kbd">Space</span>
              </button>
            )}
          </div>
          <div className="rv-rates">
            {([1, 2, 3, 4] as Rating[]).map((g, i) => (
              <button key={g} className={`rate rate-${g}`} disabled={!canRate} onClick={() => rate(g)}>
                <span className="rate-label">{busy === g ? <BrandLoader variant="inline" /> : RATING_LABEL[g]}</span>
                <span className="rate-next mono">{previews[i] == null ? '—' : `${previews[i]} 天`}</span>
                <span className="kbd">{g}</span>
              </button>
            ))}
          </div>
        </article>
      )}
    </div>
  )
}

function RateResult({ before, out }: { before: Node; out: RateOut }) {
  return (
    <div className="rv-result" key={out.node.node_id + out.node.last_review_at}>
      <CheckCircle2 size={15} strokeWidth={1.8} />
      <span className="rv-result-main">
        「{before.concept_key}」记为 <b>{RATING_LABEL[out.rating]}</b>
        {out.quality != null && <span className="subtle"> · 覆盖率 {pct(out.quality)}</span>}
      </span>
      <span className="mono subtle">
        S {before.stability != null ? before.stability.toFixed(2) : '—'} → {out.node.stability?.toFixed(2)} 天
      </span>
      <span className="rv-result-next">下次 {shortDate(out.node.next_review_at)}</span>
    </div>
  )
}

function WeekSummary() {
  const { version, sources } = useApp()
  const [open, setOpen] = useState(false)
  const s = useAsync(() => api.summary(7), [version], sources.length > 0)
  if (!sources.length) return null
  return (
    <section className={cx('week', open && 'is-open')}>
      <button className="week-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="week-title">近 7 日</span>
        <span className="week-line">
          {s.loading ? (
            <BrandLoader variant="inline" label="正在汇总近 7 日复习…" />
          ) : s.error != null ? (
            '总结暂不可用'
          ) : s.data ? (
            `复习 ${s.data.review_count} 次 · ${s.data.distinct_nodes} 个知识点`
          ) : null}
        </span>
        <ChevronDown size={14} className="week-chev" />
      </button>
      {open && s.data && (
        <dl className="week-grid">
          <div>
            <dt>复习次数</dt>
            <dd className="mono">{s.data.review_count}</dd>
          </div>
          <div>
            <dt>覆盖知识点</dt>
            <dd className="mono">{s.data.distinct_nodes}</dd>
          </div>
          <div>
            <dt>忘记</dt>
            <dd className="mono">{s.data.again_count}</dd>
          </div>
          <div>
            <dt>口述作答</dt>
            <dd className="mono">{s.data.voice_count}</dd>
          </div>
        </dl>
      )}
    </section>
  )
}
