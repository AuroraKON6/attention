import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, X } from 'lucide-react'
import {
  studio, type Enrollment, type StudioArtifact, type Work, type WorkProgress, type WorkStatus,
} from '../../api/v3_studio'
import { downloadWorkExport } from '../../api/v14'
import { Button, Dialog } from '../../components/ui'
import { BrandLoader } from '../../components/BrandLoader'
import { useEscape } from '../../lib/shortcuts'
import { useReadAloud } from '../../lib/tts'
import { navigate } from '../../lib/hooks'
import { useApp } from '../../state/app'
import { useSettingValue } from '../../lib/settingsFlags'
import { stopIfAudio } from '../../state/studioAudio'
import { ComicStrip } from './ComicStrip'
import { InfographicView } from './InfographicView'
import { AudioOverview, VideoOverview } from './MediaOverview'
import { StudioCards } from './StudioCards'
import { StudioQuiz } from './StudioQuiz'
import { StudioReport } from './StudioReport'
import {
  failText, readCards, readChannels, readMind, readQuiz, readReport, readSlides, type ReportCheckpoint, type ReportSection,
} from './read'
import { useWorkProgress } from './useStudioArtifactViewer'
import { kindLabel, kindMeta } from './tools'
import '../../styles/studio-slides.css'

const OutlineEditor = lazy(() => import('./OutlineEditor').then((m) => ({ default: m.OutlineEditor })))
const SlideDeck = lazy(() => import('./SlideDeck').then((m) => ({ default: m.SlideDeck })))
const MindMapView = lazy(() => import('./MindMapView').then((m) => ({ default: m.MindMapView })))
const WebsitePreview = lazy(() => import('./WebsitePreview').then((m) => ({ default: m.WebsitePreview })))

type ViewerArtifact = StudioArtifact | Work
type Live = ViewerArtifact & Partial<Pick<Work, 'rev' | 'status' | 'outline_json' | 'config_json' | 'error' | 'content_rev' | 'progress_json' | 'enrollments' | 'note_save' | 'mode_by_channel' | 'actual_calls_by_channel' | 'usage_json'>>

function statusOf(work: ViewerArtifact): WorkStatus { return (work as Partial<Work>).status ?? 'ready' }
function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function asWork(work: Live): Work {
  return {
    ...(work as Work), status: statusOf(work), rev: work.rev ?? 0, schema_version: work.schema_version ?? 1,
    source_refs: work.source_refs ?? [], content: work.content ?? null, config_json: work.config_json ?? null,
    outline_json: work.outline_json ?? null, error: work.error ?? null,
  }
}
function initialProgress(live: Live): WorkProgress {
  const raw = live.progress_json && typeof live.progress_json === 'object' ? live.progress_json : null
  if (live.studio_kind === 'quiz') return { quiz: raw?.quiz ?? null, report: null }
  if (live.studio_kind === 'report') return { quiz: null, report: raw?.report ?? null }
  return { quiz: null, report: null }
}
function mergeLive(prev: Live, next: Work): Live {
  return {
    ...next,
    content_rev: next.content_rev ?? prev.content_rev,
    note_save: next.note_save === undefined ? prev.note_save : next.note_save,
    enrollments: next.enrollments ?? prev.enrollments,
    progress_json: next.progress_json ?? prev.progress_json,
  }
}

/** V14-14: per-channel mode/call reconciliation; "mixed" must never be labelled local. */
function ChannelBreakdown({ work }: { work: Live }) {
  const rows = readChannels(work)
  if (!rows.length && work.mode !== 'mixed') return null
  return (
    <p className="studio-muted">
      {work.mode === 'mixed' && <span>整体模式：混合（部分上云）{rows.length ? ' · ' : ''}</span>}
      {rows.length > 0 && <>分项：{rows.map((r) => `${r.label}（${r.modeLabel} · 实际 ${r.calls} 次）`).join(' · ')}</>}
    </p>
  )
}

