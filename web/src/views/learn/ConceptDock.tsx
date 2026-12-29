import { PanelRightClose, Sparkles, X } from 'lucide-react'
import { ai, type Concept } from '../../api/v3_ai'
import { readerError } from '../../api/v3_reader'
import { LatticeLoader } from '../../components/LatticeLoader'
import { Button } from '../../components/ui'
import { useDevice } from '../../lib/hooks'
import { useEscape } from '../../lib/shortcuts'
import { escapeMarkdown } from '../../reader/shared'
import { useApp } from '../../state/app'
import {
  closeConceptDock, conceptJob, removeConceptJob, retryConceptJob, selectConceptJob, setAllConceptChecks,
  setConceptReview, targetKey, toggleConceptCheck, useConceptStore, type ConceptJob,
} from './conceptStore'

function conceptError(message?: string) {
  return message === 'vision_unavailable' ? '当前未配置视觉模型，无法提炼图片知识点。' : message
}

function outlineMarkdown(concepts: Concept[]) {
  return concepts.map((card) => '## ' + escapeMarkdown(card.title) + (card.summary === card.title ? '' :
    '\n\n' + escapeMarkdown(card.summary.replace(/\s+/g, ' ')))).join('\n\n')
}

export default function ConceptDock({
  docId, sourceId, noteTitle, onOpenDoc, onOpenSource, insertNote,
}: {
  docId: string | null
  sourceId: string | null
  noteTitle: string
  onOpenDoc: (id: string) => void
  onOpenSource: (id: string) => void
  insertNote: (markdown: string) => boolean
}) {
  const device = useDevice()
  const { toast, refreshSources, bump } = useApp()
  const { jobs, activeId } = useConceptStore()
  const job = jobs.find((item) => item.id === activeId) ?? jobs.at(-1) ?? null
  useEscape(device !== 'desktop', closeConceptDock)

  function away(item: ConceptJob) {
    return 'doc_id' in item.target ? item.target.doc_id !== docId : item.target.source_id !== sourceId
  }

  function goBack(item: ConceptJob) {
    if ('doc_id' in item.target) onOpenDoc(item.target.doc_id)
    else onOpenSource(item.target.source_id)
  }

  function insert(item: ConceptJob) {
    const picked = item.result?.concepts.filter((_, i) => item.checked[i]) ?? []
    if (!picked.length) return
    const same = 'doc_id' in item.target && item.target.doc_id === docId
    const committed = insertNote(outlineMarkdown(picked))
    if (committed) toast(same ? '已插入当前笔记，可一次撤销' : `已插入《${noteTitle || '当前笔记'}》`)
    else toast(docId ? '请先结束输入，内容已放进待插入条' : '请先打开一篇笔记，内容已放进待插入条')
  }

  async function review(item: ConceptJob) {
    const picked = item.result?.concepts.filter((_, i) => item.checked[i]) ?? []
    if (!picked.length || item.busyReview) return
    setConceptReview(item.id, { busyReview: true, error: undefined })
    try {
      await ai.review(item.target, picked)
      if (!conceptJob(item.id)) return
      setConceptReview(item.id, { busyReview: false, error: undefined })
      toast('已加入复习 · ' + picked.length + ' 个知识点')
      refreshSources()
      bump()
    } catch (error) {
      if (!conceptJob(item.id)) return
      setConceptReview(item.id, { busyReview: false, error: readerError(error) })
    }
  }

  const picked = job?.result?.concepts.filter((_, i) => job.checked[i]).length ?? 0
  const total = job?.checked.length ?? 0
  const allOn = total > 0 && job?.checked.every(Boolean)
  return (
    <aside className="concept-dock concept-panel" aria-label="提炼知识点">
      <header>
        <h2><Sparkles size={16} />提炼知识点</h2>
        <Button variant="ghost" size="sm" aria-label="关闭知识点" onClick={closeConceptDock}
          icon={device === 'desktop' ? <PanelRightClose size={16} /> : <X size={16} />} />
      </header>
      {jobs.length > 1 && <div className="concept-jobs" role="tablist" aria-label="提炼任务">
        {jobs.map((item) => <span className="concept-job" key={item.id}>
          <button type="button" role="tab" aria-selected={item.id === job?.id} title={item.title}
            onClick={() => selectConceptJob(item.id)}>
            {item.status === 'running' && <i className="concept-pulse" aria-hidden />}
            <span>{item.title}</span>
          </button>
          <button type="button" aria-label={`移除${item.title}`} onClick={() => removeConceptJob(item.id)}><X size={12} /></button>
        </span>)}
      </div>}
      {!job ? <p className="concept-hint">选择一篇笔记或资料后即可提炼。</p> : <>
        <p className="concept-source">
          <span>来源：<strong title={job.title}>《{job.title}》</strong></span>
          {away(job) && <Button size="sm" variant="ghost" onClick={() => goBack(job)}>
            {'doc_id' in job.target ? '回到原笔记' : '回到原资料'}
          </Button>}
        </p>
        {job.status === 'done' && !!job.result?.concepts.length && <div className="concept-select">
          <button type="button" onClick={() => setAllConceptChecks(job.id, !allOn)}>{allOn ? '取消全选' : '全选'}</button>
          <small>已选 {picked} / {total}</small>
        </div>}
        <div className="concept-body">
          {job.status === 'running' && <>
            <LatticeLoader status="working" label="正在提炼知识点" doneLabel="提炼完成" errorLabel="提炼失败"
              pattern="orbit" grid={3} shape="round" showTimer color="#1f8a70" cellSize={8} gap={3} />
            <p className="concept-hint">可自由切换笔记或滚动阅读，完成后自动展示</p>
          </>}
          {job.status === 'error' && <>
            <LatticeLoader status="error" label="正在提炼知识点" doneLabel="提炼完成" errorLabel="提炼失败"
              pattern="orbit" grid={3} shape="round" showTimer elapsed={job.elapsedSec} />
            <p role="alert">{conceptError(job.error)}</p>
            <Button onClick={() => retryConceptJob(job.id)}>重试</Button>
          </>}
          {job.status === 'done' && job.result && <>
            <LatticeLoader status="done" label="正在提炼知识点" doneLabel="提炼完成" errorLabel="提炼失败"
              pattern="orbit" grid={3} shape="round" showTimer elapsed={job.elapsedSec} />
            <small>{job.result.mode === 'model' ? 'AI 提炼 · 请核对原文' : '本地提取 · 仅使用一至三级标题'}</small>
            {!job.result.concepts.length ? <p>{job.result.mode === 'model'
              ? '这篇材料内容较少，暂未提炼出独立知识点。补充更多正文后再试即可。'
              : '没有可提取的标题。请添加 Markdown 标题，或配置 AI 后再试。'}</p> : <div className="concept-list">
                {job.result.concepts.map((card, i) => <label className="concept-card" key={targetKey(job.target) + i}>
                  <input type="checkbox" checked={!!job.checked[i]} disabled={job.busyReview}
                    onChange={() => toggleConceptCheck(job.id, i)} />
                  <strong>{card.title}</strong>
                  {card.summary !== card.title && <p>{card.summary}</p>}
                  {!!card.tags.length && <small>{card.tags.map((tag) => '#' + tag).join('  ')}</small>}
                </label>)}
              </div>}
            {!!job.error && <p role="alert">{conceptError(job.error)}</p>}
          </>}
        </div>
        {job.status === 'done' && !!job.result?.concepts.length && <footer>
          <div className="reader-tools">
            <Button variant="primary" disabled={job.busyReview || !picked} onClick={() => insert(job)}>插入笔记大纲</Button>
            <Button disabled={!picked} loading={job.busyReview} onClick={() => void review(job)}>加入复习</Button>
          </div>
        </footer>}
      </>}
    </aside>
  )
}
