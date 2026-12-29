import { useState } from 'react'
import {
  Database, Download, KeyRound, LogOut, RefreshCw, ShieldCheck, Trash2,
} from 'lucide-react'
import { useApp } from '../../state/app'
import { useDesktopBridge } from './DesktopBridge'
import { exportAllNotes, type NoteEntry } from './notes'
import { OutboundAuditCard } from './OutboundAuditCard'
import { Card, SettingRow } from './settingsUi'
import type { UserSettings } from './settingsStore'

const CACHE_PREFIXES = ['lumina.ws.', 'lumina.tree.', 'lumina.search.', 'lumina.cache.']

function clearFrontendCache(): number {
  let removed = 0
  try {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key && CACHE_PREFIXES.some((prefix) => key.startsWith(prefix))) keys.push(key)
    }
    for (const key of keys) {
      localStorage.removeItem(key)
      removed += 1
    }
  } catch {
    return 0
  }
  return removed
}

export function PrivacySection({ notes, settings }: { notes: NoteEntry[]; settings: UserSettings }) {
  const app = useApp()
  const obsidianOn = settings.plugins.obsidian
  const bridge = useDesktopBridge()
  const { api, config } = bridge
  const [exporting, setExporting] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const desktop = Boolean(api)
  const savedSecrets = config
    ? [config.hasRelayToken ? '中转口令' : '', config.hasCustomApiKey ? '自有 API 密钥' : ''].filter(Boolean)
    : []

  const exportAll = async () => {
    if (!obsidianOn) { app.toast('Obsidian 双向导入导出已在「设置 → 插件」中关闭'); return }
    if (!notes.length || exporting) return
    setExporting(true)
    try {
      const result = await exportAllNotes(notes)
      app.toast(`已导出 ${result.ok} 篇 Markdown 笔记${result.failed ? `，${result.failed} 篇失败` : ''}`)
    } finally {
      setExporting(false)
    }
  }

  const clearCache = () => {
    if (clearing) return
    setClearing(true)
    try {
      const count = clearFrontendCache()
      app.toast(count ? `已清理 ${count} 项前端缓存（不影响登录、笔记与设置）` : '当前没有可清理的前端缓存')
    } finally {
      setClearing(false)
    }
  }

  const signOut = () => {
    if (signingOut) return
    setSigningOut(true)
    void app.logout().catch(() => app.toast('退出登录失败，请稍后重试')).finally(() => setSigningOut(false))
  }

  return (
    <div className="sc-stack">
      <Card
        title="本地数据与隐私架构"
        desc="你的笔记、资料与复习记录都属于你自己。"
        icon={<ShieldCheck size={17} />}
        testId="privacy"
      >
        <div className="sc-note-box">
          <Database size={16} strokeWidth={1.8} aria-hidden />
          <div>
            <strong>数据留存方式</strong>
            <p>桌面端默认把笔记库、资料与复习记录保存在本机数据目录（SQLite 数据文件与资料文件夹），不经过第三方分析或广告脚本；网页端把数据保存在你连接的自建学习服务中，登录态仅使用 JWT 保存在本机浏览器。</p>
          </div>
        </div>
        <SettingRow
          title="系统钥匙串加密状态"
          desc={desktop
            ? (savedSecrets.length ? `系统钥匙串已启用，当前已加密保存：${savedSecrets.join('、')}。` : '系统钥匙串已启用，当前尚未保存中转口令或 API 密钥。')
            : '网页端不保存第三方 API Key；桌面端使用操作系统钥匙串加密保存中转口令与自有 API 密钥。'}
        >
          <span className={`sc-status ${desktop ? 'is-on' : ''}`}>
            <KeyRound size={14} />
            {desktop ? (savedSecrets.length ? '钥匙串已加密保存密钥' : '钥匙串已就绪') : 'JWT 登录态'}
          </span>
        </SettingRow>
        <p className="sc-local-row">
          <a className="sc-btn sc-btn-sm sc-local-link" data-open-local-data href="#/settings?section=library-settings" onClick={(event) => { event.preventDefault(); window.dispatchEvent(new CustomEvent('attention:open-settings-section', { detail: 'library-settings' })); if (window.location.hash !== '#/settings?section=library-settings') window.location.hash = '/settings?section=library-settings' }}>本地数据与备份（目录、复制与恢复）</a>
          {!desktop && <span className="sc-hint">网页端数据保存在你连接的学习服务中</span>}
        </p>
      </Card>

      <Card title="数据导出与清理" desc="导出采用既有 Obsidian Markdown 接口，清理只移除非关键前端缓存。" icon={<Download size={17} />} testId="privacy-tools">
        <SettingRow title="导出全部笔记（Obsidian Markdown）" desc={obsidianOn ? `将笔记库中全部 ${notes.length} 篇笔记导出为 Markdown 文件。` : 'Obsidian 双向导入导出已在「设置 → 插件」中关闭，开启后可导出。'}>
          <button type="button" className="sc-btn" data-privacy-export disabled={exporting || !notes.length || !obsidianOn} onClick={() => void exportAll()}>
            <Download size={14} />{exporting ? '正在导出…' : '导出全部笔记'}
          </button>
        </SettingRow>
        <SettingRow title="清理前端非关键缓存" desc="清理布局偏好、目录展开状态与检索缓存；不会影响登录、笔记正文与设置。">
          <button type="button" className="sc-btn" data-clear-cache disabled={clearing} onClick={clearCache}>
            <Trash2 size={14} />{clearing ? '正在清理…' : '清理前端缓存'}
          </button>
        </SettingRow>
        <SettingRow title="安全退出登录" desc="清除本机登录令牌并退出当前账户，退出后需要重新登录才能访问笔记库。">
          <button type="button" className="sc-btn sc-btn-danger" data-privacy-logout disabled={signingOut} onClick={signOut}>
            <LogOut size={14} />{signingOut ? '正在退出…' : '安全退出登录'}
          </button>
        </SettingRow>
        <div className="sc-inline-actions">
          <button type="button" className="sc-btn sc-btn-sm" onClick={() => app.refreshMe()}>
            <RefreshCw size={13} />刷新账户信息
          </button>
          <span className="sc-hint">任何清理操作都不会删除服务端或本地数据目录中的笔记。</span>
        </div>
      </Card>

      <OutboundAuditCard />
    </div>
  )
}