export function ArtifactViewer({
  artifact, onClose, onDeleted, onAsk, onChanged, onEditDraft,
}: {
  artifact: ViewerArtifact
  onClose: () => void
  onDeleted: () => void
  onAsk: (text: string) => void
  onChanged?: () => void
  onEditDraft?: (id: string) => void
}) {
  const { toast, me, authUser } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? ''
  const ttsEnabled = useSettingValue(userId, 'ttsEnabled', true)
  const [live, setLive] = useState<Live>(artifact)
  const [confirm, setConfirm] = useState(false)
  const [copyConfirm, setCopyConfirm] = useState(false)
  const [saving, setSaving] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const contentKey = `${live.id}:${live.content_rev ?? 0}:${live.studio_kind}`
  const mounted = useRef(true)
  const { progress, queue: queueProgress, flush: flushProgress, progressConflict, retryConflictSave, discardConflict } = useWorkProgress({
    workId: live.id, contentKey, rev: live.rev ?? 0, initialProgress: initialProgress(live),
    onUpdated: (work) => setLive((prev) => mergeLive(prev, work)), toast,
  })
  const status = statusOf(live)
  const meta = kindMeta(live.studio_kind)
  const report = live.studio_kind === 'report' ? readReport(live.content) : null
  const flashcards = useMemo(() => live.studio_kind === 'flashcards' ? readCards(live.content) : [], [live.studio_kind, live.content])
  const quizQuestions = useMemo(() => live.studio_kind === 'quiz' ? readQuiz(live.content) : [], [live.studio_kind, live.content])
  const speech = useReadAloud(report?.markdown ?? '', toast)

  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { setLive(artifact) }, [artifact])
  async function discardConflictAndClose() { discardConflict(); onClose() }

  useEscape(!confirm && !copyConfirm, () => void attemptClose())

  useEffect(() => {
    if (status !== 'running') return
    let dead = false
    let timerId = 0
    const ac = new AbortController()
    const poll = async () => {
      try {
        const next = await studio.work(live.id, ac.signal)
        if (dead) return
        setLive((prev) => mergeLive(prev, next))
        if (next.status !== 'running') {
          onChanged?.()
          if (next.status === 'ready') toast('已完成「' + next.title + '」')
          else if (next.status === 'outline_ready') toast('大纲已准备好，请审核')
          else if (next.status === 'failed') toast('生成失败，请稍后重试')
          return
        }
      } catch { /* transient poll error; keep trying */ }
      if (!dead) timerId = window.setTimeout(() => void poll(), 900)
    }
    timerId = window.setTimeout(() => void poll(), 500)
    return () => { dead = true; ac.abort(); window.clearTimeout(timerId) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, live.id])

  async function attemptClose(): Promise<boolean> {
    if (!(await flushProgress()).ok) return false
    onClose()
    return true
  }

  async function refreshLive() {
    try {
      const fresh = await studio.work(live.id)
      if (!mounted.current) return
      setLive((prev) => mergeLive(prev, fresh))
    } catch { /* keep the last confirmed live state */ }
  }

  // V14-14: a failed work keeps its config/outline/source_refs; retry re-renders as-is,
  // while the local-excerpt path disables cloud imagery first and then re-renders.
  async function retryRender() {
    setRetrying(true)
    try {
      const updated = await studio.render(live.id, { base_rev: live.rev ?? 0 })
      setLive((prev) => mergeLive(prev, updated))
      onChanged?.()
    } catch (e) { toast(failText(e)) } finally { setRetrying(false) }
  }

  async function retryLocal() {
    setRetrying(true)
    try {
      const cfg = rec(live.config_json)
      const patched = await studio.patchConfig(live.id, {
        base_rev: live.rev ?? 0, options: { ...cfg, use_image_model: false, include_images: false },
      })
      const updated = await studio.render(live.id, { base_rev: patched.rev })
      setLive((prev) => mergeLive(prev, updated))
      onChanged?.()
    } catch (e) { toast(failText(e)) } finally { setRetrying(false) }
  }

  async function enroll(indices?: number[]) {
    try {
      if (!(await flushProgress()).ok) return
      const res = await studio.enroll(live.id, indices)
      const canonical = indices ? [...new Set(indices)].sort((a, b) => a - b) : []
      const contentRev = live.content_rev ?? 1
      const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i])
      const nextEnrollment: Enrollment = { content_rev: contentRev, indices: canonical, source_id: res.source_id }
      setLive((prev) => ({
        ...prev, rev: res.rev ?? prev.rev,
        enrollments: [
          ...(prev.enrollments ?? []).filter((e) => !(e.content_rev === contentRev && same(e.indices, canonical))),
          ...(canonical.length ? [nextEnrollment] : []),
        ],
      }))
      toast(res.already_enrolled ? '已加入复习' : `已加入复习 · ${res.enrolled} 项`)
      await refreshLive()
    } catch (e) { toast(failText(e)) }
  }

  async function saveNoteOpen() {
    setSaving(true)
    try {
      if (!(await flushProgress()).ok) return
      const note = await studio.saveNote(live.id, 'open_or_create')
      setLive((prev) => ({ ...prev, note_save: { doc_id: note.doc_id, title: note.title } }))
      toast(note.already_saved ? `已打开已存笔记「${note.title}」` : `已保存到笔记「${note.title}」`)
      await refreshLive()
    } catch (e) { toast(failText(e)) } finally { setSaving(false) }
  }

  async function saveNoteCopy() {
    setCopyConfirm(false)
    setSaving(true)
    try {
      if (!(await flushProgress()).ok) return
      const note = await studio.saveNote(live.id, 'copy')
      setLive((prev) => ({ ...prev, note_save: prev.note_save ?? { doc_id: note.doc_id, title: note.title } }))
      toast(`已另存副本「${note.title}」`)
      await refreshLive()
    } catch (e) { toast(failText(e)) } finally { setSaving(false) }
  }

  async function openSavedNote() {
    if (!live.note_save) return
    if (!(await attemptClose())) return
    navigate('learn', { doc: live.note_save.doc_id })
  }

  async function remove() {
    try {
      await studio.remove(live.id)
      stopIfAudio(live.id)
      toast('已删除')
      onDeleted()
      onClose()
    } catch (e) { toast(failText(e)) }
  }

  async function toReview() {
    if (!(await attemptClose())) return
    navigate('review')
  }

  const ready = status === 'ready'
  const canSaveNote = ready && live.studio_kind !== 'website' && live.studio_kind !== 'mindmap'
  const slides = live.studio_kind === 'slides' ? readSlides(live.content) : null
  const cfg = rec(live.config_json)
  const slideTheme = typeof cfg.theme === 'string' ? cfg.theme : 'warm_paper'
  const slideMode = typeof cfg.visual_mode === 'string' ? cfg.visual_mode : 'editorial'
  const slideExportable = Boolean(live.schema_version && live.schema_version >= 2 && ready)

  return (
    <div className="studio-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) void attemptClose() }}>
      <div className="studio-sheet" role="dialog" aria-modal="true" aria-label={live.title} data-kind={live.studio_kind} data-status={status}>
        <header className="studio-sheet-head">
          <div>
            <p className="studio-kicker">{kindLabel(live.studio_kind)} · {{ draft: '草稿', outline_ready: '大纲待审', running: '生成中', failed: '失败', ready: '已生成' }[status]}</p>
            <h2>{live.title}</h2>
          </div>
          <div className="studio-sheet-actions">
            {canSaveNote && (live.note_save ? (
              <>
                <Button type="button" variant="soft" onClick={() => void openSavedNote()}>打开已存笔记</Button>
                <Button type="button" variant="ghost" disabled={saving} onClick={() => setCopyConfirm(true)}>另存副本</Button>
              </>
            ) : (
              <Button type="button" variant="soft" disabled={saving} onClick={() => void saveNoteOpen()}>{saving ? '保存中…' : '保存到笔记'}</Button>
            ))}
            {ready && (live.studio_kind === 'flashcards' || live.studio_kind === 'quiz') && (
              <>
                <Button type="button" variant="soft" data-export-selftest title="永久免费 · 不需要会员"
                  onClick={() => void downloadWorkExport(live.id, 'selftest.html').catch(() => toast('离线 HTML 导出失败，请稍后重试'))}>
                  导出离线自测 HTML
                </Button>
                <Button type="button" variant="ghost" data-export-anki title="永久免费 · 不需要会员"
                  onClick={() => void downloadWorkExport(live.id, 'anki.tsv').catch(() => toast('Anki TSV 导出失败，请稍后重试'))}>
                  导出 Anki TSV
                </Button>
              </>
            )}
            {report && (
              <Button type="button" variant="ghost" onClick={speech.toggle} disabled={!ttsEnabled}
                title={ttsEnabled ? '朗读报告' : 'TTS 语音朗读已在「设置 → 聊天与语音」中关闭'}>
                {speech.active ? '停止朗读' : '朗读'}
              </Button>
            )}
            {status !== 'running' && <Button type="button" variant="ghost" onClick={() => setConfirm(true)}>删除</Button>}
            <Button type="button" variant="ghost" aria-label="关闭" icon={<X size={16} />} onClick={() => void attemptClose()} />
          </div>
        </header>
        {progressConflict && <div className="studio-conflict" role="alert"><p>作品已在别处更新，本地进度尚未保存。</p><Button type="button" variant="soft" onClick={() => void retryConflictSave()}>保留我的进度并重试保存</Button><Button type="button" variant="ghost" onClick={() => void discardConflictAndClose()}>放弃未保存进度并关闭</Button></div>}
        <div className="studio-sheet-body">
          {status === 'running' && (
            <div className="studio-running" role="status" aria-busy="true">
              <BrandLoader variant="panel" label={`正在生成「${live.title}」…`} />
              <p className="studio-muted">已提交后台任务，这里会自动刷新到最新状态。可以先关闭，生成完成会在作品列表显示。</p>
            </div>
          )}
          {status === 'failed' && (
            <div className="studio-failed" role="alert">
              <AlertTriangle size={18} aria-hidden />
              <div>
                <strong>生成没有完成</strong>
                <p>{live.error ? failText(live.error) : '上游服务暂时不可用。配置已保留，可直接重试或改用本地摘录。'}</p>
                <ChannelBreakdown work={live} />
                <div className="studio-failed-actions" style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  <Button type="button" variant="primary" size="sm" loading={retrying} onClick={() => void retryRender()}>保留配置重试</Button>
                  <Button type="button" variant="soft" size="sm" disabled={retrying} onClick={() => void retryLocal()}>改用本地摘录重试</Button>
                </div>
              </div>
            </div>
          )}
          {status === 'draft' && (
            <div className="studio-draft-state">
              <p className="studio-muted">这份作品还是草稿，没有消耗 AI。继续配置后可以再次选择「稍后生成」或「立即生成」。</p>
              {onEditDraft && <Button type="button" variant="primary" onClick={() => onEditDraft(live.id)}>继续配置草稿</Button>}
            </div>
          )}
          {status === 'outline_ready' && (live.studio_kind === 'slides' || live.studio_kind === 'video') && (
            <Suspense fallback={<p className="studio-muted"><BrandLoader variant="inline" /> 正在打开大纲编辑器…</p>}>
              <OutlineEditor
                work={asWork(live)}
                onSaved={(updated) => { setLive((prev) => mergeLive(prev, updated)); onChanged?.() }}
                onRendered={(updated) => { setLive((prev) => mergeLive(prev, updated)); onChanged?.() }}
              />
            </Suspense>
          )}
          {ready && live.studio_kind === 'audio' && <AudioOverview id={live.id} title={live.title} content={live.content} />}
          {ready && live.studio_kind === 'video' && <VideoOverview id={live.id} content={live.content} />}
          {ready && slides && (
            <Suspense fallback={<p className="studio-muted"><BrandLoader variant="inline" /> 正在打开幻灯片…</p>}>
              <SlideDeck
                subtitle={slides.subtitle}
                slides={slides.slides}
                theme={slideTheme}
                visualMode={slideMode}
                onExportPptx={slideExportable ? () => studio.exportPptx(live.id) : undefined}
              />
            </Suspense>
          )}
          {ready && live.studio_kind === 'mindmap' && (
            <Suspense fallback={<p className="studio-muted"><BrandLoader variant="inline" /> 正在打开思维导图…</p>}>
              <MindMapView root={readMind(live.content)} onAsk={(text) => { onClose(); onAsk(text) }} />
            </Suspense>
          )}
          {ready && report && (
            <StudioReport
              markdown={report.markdown}
              format={report.format}
              style={report.style}
              sections={report.sections as ReportSection[]}
              checkpoints={report.checkpoints as ReportCheckpoint[]}
              progress={progress.report}
              onChange={(next) => live.content_rev !== undefined && queueProgress({ quiz: null, report: next })}
            />
          )}
          {ready && live.studio_kind === 'flashcards' && (
            <StudioCards
              cards={flashcards}
              contentRev={live.content_rev ?? 1}
              enrollments={live.enrollments ?? []}
              onEnroll={enroll}
              toReview={toReview}
            />
          )}
          {ready && live.studio_kind === 'quiz' && (
            <StudioQuiz
              key={contentKey}
              questions={quizQuestions}
              progress={progress.quiz}
              onChange={(next) => live.content_rev !== undefined && queueProgress({ quiz: next, report: null })}
              contentRev={live.content_rev ?? 1}
              enrollments={live.enrollments ?? []}
              onEnroll={enroll}
              toReview={toReview}
            />
          )}
          {ready && live.studio_kind === 'infographic' && <InfographicView content={live.content} />}
          {ready && live.studio_kind === 'comic' && <ComicStrip content={live.content} />}
          {ready && live.studio_kind === 'website' && (
            <Suspense fallback={<p className="studio-muted"><BrandLoader variant="inline" /> 正在打开网站预览…</p>}>
              <WebsitePreview workId={live.id} title={live.title} />
            </Suspense>
          )}
          {ready && <ChannelBreakdown work={live} />}
        </div>
      </div>
      {confirm && (
        <div className="studio-confirm">
          <Dialog title="删除作品" onClose={() => setConfirm(false)} footer={<>
            <Button type="button" variant="ghost" onClick={() => setConfirm(false)}>取消</Button>
            <Button type="button" className="btn-danger" onClick={() => void remove()}>确认删除</Button>
          </>}>
            <p className="dialog-text">删除「{live.title}」后无法恢复。</p>
          </Dialog>
        </div>
      )}
      {copyConfirm && (
        <div className="studio-confirm">
          <Dialog title="另存副本" onClose={() => setCopyConfirm(false)} footer={<>
            <Button type="button" variant="ghost" onClick={() => setCopyConfirm(false)}>取消</Button>
            <Button type="button" variant="primary" onClick={() => void saveNoteCopy()}>确认另存副本</Button>
          </>}>
            <p className="dialog-text">会在笔记库中另存一份「{live.title}」的副本，不覆盖已打开的笔记。</p>
          </Dialog>
        </div>
      )}
      <span className="sr-only">{meta.hint}</span>
    </div>
  )
}
