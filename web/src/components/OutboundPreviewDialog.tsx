import { useEffect, useState } from 'react'
import { ShieldCheck, X } from 'lucide-react'
import { v14, type OutboundPreview } from '../api/v14'
import { Button } from './ui'
import '../styles/outbound-preview.css'

/**
 * V14-21 same-source outbound confirmation. Previews the EXACT material (zero model
 * calls, zero quota) and hands the context_hash to the execution request. A 409
 * outbound_preview_stale from execution must re-mount this dialog to re-confirm.
 */
export default function OutboundPreviewDialog({ purpose, sourceRefs, target, query, scope, source,
  uploadIds, grantIds, webSearch, annotationId, notice, onConfirm, onCancel }: {
  purpose: string
  sourceRefs?: string[]
  target?: string
  query?: string
  scope?: string
  source?: string
  uploadIds?: string[]
  grantIds?: string[]
  webSearch?: boolean
  annotationId?: string
  notice?: string
  onConfirm: (contextHash: string, preview: OutboundPreview) => void
  onCancel: () => void
}) {
  const [preview, setPreview] = useState<OutboundPreview | null>(null)
  const [error, setError] = useState('')
  const [nonce, setNonce] = useState(0)
  const refsKey = sourceRefs?.join(',') ?? ''
  const toolsKey = `${(uploadIds ?? []).join(',')}|${(grantIds ?? []).join(',')}|${webSearch ? 1 : 0}|${annotationId ?? ''}`

  useEffect(() => {
    let alive = true
    setError('')
    setPreview(null)
    v14.outboundPreview({
      purpose, source_refs: sourceRefs, target, query, scope, source,
      upload_ids: uploadIds, grant_ids: grantIds, web_search: webSearch, annotation_id: annotationId,
    }).then(
      (p) => { if (alive) setPreview(p) },
      () => { if (alive) setError('预览失败，请重试。') },
    )
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce, purpose, target, query, scope, source, refsKey, toolsKey])

  return (
    <div className="outbound-overlay" role="dialog" aria-modal="true" aria-label="外发内容确认" data-outbound-preview>
      <div className="outbound-sheet">
        <header className="outbound-head">
          <h2><ShieldCheck size={17} aria-hidden /> 外发内容确认</h2>
          <Button variant="ghost" aria-label="取消外发" icon={<X size={16} />} onClick={onCancel} />
        </header>
        <p className="outbound-note">{notice ?? '以下内容将发送给外部模型。确认前不会调用模型或扣量。'}</p>
        {error ? (
          <div className="outbound-error" role="alert">
            {error}
            <Button variant="soft" size="sm" onClick={() => setNonce((n) => n + 1)}>重试</Button>
          </div>
        ) : !preview ? (
          <p className="outbound-loading" role="status">正在生成同源预览…</p>
        ) : (
          <>
            <dl className="outbound-grid" data-outbound-summary>
              <div><dt>用途</dt><dd>{preview.purpose}</dd></div>
              <div><dt>目标服务</dt><dd data-outbound-service>{preview.service}</dd></div>
              <div><dt>版本</dt><dd>{preview.version}</dd></div>
              <div><dt>字符数</dt><dd data-outbound-chars>{preview.chars}</dd></div>
              <div><dt>图片</dt><dd>{preview.images} 张</dd></div>
              <div><dt>语音字符</dt><dd>{preview.speech_chars}</dd></div>
              <div><dt>context_hash</dt><dd className="outbound-hash" data-outbound-hash>{preview.context_hash.slice(0, 12)}…</dd></div>
            </dl>
            <div className="outbound-actions">
              <Button variant="ghost" onClick={onCancel}>取消</Button>
              <Button variant="primary" data-outbound-confirm onClick={() => onConfirm(preview.context_hash, preview)}>
                确认外发
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
