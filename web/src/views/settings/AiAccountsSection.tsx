import { Cloud, Crown, Server, ShieldCheck, Sparkles } from 'lucide-react'
import type { Capabilities } from '../../api/v3_ai'
import { openMembershipModal } from '../../lib/paywall'
import { useApp } from '../../state/app'
import { effectiveAiUnlimited } from '../../state/authUser'
import { useDesktopBridge } from './DesktopBridge'
import { ByokAccountForm, ByokBoundary } from './ByokAccountForm'
import { Badge, Card, SettingRow } from './settingsUi'

function DesktopAiAccounts() {
  const bridge = useDesktopBridge()
  const { config, error } = bridge
  return (
    <div className="sc-stack">
      <Card
        title="AI 提供商账户"
        desc="与桌面端共用同一套设置与系统钥匙串，不会产生两份冲突配置。"
        icon={<Sparkles size={17} />}
        testId="ai-accounts"
      >
        {config
          ? <ByokAccountForm variant="settings" />
          : <p className="sc-hint">{error ? error : '正在读取桌面端 AI 配置…'}</p>}
        {error && !config && <p className="sc-alert is-error" role="alert">{error}</p>}
      </Card>
    </div>
  )
}

function WebAiAccounts({ caps, capsFailed }: { caps?: Capabilities | null; capsFailed?: boolean }) {
  const app = useApp()
  const models = caps?.chat_models?.filter((item) => item.id) ?? []
  return (
    <div className="sc-stack">
      <Card
        title="AI 提供商账户"
        desc="网页端由服务端统一配置云端模型，密钥保存在服务器而不会下发到浏览器。"
        icon={<Sparkles size={17} />}
        testId="ai-accounts"
      >
        <SettingRow title="云端模型配置" desc={capsFailed ? '暂时无法读取服务端模型配置。' : caps?.configured ? `已连接 ${models.length || 1} 个云端模型` : '服务端尚未配置云端模型，当前使用本地关键词检索与本地提炼。'}>
          <Badge tone={caps?.configured ? 'green' : capsFailed ? 'danger' : 'neutral'}>
            {caps?.configured ? '已连接' : capsFailed ? '读取失败' : '本地模式'}
          </Badge>
        </SettingRow>
        {caps?.chat_model && (
          <SettingRow title="默认云端模型" desc="全库 AI、学习助手与划词讲解将优先使用该模型。">
            <code className="sc-code-pill">{caps.chat_model}</code>
          </SettingRow>
        )}
        {models.length > 0 && (
          <div className="sc-model-list">
            {models.map((model) => (
              <span key={model.id} className="sc-model-chip">
                {model.id}{model.tag ? <small>{model.tag}</small> : null}
              </span>
            ))}
          </div>
        )}
        <SettingRow title="会员权限说明" desc={effectiveAiUnlimited(app.authUser, app.me) ? '内测特权 · AI 无限额度，可使用全部云端模型与 AI 交互能力。' : app.isPro ? '当前为 Pro 会员，可使用全部云端模型与 AI 交互能力。' : '免费版可导入资料、写笔记与检索；AI 交互、Vibe 图解与 Studio 创作需要 Pro 会员。'}>
          {!app.isPro && !effectiveAiUnlimited(app.authUser, app.me) && (
            <button type="button" className="sc-btn sc-btn-accent" onClick={() => openMembershipModal({ feature: 'AI 会员' })}>
              <Crown size={14} />升级会员 / 兑换激活码
            </button>
          )}
          {app.isPro && <Badge tone="accent">Pro 会员</Badge>}
          {effectiveAiUnlimited(app.authUser, app.me) && <Badge tone="accent">内测特权 · AI 无限额度</Badge>}
        </SettingRow>
        <div className="sc-note-box">
          <Server size={16} strokeWidth={1.8} aria-hidden />
          <div>
            <strong>自带 API Key（BYOK）</strong>
            <p>桌面端支持接入云端中转或自己的百炼 / OpenAI / DeepSeek Key，并使用系统钥匙串加密保存。网页端为保护密钥安全，不接收浏览器填写的 API Key。</p>
          </div>
        </div>
        <div className="sc-note-box">
          <Cloud size={16} strokeWidth={1.8} aria-hidden />
          <ShieldCheck size={16} strokeWidth={1.8} aria-hidden />
          <div><p>网页端使用云端模型配置，与桌面端 BYOK 的可用能力分别展示；BYOK 不免会员，也不绕过 plan 到期和中心功能门槛。</p></div>
        </div>
        <ByokBoundary />
      </Card>
    </div>
  )
}

export function AiAccountsSection({ caps, capsFailed }: { caps?: Capabilities | null; capsFailed?: boolean }) {
  const bridge = useDesktopBridge()
  return bridge.api ? <DesktopAiAccounts /> : <WebAiAccounts caps={caps} capsFailed={capsFailed} />
}
