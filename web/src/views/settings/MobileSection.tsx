import { useMemo, useState } from 'react'
import { Copy, Smartphone, Wifi } from 'lucide-react'
import { useApp } from '../../state/app'
import { QrView } from './QrView'
import { Card, SettingRow, copyText } from './settingsUi'

function authServerAddress(): string {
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

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
}

export function MobileSection() {
  const { toast } = useApp()
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle')
  const origin = location.origin
  const scanUrl = `${origin}/#/learn`
  const authServer = useMemo(authServerAddress, [])
  const loopback = isLoopback(location.hostname)
  const https = location.protocol === 'https:'

  const copy = () => {
    void copyText(scanUrl).then((ok) => {
      setCopyState(ok ? 'ok' : 'fail')
      toast(ok ? '已复制移动端访问链接' : '复制失败，请长按网址手动复制')
      window.setTimeout(() => setCopyState('idle'), 1800)
    })
  }

  return (
    <div className="sc-stack">
      <Card
        title="手机与平板访问"
        desc="用手机或安卓平板浏览器扫码，即可在移动端打开同一个 Attention 笔记库。"
        icon={<Smartphone size={17} />}
        testId="mobile"
      >
        <div className="sc-mobile-layout">
          <div className="sc-mobile-qr-wrap">
            <QrView text={scanUrl} size={208} label={`扫码访问 ${scanUrl}`} />
            <span className="sc-qr-caption">扫码在手机浏览器打开</span>
          </div>
          <div className="sc-mobile-info">
            <SettingRow title="当前访问网址" desc="二维码由本机离线生成，不会向任何第三方服务发送网址。" stacked>
              <div className="sc-address-list">
                <div className="sc-address"><span>访问网址</span><code data-mobile-origin>{origin}</code></div>
                <div className="sc-address"><span>认证服务器</span><code data-mobile-auth>{authServer}</code></div>
              </div>
              <div className="sc-inline-actions">
                <button type="button" className="sc-btn sc-btn-accent" data-copy-mobile-link onClick={copy}>
                  <Copy size={14} />{copyState === 'ok' ? '已复制链接' : copyState === 'fail' ? '复制失败' : '复制链接'}
                </button>
                <span className="sc-hint">{https ? '当前为 HTTPS 安全连接' : '当前为 HTTP 连接'}</span>
              </div>
            </SettingRow>
            <div className="sc-note-box">
              <Wifi size={16} strokeWidth={1.8} aria-hidden />
              <div>
                <strong>局域网 / 公网连接说明</strong>
                {loopback ? (
                  <p>当前地址是本机回环地址（{location.hostname}），手机无法直接访问。请在启动服务时监听局域网地址，并改用电脑的局域网 IP 或公网域名打开本页后再扫码。</p>
                ) : (
                  <p>请确保手机与本机连接到同一个 Wi-Fi，或在公网 HTTPS 域名下访问；若开启了防火墙，请允许当前端口的局域网连接。</p>
                )}
                <p>移动端浏览器同样支持笔记阅读、全库检索、番茄钟与 FSRS-6 复习；桌面端才提供本地数据目录与系统钥匙串。</p>
              </div>
            </div>
          </div>
        </div>
      </Card>
    </div>
  )
}
