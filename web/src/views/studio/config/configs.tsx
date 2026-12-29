import type { StudioKind, StudioSource } from '../../../api/v3_studio'
import {
  FormatCards, NumberField, OptionSelect, SourceField, StyleCarousel, SuggestionChips, SwitchRow, ThemeCards,
} from './Controls'
import {
  COMIC_STYLES, LANGUAGES, REPORT_COMMON, REPORT_INTERACTIVE, REPORT_MORE, REPORT_TEMPLATES,
  clampInt, countFor, defaultOptions, type Difficulty, type StudioOptions, type StudioOptionsMap,
} from './options'

export type ConfigFieldsProps = {
  kind: StudioKind
  options: StudioOptions
  onOptions: (next: StudioOptions) => void
  instruction: string
  onInstruction: (next: string) => void
  sources: StudioSource[]
  picked: Set<string>
  onPicked: (next: Set<string>) => void
  sourcesLoading: boolean
  sourcesError: string | null
}

const DIFFICULTIES = [
  { id: 'easy', label: '简单' }, { id: 'medium', label: '中等（默认）' }, { id: 'hard', label: '困难' },
] as const
const INCLUDES = [{ id: 'no', label: '不包含（默认）' }, { id: 'yes', label: '包含图片' }] as const
const LANG_OPTIONS = LANGUAGES.map((l) => ({ id: l.id, label: l.label }))

function useFields<K extends StudioKind>(_kind: K, props: ConfigFieldsProps) {
  const value = props.options as unknown as StudioOptionsMap[K]
  const patch = (part: Partial<StudioOptionsMap[K]>) => props.onOptions({ ...value, ...part } as unknown as StudioOptions)
  return { value, patch, props }
}

function SourceRow(props: ConfigFieldsProps) {
  return (
    <div className="sc-row">
      <SourceField
        items={props.sources}
        loading={props.sourcesLoading}
        picked={props.picked}
        onChange={props.onPicked}
        error={props.sourcesError}
      />
    </div>
  )
}

function PromptBox({ label, value, onChange, placeholder, chips, chipSources }: {
  label: string
  value: string
  onChange: (text: string) => void
  placeholder?: string
  chips?: string
  chipSources?: StudioSource[]
}) {
  return (
    <div className="sc-prompt">
      <label className="sc-field">
        <span className="sc-field-label">{label}<small>{value.length}/500</small></span>
        <textarea
          aria-label={label}
          rows={4}
          maxLength={500}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
      </label>
      {chips && chipSources && (
        <SuggestionChips kind={chips} sources={chipSources} onPick={onChange} label={`${label}推荐芯片`} />
      )}
    </div>
  )
}

const AUDIO_PLACEHOLDER = '· 专注于特定来源（“仅介绍关于这篇文章的部分”）\n· 专注于特定主题（“仅讨论主要概念”）\n· 针对特定受众（“向刚入门的人解释”）'

function AudioFields(props: ConfigFieldsProps) {
  const { value: o, patch, props: p } = useFields('audio', props)
  return (
    <>
      <FormatCards
        label="格式"
        value={o.format}
        onChange={(id) => patch({ format: id as StudioOptionsMap['audio']['format'] })}
        options={[
          { id: 'deep', title: '深入探究', desc: '两位主持人之间生动有趣的对话，旨在解读和关联来源中的主题。' },
          { id: 'summary', title: '摘要', desc: '简短概要，旨在帮助您快速了解来源的核心思想。' },
          { id: 'immersive', title: '沉浸式', badge: 'Beta', desc: '提供丰富的音频体验，结合音乐与背景，生动呈现来源内容。' },
        ]}
      />
      <div className="sc-row three">
        <OptionSelect label="选择语言" value={o.language} options={LANG_OPTIONS} onChange={(language) => patch({ language })} />
        <OptionSelect
          label="时长"
          value={o.duration}
          onChange={(duration) => patch({ duration })}
          options={[
            { id: 'short', label: '简短' }, { id: 'default', label: '默认' }, { id: 'long', label: '详细' },
          ]}
        />
        <SourceField items={p.sources} loading={p.sourcesLoading} picked={p.picked} onChange={p.onPicked} error={p.sourcesError} />
      </div>
      <PromptBox
        label="AI 主持人在本集节目中应着重于哪些方面？"
        value={p.instruction}
        onChange={p.onInstruction}
        placeholder={AUDIO_PLACEHOLDER}
        chips="audio"
        chipSources={[...p.sources.filter((s) => p.picked.has(s.ref)), ...p.sources].slice(0, 3)}
      />
    </>
  )
}

