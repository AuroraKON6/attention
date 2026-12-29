import { ApiError } from '../../api/http'
import {
  KIND_LABEL, type ConfigPatch, type GenerateBody, type JobRequest, type OutlinePatch, type StudioArtifact,
  type StudioKind, type Work,
} from '../../api/v3_studio'
import {
  abortError, catalog, emptyMeta, flight, FORMULA, panels, probe, publishFlight, rows, SUM, voiced, wait, waitGate, workMeta,
} from './mockStudioData'

export const STYLES = { guide: '学习指南', cheatsheet: '考前速查', traps: '易错点清单', outline: '复习提纲' }

export function build(kind: StudioKind, title: string, style: keyof typeof STYLES, images: boolean, id: string): unknown {
  const note = '先通读，再复述，最后拆成只讲一件事的卡片。'
  if (kind === 'report') {
    return {
      style,
      markdown: [
        '## ' + STYLES[style], '', '### 1. 归一化', '', '把一组分数变成概率：' + FORMULA, '',
        '合上资料试着默写分母。温度升高时分布变平，降低时更集中在最大的一项。', '', SUM, '',
        '### 2. 三步笔记', '', note, '', '- 通读时只划重点', '- 复述用自己的话', '- 每张卡片只留一个问题', '',
        '> 证据不足时直接写「原文没说」，不要补情节。',
      ].join('\n'),
    }
  }
  if (kind === 'flashcards') {
    return {
      cards: [
        { front: 'softmax 在做什么？', back: '把分数变成和为 1 的概率。\n\n' + FORMULA, tag: '归一化' },
        { front: '温度升高时分布怎么变？', back: '分布变平，最大项不再那么突出。', tag: '温度' },
        { front: '通读时要不要马上记？', back: '不要。先划重点，合上书再复述。', tag: '方法' },
        { front: '一张卡片应该装几件事？', back: '一件。能用一句话复述的那一件。', tag: '卡片' },
        { front: '超时能不能当成请求失败？', back: '不能。超时只说明还没有收到回复。', tag: '易错' },
        { front: '前 n 个正整数的和？', back: SUM, tag: '求和' },
      ],
    }
  }
  if (kind === 'quiz') {
    return {
      questions: [
        { id: 'q1', type: 'single', question: 'softmax 的作用是什么？', options: ['把分数变成概率分布', '把向量按大小排序', '只保留正数', '计算梯度符号'], answer_index: 0, explanation: '它做归一化：' + FORMULA + ' 排序不会让各项和为 1。', trap_tag: '归一化' },
        { id: 'q2', type: 'single', question: '温度升高时，分布通常会？', options: ['变得更尖', '变得更平', '变成零', '与温度无关'], answer_index: 1, explanation: '高温让各项更接近，低温把质量集中到最大项。', trap_tag: '温度' },
        { id: 'q3', type: 'judge', question: '通读的时候就应该把每句都抄进笔记。', options: ['对', '错'], answer_index: 1, explanation: '通读只划重点，复述才用自己的话写下来。', trap_tag: '方法' },
        { id: 'q4', type: 'single', question: '一张好卡片最合适的容量是？', options: ['一整章', '一件可复述的事', '所有公式', '目录本身'], answer_index: 1, explanation: '一张卡只讲一件事，复习时才知道自己卡在哪。', trap_tag: '卡片' },
        { id: 'q5', type: 'judge', question: '网络超时足以证明上一次请求失败了。', options: ['对', '错'], answer_index: 1, explanation: '超时只代表没有收到回复，第一次提交可能已经成功。', trap_tag: '超时' },
        { id: 'q6', type: 'single', question: '前 n 个正整数之和是？', options: ['n^2', 'n(n+1)/2', '2n', 'n!'], answer_index: 1, explanation: '这是等差数列求和：' + SUM, trap_tag: '公式' },
      ],
    }
  }
  if (kind === 'mindmap') {
    const leaf = (id: string, label: string, noteText: string) => ({ id, label, note: noteText, children: [] })
    return {
      root: {
        id: 'root', label: '把资料讲成一张图', note,
        children: [
          { id: 'b1', label: '归一化', note: '分数先变成比例。', children: [leaf('n1', 'softmax', FORMULA), leaf('n2', '温度', '高温更平，低温更尖。')] },
          { id: 'b2', label: '笔记三步', note, children: [leaf('n3', '通读', '只划重点。'), leaf('n4', '复述', '合上书用自己的话。')] },
          { id: 'b3', label: '易错', note: '先核对原文再下结论。', children: [leaf('n5', '超时', '没收到回复不等于失败。'), leaf('n6', '卡片', '一张只留一件事。')] },
        ],
      },
    }
  }
  if (kind === 'infographic') {
    return {
      headline: '一页看懂这次阅读',
      subtitle: '归一化、三步笔记，和一张不能再塞的卡片。',
      theme: 'forest',
      stats: [{ label: '步骤', value: '3' }, { label: '卡片', value: '1 件事' }, { label: '公式', value: 'softmax' }],
      sections: [
        { title: '先通读', icon: '1', points: ['只划重点，不急着抄。'] },
        { title: '再复述', icon: '2', points: ['合上书，用自己的话说。'] },
        { title: '后做卡', icon: '3', points: ['每张卡只留一个问题。'] },
        { title: '公式', icon: '∑', points: [FORMULA, '各项和为 1，才是概率。'] },
      ],
      takeaway: '能复述，才算读过。公式也一样：' + FORMULA,
    }
  }
  if (kind === 'comic') {
    const script = [
      ['线索', '小禾在书桌前打开笔记', '小禾', '这一格是填空。分数要变成什么？'],
      ['追问', '小林凑近看那一行公式', '小林', '会不会只是从大到小排个序？'],
      ['查证', '两人把原文并排摊开', '小禾', '不对。原文写的是和为 1 的概率。'],
      ['复述', '小禾合上书讲给小林听', '小林', '那我记住：先归一化，再比较。'],
    ]
    return {
      title: '四格：分数为什么要归一',
      characters: ['小林', '小禾'],
      panels: script.map(([caption, scene, speaker, line], index) => {
        const asset = images && index % 2 === 0 ? 'stua_' + id.slice(-4) + index : ''
        if (asset) panels.set(asset, index)
        return {
          index, caption, scene_desc: scene + '。主题是把分数变成概率。',
          dialogue: [{ speaker, line }],
          image_url: asset ? '/v3/studio/assets/' + asset : null,
          asset_id: asset || null,
        }
      }),
    }
  }
  const steps = ['提出问题', '阅读原文', '寻找依据', '对照细节', '遮住答案', '复述要点']
  const slides = steps.map((step, i) => ({
    title: step,
    bullets: [i === 2 ? FORMULA : note, i === 5 ? SUM : '《' + title.split(' · ')[0] + '》'],
    visual_note: i === 2 ? '把分母高亮，强调各项相加为 1。' : '画面只留这一步的关键词。',
    speaker_note: i === 4 ? '停两秒，让听众自己补全，再揭晓。' : '用一句话讲完这一步，再指回原文。',
  }))
  let elapsed = 0
  const scenes = steps.map((step, i) => {
    const narration = i === 2 ? '看这一行。' + ' softmax 把分数变成概率，分母是所有指数项之和。' : '这一步只做一件事：' + step + '。' + note
    const end = elapsed + 2
    const scene = { index: i, title: step, visual_points: slides[i].bullets, narration, start_sec: elapsed, end_sec: end, accent: (['forest', 'amber', 'indigo'] as const)[i % 3] }
    elapsed = end
    return scene
  })
  if (kind === 'slides') return { subtitle: '六页把原文走完', slides }
  const summary = '两位把原文走了一遍：先归一化，再复述。'
  if (kind === 'audio') {
    voiced.add(id)
    return {
      summary, has_audio: true, audio_url: '/v3/studio/artifacts/' + id + '/media', duration_est_sec: 12,
      dialogue: [
        { speaker: '小林', text: '今天读的是如何把一份资料讲清楚。你先听到哪一句？' },
        { speaker: '小禾', text: '先别记。通读的时候只划重点。' },
        { speaker: '小林', text: '那公式呢？softmax 是在排序吗？' },
        { speaker: '小禾', text: '不是。它把分数变成概率，各项加起来是 1。' },
        { speaker: '小林', text: '所以比较的是比例，不是原始分数。' },
        { speaker: '小禾', text: '最后合上书，用自己的话讲一遍。讲不出的地方，才是下一张卡片。' },
      ],
    }
  }
  voiced.add(id)
  return { summary, has_audio: true, audio_url: '/v3/studio/artifacts/' + id + '/media', scenes }
}

