import { useSyncExternalStore } from 'react'
import { ai, type ConceptTarget, type Extraction } from '../../api/v3_ai'
import { readerError } from './readerErrors'
import { onUserSwitch } from '../../state/userSwitch'
import { readSettingRaw } from '../../lib/settingsFlags'

export type ConceptJob = {
  id: string
  target: ConceptTarget
  title: string
  status: 'running' | 'done' | 'error'
  startedAt: number
  elapsedSec?: number
  result?: Extraction
  checked: boolean[]
  error?: string
  busyReview?: boolean
}

type Spec = {
  target: ConceptTarget
  title: string
  prepare?: () => Promise<boolean>
  onDone?: (job: ConceptJob) => void
}
type Stamp = { gen: number; run: number }
type Snap = { open: boolean; activeId: string | null; jobs: ConceptJob[] }

const MAX_JOBS = 8
let owner = ''
let generation = 0
let seq = 0
let open = false
let activeId: string | null = null
let jobs: ConceptJob[] = []
let snap: Snap = { open, activeId, jobs }
const listeners = new Set<() => void>()
const specs = new Map<string, Spec>()
const live = new Map<string, Stamp>()

export function targetKey(target: ConceptTarget) {
  return 'doc_id' in target ? 'doc:' + target.doc_id : 'src:' + target.source_id
}

function publish() {
  snap = { open, activeId, jobs }
  for (const fn of listeners) fn()
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function alive(id: string, stamp: Stamp) {
  const cur = live.get(id)
  return stamp.gen === generation && cur?.run === stamp.run && jobs.some((job) => job.id === id)
}

function remember(job: ConceptJob) {
  let next = [...jobs, job]
  while (next.length > MAX_JOBS) {
    const idle = next.findIndex((item) => item.status !== 'running')
    const removed = next.splice(idle === -1 ? 0 : idle, 1)[0]
    specs.delete(removed.id)
    live.delete(removed.id)
  }
  jobs = next
  if (activeId && !jobs.some((item) => item.id === activeId)) activeId = jobs.at(-1)?.id ?? null
}

function patch(id: string, partial: Partial<ConceptJob>) {
  const cur = jobs.find((job) => job.id === id)
  if (!cur) return null
  const next = { ...cur, ...partial }
  jobs = jobs.map((job) => (job.id === id ? next : job))
  publish()
  return next
}

async function execute(id: string, stamp: Stamp) {
  const spec = specs.get(id)
  if (!spec) return
  const started = jobs.find((job) => job.id === id)?.startedAt ?? Date.now()
  const elapsed = () => Math.max(0, Math.round((Date.now() - started) / 100) / 10)
  try {
    if (spec.prepare && !await spec.prepare()) {
      if (alive(id, stamp)) patch(id, { status: 'error', error: '笔记还未同步，请先保存。', elapsedSec: elapsed() })
      return
    }
    if (!alive(id, stamp)) return
    const rawLimit = Number(readSettingRaw(owner, 'conceptLimit', 20))
    const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.min(200, Math.round(rawLimit))) : 20
    const result = await ai.extract(spec.target, limit)
    if (!alive(id, stamp)) return
    const done = patch(id, {
      status: 'done',
      result,
      checked: result.concepts.map(() => true),
      error: undefined,
      busyReview: false,
      elapsedSec: elapsed(),
    })
    if (done) spec.onDone?.(done)
  } catch (error) {
    if (!alive(id, stamp)) return
    patch(id, { status: 'error', error: readerError(error), busyReview: false, elapsedSec: elapsed() })
  }
}

function launch(id: string) {
  const stamp = { gen: generation, run: ++seq }
  live.set(id, stamp)
  void execute(id, stamp)
}

/** 换号时作废在途请求。首次拿到 id 只绑定，不清空。 */
export function bindConceptUser(id: string) {
  const next = id.trim()
  if (!next || next === owner) return
  if (!owner) {
    owner = next
    return
  }
  generation += 1
  live.clear()
  specs.clear()
  jobs = []
  activeId = null
  open = false
  owner = next
  publish()
}

export function startConceptExtraction(spec: Spec) {
  const key = targetKey(spec.target)
  const running = jobs.find((job) => job.status === 'running' && targetKey(job.target) === key)
  if (running) {
    activeId = running.id
    open = true
    publish()
    return running.id
  }
  const id = 'c' + Date.now().toString(36) + (++seq).toString(36)
  const job: ConceptJob = {
    id,
    target: spec.target,
    title: spec.title.trim() || '未命名',
    status: 'running',
    startedAt: Date.now(),
    checked: [],
  }
  specs.set(id, spec)
  remember(job)
  activeId = id
  open = true
  publish()
  launch(id)
  return id
}

export function toggleConceptCheck(jobId: string, idx: number) {
  const job = jobs.find((item) => item.id === jobId)
  if (!job || job.busyReview || idx < 0 || idx >= job.checked.length) return
  patch(jobId, { checked: job.checked.map((on, n) => (n === idx ? !on : on)) })
}

export function setAllConceptChecks(jobId: string, on: boolean) {
  const job = jobs.find((item) => item.id === jobId)
  if (!job || job.busyReview || !job.checked.length) return
  patch(jobId, { checked: job.checked.map(() => on) })
}

export function selectConceptJob(jobId: string) {
  if (!jobs.some((job) => job.id === jobId)) return
  activeId = jobId
  open = true
  publish()
}

export function retryConceptJob(jobId: string) {
  const job = jobs.find((item) => item.id === jobId)
  if (!job || job.status !== 'error' || !specs.has(jobId)) return
  patch(jobId, {
    status: 'running', error: undefined, result: undefined, checked: [], busyReview: false,
    startedAt: Date.now(), elapsedSec: undefined,
  })
  activeId = jobId
  open = true
  publish()
  launch(jobId)
}

export function openConceptDock() {
  const nextId = activeId ?? jobs.at(-1)?.id ?? null
  if (open && nextId === activeId) return
  activeId = nextId
  open = true
  publish()
}

export function closeConceptDock() {
  if (!open) return
  open = false
  publish()
}

export function removeConceptJob(jobId: string) {
  if (!jobs.some((job) => job.id === jobId)) return
  jobs = jobs.filter((job) => job.id !== jobId)
  specs.delete(jobId)
  live.delete(jobId)
  if (activeId === jobId) activeId = jobs.at(-1)?.id ?? null
  if (!jobs.length) open = false
  publish()
}

export function setConceptReview(jobId: string, partial: { busyReview?: boolean; error?: string }) {
  if (!jobs.some((job) => job.id === jobId && job.status === 'done')) return
  patch(jobId, partial)
}

export function conceptJob(jobId: string) {
  return jobs.find((job) => job.id === jobId)
}

export function useConceptStore() {
  return useSyncExternalStore(subscribe, () => snap, () => snap)
}

onUserSwitch(bindConceptUser)
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== 'lumina_bearer_token') return
    const token = event.newValue?.trim() ?? ''
    bindConceptUser(token ? 'token:' + token.slice(-16) : 'signed-out')
  })
}
