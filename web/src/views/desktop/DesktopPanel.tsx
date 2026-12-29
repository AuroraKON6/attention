import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { ArrowDownToLine, FolderOpen, HardDrive, Palette, RefreshCw, RotateCw, Sparkles, X } from 'lucide-react'
import { ai, type Capabilities } from '../../api/v3_ai'
import { useEscape } from '../../lib/shortcuts'
import { DesktopBridgeProvider, useDesktopBridge } from '../settings/DesktopBridge'
import { ByokAccountForm } from '../settings/ByokAccountForm'
import '../../styles/desktop-panel.css'

const SkinPicker = lazy(() => import('./SkinPicker'))

const status = {
  'idle': '可手动检查新版', 'checking': '正在检查更新…', 'up-to-date': '当前已是最新版',
  'available': '发现新版本', 'downloading': '正在下载', 'verifying': '正在校验文件…',
  'ready': '校验通过，可以安装', 'installing': '正在准备重启…', 'error': '更新失败',
}
const mb = (n = 0) => (n / (1024 * 1024)).toFixed(1)

function DesktopPanelInner({ onClose }: { onClose: () => void }) {
  const bridge = useDesktopBridge()
  const { config: settings, update, busy, error, setFeedback, openDataDir, checkUpdates, downloadUpdate, installAndRestart } = bridge
  const dialog = useRef<HTMLDialogElement>(null)
  const [autoCheck, setAutoCheck] = useState(true)
  const [formDirty, setFormDirty] = useState(false)
  const [capabilities, setCapabilities] = useState<Capabilities>()
  useEscape(true, onClose)

  useEffect(() => {
    let alive = true
    const refresh = () => { void ai.capabilities().then(value => { if (alive) setCapabilities(value) }, () => {}) }
    refresh()
    window.addEventListener('attention:desktop-restarted', refresh)
    return () => { alive = false; window.removeEventListener('attention:desktop-restarted', refresh) }
  }, [])
  useEffect(() => { if (settings) setAutoCheck(settings.autoCheckUpdates) }, [settings])
  useEffect(() => {
    const d = dialog.current!
    d.showModal()
    return () => d.close()
  }, [])

  const phase = update?.phase ?? 'idle'
  const pending = ['checking', 'downloading', 'verifying', 'installing'].includes(phase)
  const locked = Boolean(busy) || pending
  const ready = phase === 'ready'
  const extraDirty = Boolean(settings && autoCheck !== settings.autoCheckUpdates)

  return (
    <dialog className="desktop-panel" ref={dialog} aria-modal="true" aria-labelledby="desktop-title"
      onCancel={onClose} onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="desk-body">
        <header>
          <div><h2 id="desktop-title">桌面设置与更新</h2>
            <p>Attention {settings?.appVersion} · {settings?.platform === 'darwin' ? 'macOS' : 'Windows'} {settings?.arch}</p>
          </div>
          <button className="btn btn-icon btn-ghost" aria-label="关闭" onClick={onClose}><X size={19}/></button>
        </header>
        {settings ? <>
          <section className="desk-ai" data-ai-mode={capabilities?.ai_mode} data-agent-route={capabilities?.agent_route}>
            {capabilities?.ai_mode && <p className="desk-note" role="status">
              {capabilities.ai_mode === 'custom'
                ? '自带密钥（BYOK）文本模型直连：文本问答与文本 Studio 使用你的模型配置；文件、目录、联网 Agent 在 BYOK 模式不可用'
                : capabilities.agent_available ? '云端中转引擎可用' : '云端 Agent 未启用，库内问答使用当前文本模型'}
              {capabilities.text_configured === false && ' · 文本模型未配置'}
              {capabilities.image_configured === false && ' · 图像模型未配置'}
              {capabilities.tts_configured === false && ' · 语音模型未配置'}
            </p>}
            <div className="desk-ai-head"><h3><Sparkles/>AI 服务</h3></div>
            <ByokAccountForm
              variant="desktop"
              extraPatch={settings ? { updateUrl: settings.updateUrl, autoCheckUpdates: autoCheck } : undefined}
              extraDirty={extraDirty}
              onDirtyChange={setFormDirty}
            />
          </section>
          <section>
            <div className="desk-row">
              <h3><HardDrive/>本地数据</h3>
              <button className="btn btn-ghost btn-sm" onClick={openDataDir}><FolderOpen size={15}/>打开数据目录</button>
            </div>
            <p>{settings.dataDir}</p>
          </section>
          <section data-desk-skin-section>
            <div className="desk-row"><h3><Palette/>外观与皮肤</h3></div>
            <Suspense fallback={<p className="desk-note">正在加载外观设置…</p>}><SkinPicker showHeader={false} /></Suspense>
          </section>
          <section>
            <div className="desk-row">
              <h3><RefreshCw/>软件更新</h3>
              <label className="desk-toggle"><input type="checkbox" checked={autoCheck} disabled={locked}
                onChange={e => { setAutoCheck(e.target.checked); setFeedback('') }}/>启动时检查更新</label>
            </div>
            <div className="desk-progress">
              <div className="desk-row">
                <strong>{status[phase]} {update?.latestVersion && ' · v' + update.latestVersion}</strong>
                {phase === 'downloading' && <b>{update?.percent}%</b>}
              </div>
              {phase === 'downloading' && <>
                <div role="progressbar" aria-label="更新下载进度" aria-valuenow={update?.percent}>
                  <div style={{ width: update?.percent + '%' }}/>
                </div>
                <p>{mb(update?.transferred)} / {mb(update?.total)} MiB</p>
              </>}
              {update?.notes && <p>{update.notes}</p>}
              {update?.error && <p role="alert">{update.error}</p>}
            </div>
            <div className="desk-row">
              <button className="btn btn-secondary" disabled={locked || formDirty || extraDirty} onClick={checkUpdates}>检查更新</button>
              {phase === 'available' && <button className="btn btn-primary" disabled={locked || formDirty || extraDirty} onClick={downloadUpdate}>
                <ArrowDownToLine size={15}/>下载更新</button>}
              {ready && <button className="btn btn-primary" disabled={locked || formDirty || extraDirty} onClick={installAndRestart}>
                <RotateCw size={15}/>重启并安装</button>}
            </div>
          </section>
        </> : <p className="desk-note" role="status">{error ? error : '正在读取桌面设置…'}</p>}
      </div>
    </dialog>
  )
}

export default function DesktopPanel({ onClose }: { onClose: () => void }) {
  return <DesktopBridgeProvider><DesktopPanelInner onClose={onClose} /></DesktopBridgeProvider>
}