function SlidesFields(props: ConfigFieldsProps) {
  const { value: o, patch, props: p } = useFields('slides', props)
  return (
    <>
      <FormatCards
        label="格式"
        value={o.format}
        onChange={(id) => patch({ format: id as StudioOptionsMap['slides']['format'] })}
        options={[
          { id: 'detailed', title: '详细演示文稿', desc: '一整套包含全文和详情的演示文稿，非常适合通过邮件发送或单独阅读。' },
          { id: 'presentation', title: '演示用幻灯片', desc: '简洁直观的幻灯片，附带要介绍的重点，为您的演讲提供全程支持。' },
        ]}
      />
      <FormatCards
        label="视觉模式"
        value={o.visual_mode}
        onChange={(id) => patch({ visual_mode: id as StudioOptionsMap['slides']['visual_mode'] })}
        options={[
          { id: 'editorial', title: '商业可编辑图文', desc: '原生可编辑版式与真实配图，导出 PPTX 后仍可改字改形状。' },
          { id: 'illustrated', title: '整页 AI 视觉绘本', desc: '每页整幅 16:9 AI 画面，保留可访问标题与演讲备注。' },
        ]}
      />
      <ThemeCards label="配色主题" value={o.theme} onChange={(id) => patch({ theme: id as StudioOptionsMap['slides']['theme'] })} />
      <div className="sc-row three">
        <OptionSelect label="选择语言" value={o.language} options={LANG_OPTIONS} onChange={(language) => patch({ language })} />
        <NumberField
          label="页数" value={o.page_count} min={3} max={20} suffix="页"
          onChange={(page_count) => patch({ page_count: clampInt(page_count ?? 8, 3, 20, 8) })}
        />
        <NumberField
          label="时长" value={o.duration_minutes} min={3} max={60} suffix="分钟" allowEmpty placeholder="默认"
          onChange={(mins) => patch({ duration_minutes: mins == null ? null : clampInt(mins, 3, 60, 10) })}
        />
      </div>
      <SourceRow {...p} />
      <PromptBox
        label="请描述您要创建的演示文稿"
        value={p.instruction}
        onChange={p.onInstruction}
        placeholder={'添加一份概略提纲，或指定受众、风格和重点：“为新手用户创建一套演示文稿，采用大胆活泼的风格，注重分步说明。”'}
      />
      <div className="sc-switch-pair">
        <SwitchRow
          label="检查幻灯片大纲"
          desc="在创建之前先预览并修改大纲，草稿准备就绪后会显示在 Studio 中。"
          checked={o.review_outline}
          onChange={(review_outline) => patch({ review_outline })}
        />
        <SwitchRow
          label="使用 AI 配图"
          desc="需要图像能力；未配置或失败时自动切换为结构化视觉。"
          checked={o.use_image_model}
          onChange={(use_image_model) => patch({ use_image_model })}
        />
      </div>
    </>
  )
}

function VideoFields(props: ConfigFieldsProps) {
  const { value: o, patch, props: p } = useFields('video', props)
  return (
    <>
      <FormatCards
        label="格式"
        value={o.format}
        onChange={(id) => patch({ format: id as StudioOptionsMap['video']['format'] })}
        options={[
          { id: 'brief', title: '简洁版', badge: '新功能', desc: '一份简短概览，可帮助您快速掌握来源的核心思想。' },
          { id: 'explainer', title: '说明视频', desc: '一份结构清晰、内容详尽的概览，可将来源中的各个要点串联起来。' },
        ]}
      />
      {o.format === 'explainer' && (
        <StyleCarousel
          label="选择视觉风格"
          kind="video"
          value={o.visual_style}
          onChange={(id) => patch({ visual_style: id as StudioOptionsMap['video']['visual_style'] })}
        />
      )}
      <div className="sc-row three">
        <OptionSelect label="选择语言" value={o.language} options={LANG_OPTIONS} onChange={(language) => patch({ language })} />
        <SourceField items={p.sources} loading={p.sourcesLoading} picked={p.picked} onChange={p.onPicked} error={p.sourcesError} />
      </div>
      <div className="sc-prompt">
        <span className="sc-field-label">视频应侧重于哪些方面？</span>
        <SuggestionChips kind="video" sources={p.sources.filter((s) => p.picked.has(s.ref))} onPick={p.onInstruction} label="视频侧重推荐芯片" />
        <label className="sc-field">
          <span className="sc-field-label">自定义主题<small>{p.instruction.length}/500</small></span>
          <textarea
            aria-label="自定义主题"
            rows={3}
            maxLength={500}
            value={p.instruction}
            placeholder="描述您自己的主题"
            onChange={(e) => p.onInstruction(e.target.value)}
          />
        </label>
      </div>
      <SwitchRow
        label="检查制作者备注"
        desc="在创建视频之前，请先预览并修改制作者备注。草稿备注将在几分钟后准备就绪并显示在 Studio 中。"
        checked={o.review_notes}
        onChange={(review_notes) => patch({ review_notes })}
      />
    </>
  )
}

