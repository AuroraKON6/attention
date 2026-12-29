import { useMemo } from 'react'
import { encodeQr, qrSvgPath } from './qrCode'

export function QrView({ text, size = 196, label = '扫码访问' }: { text: string; size?: number; label?: string }) {
  const matrix = useMemo(() => encodeQr(text), [text])
  const rendered = useMemo(() => (matrix ? qrSvgPath(matrix) : null), [matrix])
  if (!rendered) {
    return (
      <div className="sc-qr sc-qr--fallback" data-qr-code data-qr-error="too-long" role="img" aria-label="地址过长，无法生成二维码">
        <span>地址过长，请直接复制链接访问</span>
      </div>
    )
  }
  return (
    <div className="sc-qr" data-qr-code data-qr-version={matrix?.version} role="img" aria-label={label} style={{ width: size }}>
      <svg viewBox={`0 0 ${rendered.viewBoxSize} ${rendered.viewBoxSize}`} width={size} height={size} shapeRendering="crispEdges">
        <rect width={rendered.viewBoxSize} height={rendered.viewBoxSize} rx="0" fill="#ffffff" />
        <path d={rendered.path} transform="translate(4 4)" fill="#211b17" />
      </svg>
    </div>
  )
}

export default QrView
