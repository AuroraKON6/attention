import { Bot, SlidersHorizontal, Sparkles, Wand2 } from 'lucide-react'
import type { Capabilities } from '../../api/v3_ai'
import { Card, SettingRow } from './settingsUi'
import { EXPLAIN_STYLES, type ExplainStyle, type UserSettings } from './settingsStore'

export function AgentsSection({
  settings, update, caps, capsFailed,
}: {
  settings: UserSettings
  update: (patch: Partial<UserSettings>) => void
  caps?: Capabilities | null
  capsFailed?: boolean
}) {
  const models = (caps?.chat_models ?? []).filter((item) => item.id)
  const modelOptions = [
    { id: '', label: `跟随服务端默认${caps?.chat_model ? `（${caps.chat_model}）` : ''}` },
    ...models.map((item) => ({ id: item.id, label: item.tag ? `${item.id} · ${item.tag}` : item.id })),
  ]
  if (settings.agentModel && !modelOptions.some((item) => item.id === settings.agentModel)) {
    modelOptions.push({ id: settings.agentModel, label: `${settings.agentModel}（已保存）` })
  }
  const selectedStyle = EXPLAIN_STYLES.find((item) => item.id === settings.explainStyle) ?? EXPLAIN_STYLES[0]

  return (
    <div className="sc-stack">
      <Card
        title="对话模型与回答风格"
        desc="设置学习助手、全库 AI 与划词讲解默认使用的模型和表达方式。"
        icon={<Bot size={17} />}
        testId="agents"
      >
        <SettingRow
          title="默认对话模型"
          desc={capsFailed ? '暂时无法读取可用模型列表，仍可保存偏好。' : caps?.configured ? '从当前已连接的云端模型中选择默认模型。' : '当前服务端尚未配置云端模型，将跟随服务端默认或本地提炼。'}
          stacked
        >
          <select
            className="sc-select"
            aria-label="默认对话模型"
            data-agent-model
            value={settings.agentModel}
            onChange={(event) => update({ agentModel: event.target.value })}
          >
            {modelOptions.map((option) => (
              <option key={option.id || 'default'} value={option.id}>{option.label}</option>
            ))}
          </select>
        </SettingRow>

        <SettingRow
          title="提炼知识点数量上限"
          desc="限制单次提炼最多保留的知识点数量，范围 0–200；0 表示不设上限，与全库提炼共用这份偏好。"
          stacked
        >
          <div className="sc-range-row">
            <input
              type="range"
              min={0}
              max={200}
              step={1}
              value={settings.conceptLimit}
              aria-label="提炼知识点数量上限"
              data-concept-limit
              onChange={(event) => update({ conceptLimit: Number(event.target.value) })}
            />
            <output className="sc-range-value">{settings.conceptLimit === 0 ? '不限' : settings.conceptLimit}</output>
          </div>
          <div className="sc-range-scale" aria-hidden>
            <span>0 不限</span>
            <span>50</span>
            <span>100</span>
            <span>150</span>
            <span>200</span>
          </div>
        </SettingRow>

        <SettingRow title="AI 讲解风格偏好" desc={selectedStyle.hint} stacked>
          <div className="sc-style-grid" role="radiogroup" aria-label="AI 讲解风格偏好">
            {EXPLAIN_STYLES.map((style) => (
              <button
                key={style.id}
                type="button"
                role="radio"
                aria-checked={settings.explainStyle === style.id}
                className={`sc-style-card${settings.explainStyle === style.id ? ' is-active' : ''}`}
                data-explain-style={style.id}
                onClick={() => update({ explainStyle: style.id as ExplainStyle })}
              >
                <span className="sc-style-name">
                  {style.id === 'intuitive' ? <Sparkles size={14} /> : style.id === 'concise' ? <Wand2 size={14} /> : style.id === 'example' ? <SlidersHorizontal size={14} /> : <Bot size={14} />}
                  {style.label}
                </span>
                <span className="sc-style-hint">{style.hint}</span>
              </button>
            ))}
          </div>
        </SettingRow>
      </Card>
    </div>
  )
}