function MindmapFields(props: ConfigFieldsProps) {
  const { value: o, patch, props: p } = useFields('mindmap', props)
  return (
    <>
      <div className="sc-row three">
        <OptionSelect label="选择语言" value={o.language} options={LANG_OPTIONS} onChange={(language) => patch({ language })} />
        <SourceField items={p.sources} loading={p.sourcesLoading} picked={p.picked} onChange={p.onPicked} error={p.sourcesError} />
      </div>
      <PromptBox
        label="主题应该是什么？"
        value={p.instruction}
        onChange={p.onInstruction}
        placeholder={'示例提示\n· 思维导图必须仅聚焦于一个特定来源（例如“一篇介绍某主题的文章”）\n· 思维导图必须仅围绕重要的核心概念展开\n· 创建一份思维导图，帮助我学习第一次世界大战的起因'}
      />
    </>
  )
}

function TemplateCards({ value, onChange, templates }: {
  value: string
  onChange: (id: string) => void
  templates: string[]
}) {
  return (
    <div className="sc-template-cards" role="group" aria-label="模板">
      {templates.map((id) => {
        const t = REPORT_TEMPLATES.find((item) => item.id === id)!
        const on = value === id
        return (
          <button
            key={id}
            type="button"
            className={`sc-template-card${on ? ' is-on' : ''}`}
            aria-pressed={on}
            aria-label={t.label}
            onClick={() => onChange(id)}
          >
            <span className="sc-template-icon" aria-hidden>{t.icon}</span>
            <span className="sc-template-copy">
              <strong>{t.label}</strong>
              <small>{t.desc}</small>
            </span>
            {on && <span className="sc-template-check" aria-hidden>✓</span>}
          </button>
        )
      })}
    </div>
  )
}

function ReportFields(props: ConfigFieldsProps) {
  const { value: o, patch, props: p } = useFields('report', props)
  function setFormat(format: StudioOptionsMap['report']['format']) {
    if (format === 'interactive') {
      patch({ format, template: REPORT_INTERACTIVE.includes(o.template as never) ? o.template : 'learning_overview' })
    } else {
      patch({ format, template: o.template === 'learning_overview' ? 'guide' : o.template })
    }
  }
  return (
    <>
      <FormatCards
        label="格式"
        value={o.format}
        onChange={(id) => setFormat(id as StudioOptionsMap['report']['format'])}
        options={[
          { id: 'interactive', title: '互动式', badge: '新功能', desc: '包含嵌入式 Studio 内容的互动式报告。' },
          { id: 'document', title: '文档', desc: '结构化纯文本文档。' },
        ]}
      />
      <div className="sc-field">
        <span className="sc-field-label">模板</span>
        {o.format === 'interactive' ? (
          <TemplateCards value={o.template} onChange={(template) => patch({ template: template as StudioOptionsMap['report']['template'] })} templates={REPORT_INTERACTIVE} />
        ) : (
          <>
            <span className="sc-sub-label">常用模板</span>
            <TemplateCards value={o.template} onChange={(template) => patch({ template: template as StudioOptionsMap['report']['template'] })} templates={REPORT_COMMON} />
            <span className="sc-sub-label">更多模板</span>
            <TemplateCards value={o.template} onChange={(template) => patch({ template: template as StudioOptionsMap['report']['template'] })} templates={REPORT_MORE} />
          </>
        )}
      </div>
      <div className="sc-row three">
        <OptionSelect label="选择语言" value={o.language} options={LANG_OPTIONS} onChange={(language) => patch({ language })} />
        <SourceField items={p.sources} loading={p.sourcesLoading} picked={p.picked} onChange={p.onPicked} error={p.sourcesError} />
      </div>
      <PromptBox
        label="自定义说明"
        value={p.instruction}
        onChange={p.onInstruction}
        placeholder="描述想强调的重点、受众或结构；不填则按模板组织来源。"
      />
    </>
  )
}