function summarize(content: unknown) {
  const c = content as { summary?: string; subtitle?: string; markdown?: string; headline?: string; title?: string }
  const text = c.summary || c.subtitle || c.headline || c.title || (c.markdown ? c.markdown.replace(/[#>*$]/g, ' ') : '已根据来源生成')
  return text.replace(/\s+/g, ' ').trim().slice(0, 200)
}

export async function mockCreate(body: GenerateBody, signal?: AbortSignal): Promise<StudioArtifact> {
  flight.inflight += 1
  flight.max = Math.max(flight.max, flight.inflight)
  flight.order.push(body.studio_kind)
  publishFlight()
  try {
    if (signal?.aborted) throw abortError()
    const gate = probe().__studioBlock
    if (gate) await waitGate(gate, signal)
    const hooks = probe()
    if ((hooks.__studioFail ?? 0) > 0) {
      hooks.__studioFail = (hooks.__studioFail ?? 0) - 1
      throw new ApiError(502, 'upstream_failed')
    }
    const hold = typeof hooks.__studioHold === 'number' ? hooks.__studioHold : 60
    await wait(hold, signal)
    const id = 'stu_' + Math.random().toString(36).slice(2, 10)
    const first = catalog.find((s) => s.ref === body.source_refs[0])
    const title = (body.title || `${first?.title ?? '学习资料'} · ${KIND_LABEL[body.studio_kind]}`).slice(0, 120)
    const style = body.options?.report_style ?? 'guide'
    const images = body.options?.use_image_model !== false
    const content = build(body.studio_kind, title, style, images, id)
    const instruction = body.instruction?.trim()
    const summary = ((instruction ? `已按「${instruction.slice(0, 24)}」整理。` : '') + summarize(content)).slice(0, 200)
    const artifact: StudioArtifact = {
      id, studio_kind: body.studio_kind, title, mode: 'local', source_count: body.source_refs.length,
      source_refs: body.source_refs, created_at: new Date().toISOString(), summary, content,
    }
    rows.set(id, artifact)
    workMeta.set(id, emptyMeta({ status: 'ready', updated_at: artifact.created_at, config_json: body.options ?? null }))
    return artifact
  } finally {
    flight.inflight -= 1
    publishFlight()
  }
}

export function workOf(id: string): Work {
  const row = rows.get(id)
  if (!row) throw new ApiError(404, 'artifact_not_found')
  const meta = workMeta.get(id) ?? emptyMeta({ status: 'ready', updated_at: row.created_at })
  return {
    ...row, source_refs: row.source_refs ?? [], content: row.content,
    schema_version: 2, status: meta.status, rev: meta.rev, updated_at: meta.updated_at,
    estimated_calls: meta.estimated_calls, actual_calls: meta.actual_calls, error: meta.error,
    config_json: meta.config_json, outline_json: meta.outline_json,
    content_rev: meta.content_rev, progress_json: meta.progress_json,
    enrollments: meta.enrollments, note_save: meta.note_save,
  }
}

export async function mockList() {
  const items = [...rows.values()]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map(({ content: _content, source_refs: _refs, ...rest }) => {
      const meta = workMeta.get(rest.id)
      return meta ? {
        ...rest, schema_version: 2, status: meta.status, rev: meta.rev, updated_at: meta.updated_at,
        estimated_calls: meta.estimated_calls, actual_calls: meta.actual_calls, error: meta.error,
      } : rest
    })
  return { items }
}

export async function mockWork(id: string): Promise<Work> { return workOf(id) }

function titleOf(body: JobRequest) {
  const first = catalog.find((s) => body.source_refs?.includes(s.ref))
  return (body.title || `${first?.title ?? '学习资料'} · ${KIND_LABEL[body.studio_kind]}`).slice(0, 120)
}

function outlineOf(kind: StudioKind, title: string, options: unknown) {
  const opt = (options && typeof options === 'object' ? options : {}) as Record<string, unknown>
  if (kind === 'video') {
    return {
      summary: `${title} 的说明视频大纲`,
      scenes: ['开场问题', '核心概念', '步骤拆解', '易错点', '总结复述'].map((name, i) => ({
        id: 's' + (i + 1), title: name, visual_points: [`围绕${name}的关键画面`, `${title} 要点 ${i + 1}`],
        narration: `第 ${i + 1} 镜讲解${name}，并带回原文依据。`,
      })),
    }
  }
  const count = Math.max(3, Math.min(20, Math.round(Number(opt.page_count) || 6)))
  const names = ['封面与主题', '背景与问题', '核心概念一', '核心概念二', '对比与边界', '实例拆解', '流程与步骤', '指标与数据', '常见误区', '实践建议', '延伸阅读', '要点回顾']
  const layouts = ['cover', 'agenda', 'text_image', 'comparison', 'metrics', 'process', 'text_image', 'metrics', 'comparison', 'process', 'text_image', 'summary']
  return {
    subtitle: `${title} 大纲`,
    slides: Array.from({ length: count }, (_, i) => ({
      id: 'sl' + (i + 1), title: i === 0 ? title : names[i % names.length] + (i >= names.length ? ` ${i + 1}` : ''),
      bullets: [`${title} 的要点 ${i + 1}：先给结论再展开依据。`, '用自己的话复述这一步，并核对原文。'],
      layout: layouts[i % layouts.length], visual_prompt: `illustrate ${title} part ${i + 1}`,
      speaker_note: `第 ${i + 1} 页备注：先停顿，再指向原文出处。`,
    })),
  }
}

export async function mockJob(body: JobRequest, signal?: AbortSignal): Promise<Work> {
  const mode = body.mode ?? 'generate'
  if (signal?.aborted) throw abortError()
  if (mode === 'generate') {
    const opt = (body.options && typeof body.options === 'object' ? body.options : {}) as Record<string, unknown>
    const styleMap: Record<string, 'guide' | 'cheatsheet' | 'traps' | 'outline'> = {
      guide: 'guide', cheatsheet: 'cheatsheet', traps: 'traps', outline: 'outline', technical_spec: 'guide',
      runbook: 'cheatsheet', blog: 'guide', concept: 'cheatsheet', problem_solving: 'traps', brief: 'outline',
      learning_overview: 'guide', custom: 'guide',
    }
    const art = await mockCreate({
      studio_kind: body.studio_kind, source_refs: body.source_refs ?? [],
      title: body.title ?? undefined, instruction: body.instruction ?? undefined,
      options: { report_style: styleMap[String(opt.template ?? '')] ?? 'guide', use_image_model: opt.use_image_model !== false },
    }, signal)
    return workOf(art.id)
  }
  const id = 'stu_' + Math.random().toString(36).slice(2, 10)
  const title = titleOf(body)
  const now = new Date().toISOString()
  const outline = mode === 'outline' ? outlineOf(body.studio_kind, title, body.options) : null
  rows.set(id, {
    id, studio_kind: body.studio_kind, title, mode: 'local', source_count: (body.source_refs ?? []).length,
    source_refs: body.source_refs ?? [], created_at: now, summary: mode === 'draft' ? '草稿' : '大纲待审', content: null,
  })
  workMeta.set(id, emptyMeta({
    status: mode === 'draft' ? 'draft' : 'outline_ready', updated_at: now,
    config_json: body.options ?? null, outline_json: outline, actual_calls: 0,
  }))
  return workOf(id)
}

function draftMeta(id: string) {
  const row = rows.get(id)
  if (!row) throw new ApiError(404, 'artifact_not_found')
  const meta = workMeta.get(id)
  if (!meta || meta.status !== 'draft') throw new ApiError(409, 'invalid_state')
  return { row, meta }
}

export async function mockPatchConfig(id: string, body: ConfigPatch): Promise<Work> {
  const { row, meta } = draftMeta(id)
  if (body.base_rev !== meta.rev) throw new ApiError(409, 'revision_conflict', { detail: 'revision_conflict', current_rev: meta.rev })
  const next = {
    ...row, title: body.title ?? row.title, source_refs: body.source_refs ?? row.source_refs,
    source_count: (body.source_refs ?? row.source_refs ?? []).length,
  }
  rows.set(id, next)
  workMeta.set(id, {
    ...meta, rev: meta.rev + 1, updated_at: new Date().toISOString(),
    config_json: body.options !== undefined ? body.options : meta.config_json,
  })
  return workOf(id)
}

export async function mockPatchOutline(id: string, body: OutlinePatch): Promise<Work> {
  const row = rows.get(id), meta = workMeta.get(id)
  if (!row || !meta) throw new ApiError(404, 'artifact_not_found')
  if (meta.status !== 'outline_ready') throw new ApiError(409, 'invalid_state')
  if (body.base_rev !== meta.rev) throw new ApiError(409, 'revision_conflict', { detail: 'revision_conflict', current_rev: meta.rev })
  workMeta.set(id, { ...meta, outline_json: body.outline, rev: meta.rev + 1, updated_at: new Date().toISOString() })
  return workOf(id)
}

export async function mockRender(id: string, body: { base_rev: number }): Promise<Work> {
  const row = rows.get(id), meta = workMeta.get(id)
  if (!row || !meta) throw new ApiError(404, 'artifact_not_found')
  if (meta.status !== 'draft' && meta.status !== 'outline_ready') throw new ApiError(409, 'invalid_state')
  if (body.base_rev !== meta.rev) throw new ApiError(409, 'revision_conflict', { detail: 'revision_conflict', current_rev: meta.rev })
  const outline = meta.outline_json as { subtitle?: string; slides?: unknown[]; summary?: string; scenes?: unknown[] } | null
  let content: unknown
  if (row.studio_kind === 'slides' && outline?.slides) content = { subtitle: outline.subtitle ?? '', slides: outline.slides }
  else if (row.studio_kind === 'video' && outline?.scenes) content = {
    summary: outline.summary ?? '', has_audio: false,
    scenes: outline.scenes.map((scene, i) => ({ ...(scene as object), index: i, start_sec: i * 4, end_sec: i * 4 + 4, accent: ['forest', 'amber', 'indigo'][i % 3] })),
  }
  else if (row.studio_kind === 'slides') content = { subtitle: '演示文稿', slides: [{ title: row.title, bullets: ['要点一', '要点二'], layout: 'cover', speaker_note: '开场备注' }] }
  else if (row.studio_kind === 'video') content = { summary: row.title, has_audio: false, scenes: [{ index: 0, title: '开场', visual_points: ['主题画面'], narration: '开场讲解', start_sec: 0, end_sec: 4, accent: 'forest' }] }
  else content = build(row.studio_kind, row.title, 'guide', true, id)
  rows.set(id, { ...row, content, summary: '已完成' })
  workMeta.set(id, { ...meta, status: 'ready', rev: meta.rev + 1, content_rev: meta.content_rev + 1, updated_at: new Date().toISOString(), actual_calls: meta.estimated_calls })
  return workOf(id)
}
