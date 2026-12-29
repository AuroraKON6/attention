import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, Cloud, KeyRound, RefreshCw, ShieldCheck } from 'lucide-react'
import { KeyReveal } from '../../components/KeyReveal'
import { useApp } from '../../state/app'
import { OFFLINE_AI_MESSAGE } from '../../state/desktopAuth'
import {
  useDesktopBridge, type AiMode, type CustomProvider, type DesktopPreferences, type RelayTestInput, type SecretKind,
} from './DesktopBridge'
import '../../styles/byok-v130.css'

type PresetId = 'bailian' | 'deepseek' | 'openai'
const PRESETS: Record<PresetId, { provider: CustomProvider; baseUrl: string; model: string; label: string }> = {
  bailian: { provider: 'bailian', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3.8-flash', label: '阿里云百炼' },
  deepseek: { provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', label: 'DeepSeek' },
  openai: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', label: 'OpenAI 兼容' },
}
const masked = (value?: string) => value || '••••••••'

interface AiForm {
  relayUrl: string
  aiMode: AiMode
  customProvider: CustomProvider
  customBaseUrl: string
  customModel: string
}

/** Shared BYOK capability boundary shown in settings, desktop panel and web fallback copy. */
export function ByokBoundary() {
  return (
    <div className="byok-boundary" data-byok-boundary role="note">
      <ShieldCheck size={16} strokeWidth={1.8} aria-hidden />
      <div>
        <strong>自带 Key（BYOK）能力边界</strong>
        <p>自带 Key 是文本模型直连：文本问答与文本 Studio 在端点可用时使用自己的服务商额度。</p>
        <p>文件、目录、联网 Agent 在 v1.3.0 的 BYOK 模式不可用，不新增第二套 Agent。Agent 图片文件工具只给元数据，不等于图片理解；只有 capabilities 明确 vision_enabled 的既有直连视觉路径才宣称视觉可用。</p>
        <p>Agent PDF 上限 64 页；主阅读器上限 1000 页，两者不混写。BYOK 不免会员，不绕过 plan 到期和中心功能门槛。</p>
        <p>中转服务与 BYOK 的可用能力分别展示：中转服务取决于当前中转配置与会员计划，BYOK 仅文本直连及明确 vision_enabled 的视觉路径，按各自实际能力使用，不夸大范围。</p>
      </div>
    </div>
  )
}

export function ByokAccountForm({ variant = 'settings', extraPatch, extraDirty = false, onSaved, onDirtyChange }: {
  variant?: 'settings' | 'desktop'
  extraPatch?: Partial<DesktopPreferences>
  extraDirty?: boolean
  onSaved?: (result: { ok: boolean; restarted?: boolean; error?: string }) => void
  onDirtyChange?: (dirty: boolean) => void
}) {
  const bridge = useDesktopBridge()
  const { api, config, busy, message, error, setFeedback, savePreferences, run } = bridge
  const { offline } = useApp()
  const relayInput = useRef<HTMLInputElement>(null)
  const customInput = useRef<HTMLInputElement>(null)
  const [form, setForm] = useState<AiForm>({ relayUrl: '', aiMode: 'relay', customProvider: 'bailian', customBaseUrl: '', customModel: '' })
  const [token, setToken] = useState<string | undefined>(undefined)
  const [customKey, setCustomKey] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (!config) return
    setForm({
      relayUrl: config.relayUrl, aiMode: config.aiMode === 'custom' ? 'custom' : 'relay',
      customProvider: config.customProvider === 'openai' ? 'openai' : 'bailian',
      customBaseUrl: config.customBaseUrl ?? '', customModel: config.customModel ?? '',
    })
  }, [config])

  const mode = form.aiMode
  const provider = form.customProvider
  const locked = Boolean(busy)
  const dirty = Boolean(config && (
    form.relayUrl !== config.relayUrl ||
    mode !== (config.aiMode === 'custom' ? 'custom' : 'relay') ||
    provider !== (config.customProvider === 'openai' ? 'openai' : 'bailian') ||
    form.customBaseUrl !== (config.customBaseUrl ?? '') ||
    form.customModel !== (config.customModel ?? '') ||
    token !== undefined || customKey !== undefined || extraDirty
  ))
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])

  const activePreset = (Object.keys(PRESETS) as PresetId[]).find((id) => {
    const preset = PRESETS[id]
    return provider === preset.provider && form.customBaseUrl === preset.baseUrl && form.customModel === preset.model
  })
  const presetHint = provider === 'bailian'
    ? '阿里云百炼：Base URL 留空自动走官方端点，支持 8 款模型、生图与 TTS；推荐 qwen3.8-flash。'
    : activePreset === 'deepseek'
      ? 'DeepSeek：OpenAI 兼容协议，推荐 deepseek-chat，也可改用 deepseek-reasoner。'
      : 'OpenAI 兼容：可连接 OpenAI、DeepSeek 或任意兼容接口，推荐 gpt-4o-mini。'

  const edit = (patch: Partial<AiForm>) => {
    setForm((current) => ({ ...current, ...patch }))
    setFeedback('')
  }
  const applyPreset = (id: PresetId) => {
    const preset = PRESETS[id]
    edit({ customProvider: preset.provider, customBaseUrl: preset.baseUrl, customModel: preset.model })
  }
  const revealSecret = (kind: SecretKind): Promise<string> => {
    if (!api?.revealSecret) return Promise.reject(new Error('当前版本不支持直接查看已保存密钥'))
    return api.revealSecret(kind)
  }
  const test = async () => {
    if (offline) { setFeedback('', OFFLINE_AI_MESSAGE); return }
    if (!api) throw Error('桌面服务尚未就绪')
    await run('test', async () => {
      if (mode === 'custom') {
        const input: RelayTestInput = {
          aiMode: 'custom', customProvider: provider,
          customBaseUrl: form.customBaseUrl, customModel: form.customModel,
        }
        if (customKey !== undefined) input.customApiKey = customKey
        const result = api.testAi ? await api.testAi(input) : await api.testRelay(input)
        if (!result.ok) throw Error(result.error || '连接失败')
        setFeedback('连接成功 · ' + result.latencyMs + ' ms' + (result.models.length ? ' · ' + result.models.length + ' 个模型' : ''))
        return
      }
      const result = await api.testRelay({ relayUrl: form.relayUrl, relayToken: token })
      if (!result.ok) throw Error(result.error || '连接失败')
      setFeedback('连接成功 · ' + result.latencyMs + ' ms · ' + result.models.length + ' 个模型')
    })
  }
  const save = async () => {
    const result = await savePreferences({
      relayUrl: form.relayUrl, aiMode: mode, customProvider: provider,
      customBaseUrl: form.customBaseUrl, customModel: form.customModel, ...extraPatch,
      ...(token !== undefined ? { relayToken: token } : {}),
      ...(customKey !== undefined ? { customApiKey: customKey } : {}),
    })
    if (result.ok) { setToken(undefined); setCustomKey(undefined) }
    onSaved?.(result)
  }

  if (!config) return null
  const desktop = variant === 'desktop'
  const cls = {
    tabs: desktop ? 'desk-mode' : 'sc-mode-tabs',
    tab: desktop ? 'desk-mode-btn' : 'sc-mode-tab',
    panel: desktop ? 'desk-tabpanel' : 'sc-tabpanel',
    fields: desktop ? 'desk-fields' : 'sc-field-grid',
    span: desktop ? 'desk-span' : 'sc-field-span',
    presets: desktop ? 'desk-presets' : 'sc-preset-btns',
    preset: desktop ? 'desk-preset' : 'sc-preset-btn',
    hint: desktop ? 'desk-note' : 'sc-hint',
    presetHint: desktop ? 'desk-preset-hint' : 'sc-hint sc-preset-hint',
    secret: desktop ? 'desk-secret' : 'sc-secret',
    secretActions: desktop ? 'desk-secret-actions' : 'sc-inline-actions',
    link: desktop ? 'desk-link' : 'sc-link',
    danger: desktop ? 'desk-link desk-link--danger' : 'sc-link is-danger',
    warn: desktop ? 'desk-warn' : 'sc-warn',
    actions: desktop ? 'desk-row' : 'sc-inline-actions sc-ai-actions',
    testBtn: desktop ? 'btn btn-secondary' : 'sc-btn',
    saveBtn: desktop ? 'btn btn-primary' : 'sc-btn sc-btn-accent',
    ok: desktop ? 'desk-ok' : 'sc-alert is-ok',
    err: desktop ? 'desk-warn' : 'sc-alert is-error',
  }

  return (
    <div className={desktop ? 'byok-form is-desktop' : 'byok-form is-settings'} data-byok-form={variant}>
      <div className={cls.tabs} role="tablist" aria-label="AI 接入方式">
        <button type="button" role="tab" aria-selected={mode === 'relay'}
          className={`${cls.tab}${mode === 'relay' ? ' is-active' : ''}`} disabled={locked} onClick={() => edit({ aiMode: 'relay' })}>
          <Cloud size={15} />中转服务
        </button>
        <button type="button" role="tab" aria-selected={mode === 'custom'}
          className={`${cls.tab}${mode === 'custom' ? ' is-active' : ''}`} disabled={locked} onClick={() => edit({ aiMode: 'custom' })}>
          <KeyRound size={15} />自有 AI（自带 Key）
        </button>
      </div>
      {mode === 'relay' ? (
        <div className={cls.panel} role="tabpanel" aria-label="中转服务">
          <p className={cls.hint}>默认连接公网中转服务接入百炼全栈模型，也可填写局域网或自建地址；口令使用系统钥匙串加密保存在本机。</p>
          <div className={cls.fields}>
            <label className={desktop ? undefined : 'sc-field'}>
              <span>中转服务器地址</span>
              <input value={form.relayUrl} placeholder="https://relay.example.com" spellCheck={false}
                disabled={locked} onChange={(event) => edit({ relayUrl: event.target.value })} />
            </label>
            <label className={desktop ? undefined : 'sc-field'}>
              <span>访问口令</span>
              <input ref={relayInput} type="password" autoComplete="new-password" value={token ?? ''} disabled={locked}
                placeholder={token === '' && config.hasRelayToken ? '保存后将清除已保存口令'
                  : config.hasRelayToken && token === undefined ? '••••••••  已保存' : '输入口令'}
                onChange={(event) => { setToken(event.target.value); setFeedback('') }} />
            </label>
          </div>
          {config.hasRelayToken && token === undefined && (
            <div className={cls.secret}>
              <KeyReveal label="中转访问口令" maskedPreview={masked(config.relayTokenPreview)} onReveal={() => revealSecret('relay')} />
              <div className={cls.secretActions}>
                <button type="button" className={cls.link} disabled={locked} onClick={() => relayInput.current?.focus()}>更换口令</button>
                <button type="button" className={cls.danger} disabled={locked} onClick={() => { setToken(''); setFeedback('') }}>清除口令</button>
              </div>
            </div>
          )}
          {token ? <KeyReveal label="新口令预览" value={token} copyable={false} /> : null}
          {token === '' && config.hasRelayToken && <p className={cls.warn}>保存后将清除已保存的中转口令。</p>}
        </div>
      ) : (
        <div className={cls.panel} role="tabpanel" aria-label="自有 AI">
          <p className={cls.hint}>自带 API Key 只用于文本模型直连上游，无需中转服务器；密钥仅以系统钥匙串加密保存在本机。</p>
          <div className={cls.presets} role="group" aria-label="快捷预设">
            {(Object.keys(PRESETS) as PresetId[]).map((id) => (
              <button key={id} type="button" data-preset={id} disabled={locked}
                className={`${cls.preset}${activePreset === id ? ' is-active' : ''}`}
                onClick={() => applyPreset(id)}>{PRESETS[id].label}</button>
            ))}
          </div>
          <p className={cls.presetHint}>{presetHint}</p>
          <div className={cls.fields}>
            <label className={desktop ? undefined : 'sc-field'}>
              <span>接入协议</span>
              <select value={provider} disabled={locked} onChange={(event) => edit({ customProvider: event.target.value as CustomProvider })}>
                <option value="bailian">阿里云百炼（全栈）</option>
                <option value="openai">OpenAI 兼容协议</option>
              </select>
            </label>
            <label className={desktop ? undefined : 'sc-field'}>
              <span>默认模型（可选）</span>
              <input value={form.customModel} spellCheck={false} disabled={locked}
                placeholder={provider === 'bailian' ? 'qwen3.8-flash' : 'deepseek-chat / gpt-4o-mini'}
                onChange={(event) => edit({ customModel: event.target.value })} />
            </label>
            <label className={desktop ? cls.span : `sc-field ${cls.span}`}>
              <span>Base URL（可选）</span>
              <input value={form.customBaseUrl} spellCheck={false} disabled={locked}
                placeholder={provider === 'bailian' ? '留空自动使用百炼官方端点' : 'https://api.deepseek.com/v1'}
                onChange={(event) => edit({ customBaseUrl: event.target.value })} />
            </label>
            <label className={desktop ? cls.span : `sc-field ${cls.span}`}>
              <span>API 密钥</span>
              <input ref={customInput} type="password" autoComplete="new-password" value={customKey ?? ''} disabled={locked}
                placeholder={customKey === '' && config.hasCustomApiKey ? '保存后将清除已保存密钥'
                  : config.hasCustomApiKey && customKey === undefined ? '••••••••  已保存' : '输入 API 密钥'}
                onChange={(event) => { setCustomKey(event.target.value); setFeedback('') }} />
            </label>
          </div>
          {config.hasCustomApiKey && customKey === undefined && (
            <div className={cls.secret}>
              <KeyReveal label="自有 AI API 密钥" maskedPreview={masked(config.customApiKeyPreview)} onReveal={() => revealSecret('custom')} />
              <div className={cls.secretActions}>
                <button type="button" className={cls.link} disabled={locked} onClick={() => customInput.current?.focus()}>更换密钥</button>
                <button type="button" className={cls.danger} disabled={locked} onClick={() => { setCustomKey(''); setFeedback('') }}>清除密钥</button>
              </div>
            </div>
          )}
          {customKey ? <KeyReveal label="新 API 密钥预览" value={customKey} copyable={false} /> : null}
          {customKey === '' && config.hasCustomApiKey && <p className={cls.warn}>保存后将清除已保存的 API 密钥。</p>}
        </div>
      )}
      <div className={cls.actions}>
        <button type="button" className={cls.testBtn} disabled={locked} onClick={() => void test()}>
          <RefreshCw size={14} />{busy === 'test' ? '测试中…' : '测试连接'}
        </button>
        <button type="button" className={cls.saveBtn} data-ai-save disabled={locked || !dirty} onClick={() => void save()}>
          {busy === 'save' ? '保存中…' : desktop ? '保存设置' : '保存并重启服务'}
        </button>
      </div>
      {message && <p className={cls.ok} role="status"><CheckCircle2 size={14} />{message}</p>}
      {error && <p className={cls.err} role="alert">{error}</p>}
      <ByokBoundary />
    </div>
  )
}
