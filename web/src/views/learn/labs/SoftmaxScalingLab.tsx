import { useState } from 'react'
import { Finding, LabPanel, Slider } from './controls'
import type { LabProps } from './registry'
import { softmaxExperiment } from './softmax'

function percent(p: number) {
  if (p < 0.0005) return '<0.1%'
  if (p > 0.9995) return '>99.9%'
  return `${(p * 100).toFixed(1)}%`
}

export default function SoftmaxScalingLab(props: LabProps) {
  const [dimension, setDimension] = useState(64)
  const [scaled, setScaled] = useState(true)
  const { probabilities, logits, entropy, sensitivity } = softmaxExperiment(dimension, scaled)
  const peak = percent(Math.max(...probabilities))
  const health = percent(sensitivity)
  const tone = sensitivity < 0.1 ? 'blind' : sensitivity < 0.5 ? 'fading' : 'solid'
  const title = { blind: '梯度饱和', fading: '梯度减弱', solid: '梯度健康' }[tone]
  const hint = scaled
    ? '缩放抵消了维度的影响。关闭缩放，再把维度拉到 128。'
    : tone === 'blind'
      ? '权重几乎全压在一项上，分数微调很难改变结果。试试开启缩放。'
      : '维度越大，分数差距越大，概率越集中。'

  return (
    <LabPanel
      {...props}
      observation={`我在 Softmax 实验中设 d_k=${dimension}，${scaled ? '开启 √d_k 缩放' : '关闭缩放'}，最高概率 ${peak}，熵 ${entropy.toFixed(3)} bit，梯度健康度 ${health}（${title}）`}
    >
      <div className="lab-row">
        <strong>分数与注意力权重</strong>
        <span className="lab-metric">熵 <b className="mono">{entropy.toFixed(3)} bit</b></span>
      </div>
      <svg
        className={`lab-probs lab-${tone}`} width="100%" height="148" role="img"
        aria-label={logits.map((z, i) => `分数 ${z.toFixed(2)} 对应概率 ${percent(probabilities[i])}`).join('，')}
      >
        {[24, 72, 120].map((y) => <line key={y} x1="0" x2="100%" y1={y} y2={y} stroke="var(--line)" />)}
        {probabilities.map((p, i) => {
          const x = `${10 + i * 20}%`
          const y = 120 - p * 96
          return (
            <g key={i} textAnchor="middle">
              <rect x={`${5 + i * 20}%`} width="10%" y={y} height={p * 96} rx="4"
                fill={i === 0 && !scaled ? 'var(--lab-color)' : 'var(--accent)'} opacity={i === 0 ? 1 : 0.55} />
              <text x={x} y={y - 8} fill="var(--text)">{percent(p)}</text>
              <text x={x} y={139} fill="var(--text-2)">{logits[i].toFixed(2)}</text>
            </g>
          )
        })}
      </svg>
      <div className={`lab-sensitivity lab-${tone}`}>
        <div className="lab-row">
          <span>梯度健康度</span>
          <b className="mono">{health}</b>
        </div>
        <div className="lab-track"><div style={{ width: `${100 * sensitivity}%` }} /></div>
      </div>
      <Finding tone={tone} title={title}>{hint}</Finding>
      <div>
        <Slider label="维度 dₖ" min={4} max={128} value={dimension} onChange={setDimension} />
        <button
          className="lab-row lab-switch" type="button" role="switch" aria-checked={scaled}
          onClick={() => setScaled(!scaled)}
        >
          除以 √dₖ
          <span aria-hidden />
        </button>
      </div>
    </LabPanel>
  )
}