function FlashcardsFields(props: ConfigFieldsProps) {
  const { value: o, patch, props: p } = useFields('flashcards', props)
  return (
    <>
      <div className="sc-row four">
        <OptionSelect
          label="卡片数量" value={o.count} onChange={(count) => patch({ count })}
          options={[
            { id: 'less', label: `较少（${countFor('flashcards', 'less')} 张）` },
            { id: 'standard', label: `标准（默认 ${countFor('flashcards', 'standard')} 张）` },
            { id: 'more', label: `较多（${countFor('flashcards', 'more')} 张）` },
          ]}
        />
        <OptionSelect label="难度等级" value={o.difficulty} options={DIFFICULTIES} onChange={(difficulty) => patch({ difficulty: difficulty as Difficulty })} />
        <OptionSelect
          label="包含图片" value={o.include_images ? 'yes' : 'no'}
          options={INCLUDES}
          onChange={(v) => patch({ include_images: v === 'yes' })}
        />
        <OptionSelect label="选择语言" value={o.language} options={LANG_OPTIONS} onChange={(language) => patch({ language })} />
      </div>
      <SourceRow {...p} />
      <PromptBox
        label="主题应该是什么？"
        value={p.instruction}
        onChange={p.onInstruction}
        placeholder="例如：围绕核心概念与易错点制作抽认卡。"
        chips="flashcards"
        chipSources={p.sources.filter((s) => p.picked.has(s.ref))}
      />
    </>
  )
}

const QUESTION_TYPES = [
  { id: 'single', label: '单选题' }, { id: 'multiple', label: '多选题' },
  { id: 'fill', label: '填空题' }, { id: 'short', label: '简答题' },
] as const

function QuizFields(props: ConfigFieldsProps) {
  const { value: o, patch, props: p } = useFields('quiz', props)
  function toggleType(id: string) {
    const type = id as StudioOptionsMap['quiz']['question_types'][number]
    const has = o.question_types.includes(type)
    if (has && o.question_types.length <= 1) return
    patch({ question_types: has ? o.question_types.filter((t) => t !== type) : [...o.question_types, type] })
  }
  return (
    <>
      <div className="sc-row four">
        <OptionSelect
          label="问题数量" value={o.count} onChange={(count) => patch({ count })}
          options={[
            { id: 'less', label: `较少（${countFor('quiz', 'less')} 题）` },
            { id: 'standard', label: `标准（默认 ${countFor('quiz', 'standard')} 题）` },
            { id: 'more', label: `较多（${countFor('quiz', 'more')} 题）` },
          ]}
        />
        <OptionSelect label="难度等级" value={o.difficulty} options={DIFFICULTIES} onChange={(difficulty) => patch({ difficulty: difficulty as Difficulty })} />
        <OptionSelect
          label="包含图片" value={o.include_images ? 'yes' : 'no'}
          options={INCLUDES}
          onChange={(v) => patch({ include_images: v === 'yes' })}
        />
        <OptionSelect label="选择语言" value={o.language} options={LANG_OPTIONS} onChange={(language) => patch({ language })} />
      </div>
      <div className="sc-field">
        <span className="sc-field-label">问题类型<em className="sc-badge">新功能</em><small>可多选，至少保留 1 项</small></span>
        <div className="sc-toggle-chips" role="group" aria-label="问题类型">
          {QUESTION_TYPES.map((q) => {
            const on = o.question_types.includes(q.id)
            return (
              <button
                key={q.id}
                type="button"
                className={`sc-toggle-chip${on ? ' is-on' : ''}`}
                aria-pressed={on}
                onClick={() => toggleType(q.id)}
              >
                <i aria-hidden>{on && '✓'}</i>{q.label}
              </button>
            )
          })}
        </div>
      </div>
      <SourceRow {...p} />
      <PromptBox
        label="主题应该是什么？"
        value={p.instruction}
        onChange={p.onInstruction}
        placeholder="例如：围绕核心概念、常见误区与计算步骤出题。"
        chips="quiz"
        chipSources={p.sources.filter((s) => p.picked.has(s.ref))}
      />
    </>
  )
}

