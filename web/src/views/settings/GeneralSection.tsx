import { useEffect, useState } from 'react'
import {
  ArrowDownToLine, CheckCircle2, Cloud, Download, HardDrive, RefreshCw, RotateCw, Settings2, UserRound,
  Wifi, WifiOff,
} from 'lucide-react'
import { apiMode } from '../../api'
import type { Capabilities } from '../../api/v3_ai'
import { openMembershipModal } from '../../lib/paywall'
import { useApp } from '../../state/app'
import { AccountCard } from './AccountCard'
import { ReviewLoadSettings } from './ReviewLoadSettings'
import { DESKTOP_UPDATE_STATUS, useDesktopBridge } from './DesktopBridge'
import { Card, Choice, SettingRow, Switch, copyText } from './settingsUi'
import { DEFAULT_SPACES, type DefaultSpace, type UserSettings } from './settingsStore'
import { LearningStageCard } from './LearningStageCard'

const mb = (n = 0) => (n / (1024 * 1024)).toFixed(1)

function useOnline() {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine))
  useEffect(() => {
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])
  return online
}

function authBaseUrl() {
  try {
    const raw = localStorage.getItem('lumina.auth.session')
    if (raw) {
      const parsed = JSON.parse(raw) as { server?: unknown }
      if (typeof parsed.server === 'string' && parsed.server) return parsed.server
    }
    return localStorage.getItem('lumina.auth.baseUrl') || location.origin
  } catch {
    return location.origin
  }
}

function DesktopServiceCard() {
  const bridge = useDesktopBridge()
  const { config, update, busy, message, error, savePreferences, checkUpdates, downloadUpdate, installAndRestart } = bridge
  const phase = update?.phase ?? 'idle'
  const pending = ['checking', 'downloading', 'verifying', 'installing'].includes(phase)
  const locked = Boolean(busy) || pending
  const ready = phase === 'ready'
  const platform = config?.platform === 'darwin' ? 'macOS' : config?.platform === 'win32' ? 'Windows' : 'Linux'
  const authUrl = authBaseUrl()

  if (!config) {
    return (
      <Card title="桌面服务与更新" desc="正在读取桌面端配置…" icon={<HardDrive size={17} />} testId="desktop-service">
        {error && <p className="sc-alert is-error" role="alert">{error}</p>}
      </Card>
    )
  }

  return (
    <Card
      title="桌面服务与更新"
      desc={`Attention ${config.appVersion} · ${platform} ${config.arch}${config.packaged ? '' : ' · 开发模式'}`}
      icon={<HardDrive size={17} />}
      testId="desktop-service"
    >
      <SettingRow
        title="软件更新"
        desc={<span data-update-status>{DESKTOP_UPDATE_STATUS[phase]} {update?.latestVersion ? `· v${update.latestVersion}` : ''}</span>}
      >
        <div className="sc-inline-actions">
          <button type="button" className="sc-btn" disabled={locked} onClick={checkUpdates}>
            <RefreshCw size={14} />检查更新
          </button>
          {phase === 'available' && (
            <button type="button" className="sc-btn sc-btn-accent" disabled={locked} onClick={downloadUpdate}>
              <ArrowDownToLine size={14} />下载更新
            </button>
          )}
          {ready && (
            <button type="button" className="sc-btn sc-btn-accent" disabled={locked} onClick={installAndRestart}>
              <RotateCw size={14} />重启并安装
            </button>
          )}
        </div>
      </SettingRow>
      {phase === 'downloading' && (
        <div className="sc-update-progress">
          <div className="sc-update-row">
            <span>正在下载更新</span>
            <strong>{update?.percent ?? 0}%</strong>
          </div>
          <div role="progressbar" aria-label="更新下载进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={update?.percent ?? 0}>
            <span style={{ width: `${update?.percent ?? 0}%` }} />
          </div>
          <small>{mb(update?.transferred)} / {mb(update?.total)} MiB</small>
        </div>
      )}
      {update?.notes && <p className="sc-hint">{update.notes}</p>}
      {update?.error && <p className="sc-alert is-error" role="alert">{update.error}</p>}
      <SettingRow title="启动时自动检查更新" desc="在新版发布后及时提示下载，不会打断当前学习。">
        <Switch
          label="启动时自动检查更新"
          checked={config.autoCheckUpdates}
          disabled={locked}
          onChange={(next) => { void savePreferences({ autoCheckUpdates: next }) }}
        />
      </SettingRow>
      <SettingRow title="认证 / 中转地址" desc="桌面端通过此地址连接认证与 AI 服务。" stacked>
        <div className="sc-address-list">
          <div className="sc-address"><span>认证服务</span><code>{authUrl}</code></div>
          <div className="sc-address"><span>云端中转</span><code>{config.relayUrl || '未填写中转地址'}</code></div>
        </div>
        <div className="sc-inline-actions">
          <button type="button" className="sc-btn" onClick={() => void copyText(config.relayUrl || authUrl)}>复制中转地址</button>
          <a className="sc-btn sc-btn-sm sc-local-link" data-open-local-data href="#/settings?section=library-settings" onClick={(event) => { event.preventDefault(); window.dispatchEvent(new CustomEvent('attention:open-settings-section', { detail: 'library-settings' })); if (window.location.hash !== '#/settings?section=library-settings') window.location.hash = '/settings?section=library-settings' }}>本地数据与备份</a>
        </div>
      </SettingRow>
      {message && <p className="sc-alert is-ok" role="status"><CheckCircle2 size={14} />{message}</p>}
      {error && <p className="sc-alert is-error" role="alert">{error}</p>}
    </Card>
  )
}

