import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Download, Maximize2, Minimize2, RefreshCw, ShieldCheck } from 'lucide-react'
import { studio } from '../../api/v3_studio'
import { Button } from '../../components/ui'
import { failText } from './read'
import '../../styles/studio-config.css'

type PreviewState = { blob: Blob; filename: string; url: string } | null

function isAbort(err: unknown) {
  return typeof err === 'object' && !!err && (err as { name?: string }).name === 'AbortError'
}

function saveHtml(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename || 'attention-website.html'
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 4000)
}

export function WebsitePreview({ workId, title }: { workId: string; title: string }) {
  const [data, setData] = useState<PreviewState>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [full, setFull] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const fullRef = useRef(false)
  fullRef.current = full

  useEffect(() => {
    const ac = new AbortController()
    let dead = false
    let object = ''
    setLoading(true)
    setError(null)
    setData(null)
    studio.exportHtml(workId, ac.signal).then((file) => {
      if (dead) return
      object = URL.createObjectURL(file.blob)
      setData({ blob: file.blob, filename: file.filename, url: object })
      setLoading(false)
    }, (err) => {
      if (dead || isAbort(err)) return
      setError(failText(err))
      setLoading(false)
    })
    return () => {
      dead = true
      ac.abort()
      if (object) URL.revokeObjectURL(object)
      setData(null)
      setFull(false)
    }
  }, [workId, attempt])

  useEffect(() => {
    if (!full) return
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopImmediatePropagation()
      setFull(false)
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [full])

  function download() {
    if (!data) return
    saveHtml(data.blob, data.filename || 'attention-website.html')
  }

  const frame = data ? (
    <iframe
      className="wp-frame"
      src={data.url}
      title={`${title} 网站预览`}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      loading="lazy"
    />
  ) : loading ? (
    <div className="wp-state" role="status">正在加载网站预览…</div>
  ) : (
    <div className="wp-state" role="alert">
      <span>网站预览加载失败：{error || '请稍后重试'}</span>
      <Button type="button" variant="soft" icon={<RefreshCw size={14} />} onClick={() => setAttempt((n) => n + 1)}>重试</Button>
    </div>
  )

  const tools = (
    <div className="wp-actions">
      <span className="wp-sandbox-badge" title="只允许脚本运行，隔离同源与顶层跳转">
        <ShieldCheck size={13} aria-hidden /> sandbox=allow-scripts
      </span>
      <Button type="button" variant="ghost" icon={full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        onClick={() => setFull((v) => !v)} disabled={!data}>
        {full ? '退出全屏' : '全屏预览'}
      </Button>
      <Button type="button" variant="soft" icon={<Download size={15} />} onClick={download} disabled={!data}>下载 HTML</Button>
    </div>
  )

  const body = (
    <div className="website-preview" data-website-id={workId}>
      <div className="wp-bar">
        <div className="wp-title">
          <span className="studio-kicker">互动网站</span>
          <strong>{title}</strong>
        </div>
        {tools}
      </div>
      <div className="wp-stage">{frame}</div>
    </div>
  )

  if (full) {
    return createPortal(
      <div className="wp-full" role="dialog" aria-modal="true" aria-label={`${title} 全屏网站预览`}>
        <header className="wp-full-head">
          <strong>{title}</strong>
          {tools}
        </header>
        <div className="wp-full-frame">{frame}</div>
      </div>,
      document.body,
    )
  }
  return body
}