function InfographicFields(props: ConfigFieldsProps) {
  const { value: o, patch, props: p } = useFields('infographic', props)
  return (
    <>
      <div className="sc-row three">
        <OptionSelect label="选择语言" value={o.language} options={LANG_OPTIONS} onChange={(language) => patch({ language })} />
        <OptionSelect
          label="选择屏幕方向" value={o.orientation}
          onChange={(orientation) => patch({ orientation: orientation as StudioOptionsMap['infographic']['orientation'] })}
          options={[{ id: 'landscape', label: '横向' }, { id: 'portrait', label: '纵向' }, { id: 'square', label: '方形' }]}
        />
      </div>
      <StyleCarousel
        label="选择视觉风格" kind="infographic" value={o.visual_style}
        onChange={(id) => patch({ visual_style: id as StudioOptionsMap['infographic']['visual_style'] })}
      />
      <div className="sc-row three">
        <OptionSelect
          label="详细程度" value={o.detail}
          onChange={(detail) => patch({ detail: detail as StudioOptionsMap['infographic']['detail'] })}
          options={[{ id: 'concise', label: '简洁' }, { id: 'standard', label: '标准' }, { id: 'detailed', label: '详细' }]}
        />
        <SourceField items={p.sources} loading={p.sourcesLoading} picked={p.picked} onChange={p.onPicked} error={p.sourcesError} />
      </div>
      <PromptBox
        label="描述您要创建的信息图"
        value={p.instruction}
        onChange={p.onInstruction}
        placeholder={'指定风格、颜色或侧重点：“使用蓝色主题，并强调 3 个关键统计数据。”'}
      />
      <SwitchRow
        label="使用 AI 配图"
        desc="需要图像能力；关闭或不可用时使用内置结构化海报视觉。"
        checked={o.use_image_model}
        onChange={(use_image_model) => patch({ use_image_model })}
      />
    </>
  )
}

function WebsiteFields(props: ConfigFieldsProps) {
  const { value: o, patch, props: p } = useFields('website', props)
  return (
    <>
      <div className="sc-row three">
        <OptionSelect label="选择语言" value={o.language} options={LANG_OPTIONS} onChange={(language) => patch({ language })} />
        <SourceField items={p.sources} loading={p.sourcesLoading} picked={p.picked} onChange={p.onPicked} error={p.sourcesError} />
      </div>
      <PromptBox
        label="描述您要创建的网站"
        value={p.instruction}
        onChange={p.onInstruction}
        placeholder={'提示示例\n· 构建交互式视觉指南，逐一讲解主要主题\n· 创建信息中心，探索关键统计数据和模式\n· 制作交互式跟踪器或计算器来测试各种场景'}
      />
    </>
  )
}

function ComicFields(props: ConfigFieldsProps) {
  const { value: o, patch, props: p } = useFields('comic', props)
  return (
    <>
      <div className="sc-row four">
        <OptionSelect
          label="风格" value={o.style}
          onChange={(style) => patch({ style: style as StudioOptionsMap['comic']['style'] })}
          options={COMIC_STYLES}
        />
        <NumberField
          label="格数" value={o.panels} min={2} max={8} suffix="格"
          onChange={(panels) => patch({ panels: clampInt(panels ?? 4, 2, 8, 4) })}
        />
        <OptionSelect label="选择语言" value={o.language} options={LANG_OPTIONS} onChange={(language) => patch({ language })} />
        <SourceField items={p.sources} loading={p.sourcesLoading} picked={p.picked} onChange={p.onPicked} error={p.sourcesError} />
      </div>
      <PromptBox
        label="主题应该是什么？"
        value={p.instruction}
        onChange={p.onInstruction}
        placeholder="例如：用四格讲清一个容易混淆的概念。"
      />
    </>
  )
}

export function KindConfig(props: ConfigFieldsProps) {
  switch (props.kind) {
    case 'audio': return <AudioFields {...props} />
    case 'slides': return <SlidesFields {...props} />
    case 'video': return <VideoFields {...props} />
    case 'mindmap': return <MindmapFields {...props} />
    case 'report': return <ReportFields {...props} />
    case 'flashcards': return <FlashcardsFields {...props} />
    case 'quiz': return <QuizFields {...props} />
    case 'infographic': return <InfographicFields {...props} />
    case 'website': return <WebsiteFields {...props} />
    case 'comic': return <ComicFields {...props} />
  }
}

export function optionsMismatch(kind: StudioKind, options: StudioOptions) {
  try {
    return Object.keys(defaultOptions(kind)).some((key) => !(key in (options as Record<string, unknown>)))
  } catch {
    return true
  }
}