function WebServiceCard({ caps, capsFailed }: { caps?: Capabilities | null; capsFailed?: boolean }) {
  const online = useOnline()
  const { toast } = useApp()
  const origin = location.origin
  const configured = Boolean(caps?.configured)
  return (
    <Card title="桌面服务与更新" desc="当前在浏览器中运行；桌面端提供系统钥匙串、本地数据目录与自动更新。" icon={<HardDrive size={17} />} testId="web-service">
      <SettingRow title="当前连接状态" desc={`网页端模式 · ${apiMode === 'live' ? '已连接学习服务' : '本地演示模式'}`}>
        <div className="sc-status-stack">
          <span className={`sc-status ${online ? 'is-on' : 'is-off'}`}>
            {online ? <Wifi size={14} /> : <WifiOff size={14} />}
            {online ? '网络在线' : '网络离线'}
          </span>
          <span className={`sc-status ${configured ? 'is-on' : capsFailed ? 'is-off' : ''}`}>
            <Cloud size={14} />
            {caps ? (configured ? `云端 AI 已连接${caps.chat_model ? ` · ${caps.chat_model}` : ''}` : '云端 AI 未配置') : capsFailed ? '云端状态暂不可用' : '正在检查云端状态…'}
          </span>
        </div>
      </SettingRow>
      <SettingRow title="当前访问地址" desc="手机与平板可在同一网络或公网域名下访问此地址。" stacked>
        <div className="sc-address-list">
          <div className="sc-address"><span>访问网址</span><code>{origin}</code></div>
          <div className="sc-address"><span>认证服务</span><code>{authBaseUrl()}</code></div>
        </div>
        <div className="sc-inline-actions">
          <button
            type="button"
            className="sc-btn"
            onClick={() => { void copyText(origin).then((ok) => toast(ok ? '已复制当前访问网址' : '复制失败，请手动选择复制')) }}
          >
            复制访问网址
          </button>
        </div>
      </SettingRow>
      <div className="sc-note-box">
        <Download size={16} strokeWidth={1.8} aria-hidden />
        <div>
          <strong>下载桌面端提示</strong>
          <p>桌面端适合长时间阅读与离线写作，支持系统钥匙串加密保存密钥、打开本地数据目录以及自动更新。请向管理员获取对应平台的安装包。</p>
        </div>
      </div>
    </Card>
  )
}

export function GeneralSection({
  settings, update, caps, capsFailed,
}: {
  settings: UserSettings
  update: (patch: Partial<UserSettings>) => void
  caps?: Capabilities | null
  capsFailed?: boolean
}) {
  const app = useApp()
  const bridge = useDesktopBridge()
  const isDesktop = Boolean(bridge.api)
  const toggleCompanion = (next: boolean) => {
    if (next && app.aiRequiresMembership) {
      openMembershipModal({ feature: 'AI 语音伴学' })
      return
    }
    app.setCompanion(next)
  }
  return (
    <div className="sc-stack">
      <Card
        title="账号与登录"
        desc="当前登录的 Attention 账户与会员状态。"
        icon={<UserRound size={17} />}
        testId="account-login"
      >
        <AccountCard />
      </Card>

      {isDesktop ? <DesktopServiceCard /> : <WebServiceCard caps={caps} capsFailed={capsFailed} />}

      <Card title="基础学习偏好" desc="常用入口与默认打开方式。" icon={<Settings2 size={17} />} testId="basic-prefs">
        <SettingRow title="先修星图快捷开关" desc="在右上角 … 工具菜单中显示「先修星图」入口，快速查看概念前置关系。">
          <Switch
            label="先修星图快捷开关"
            testId="show-prereq-graph"
            checked={settings.showPrereqGraph}
            onChange={(next) => update({ showPrereqGraph: next })}
          />
        </SettingRow>
        <SettingRow title="陪学模式" desc="显示动态光球与伴学导师，和工作台阅读实时联动；关闭时不启动任何三维或语音连接。">
          <Switch label="陪学模式" testId="companion-mode" checked={app.companion} onChange={toggleCompanion} />
        </SettingRow>
        <SettingRow title="默认进入页" desc="下次从应用根地址打开时，直接进入所选学习空间。" stacked>
          <Choice<DefaultSpace>
            label="默认进入页"
            value={settings.defaultSpace}
            onChange={(value) => update({ defaultSpace: value })}
            options={DEFAULT_SPACES.map((space) => ({ value: space.id, label: space.label }))}
          />
        </SettingRow>
      </Card>

      <LearningStageCard />

      <ReviewLoadSettings />
    </div>
  )
}
