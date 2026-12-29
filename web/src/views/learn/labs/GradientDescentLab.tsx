import { useEffect, useMemo, useRef, useState } from 'react'
import { Pause, Play, RotateCcw, StepForward } from 'lucide-react'
import { Button, Segmented } from '../../../components/ui'
import { useApp } from '../../../state/app'
import { Finding, LabPanel, Slider, type Tone } from './controls'
import { criticalRate, forecast, loss, MAX_STEPS, trajectory, type Terrain } from './descent'
import type { LabProps } from './registry'

const findings = {
  steady: ['solid', '稳步收敛', '小球靠近谷底，提高 η 试试能否翻到另一侧。'],
  slow: ['fading', '学习率过小', '每步只挪一点，提高 η 能加快下降。'],
  oscillating: ['solid', '震荡收敛', '小球越过谷底，摆幅逐渐缩小。'],
  cycling: ['fading', '持续震荡', '小球难以停在谷底，试着调低 η。'],
  diverging: ['blind', '震荡发散', '步子太大，小球越摆越远。调低 η 再试。'],
} as const

function format(x: number) {
  if (x === 0) return '0'
  return Math.abs(x) >= 1000 || Math.abs(x) < 0.001 ? x.toExponential(1) : String(+x.toFixed(3))
}

function draw(canvas: HTMLCanvasElement, path: number[], terrain: Terrain, tone: Tone) {
  const ctx = canvas.getContext('2d')
  if (!ctx || !canvas.clientWidth) return
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  const ratio = window.devicePixelRatio
  canvas.width = Math.round(width * ratio)
  canvas.height = Math.round(height * ratio)
  ctx.scale(ratio, ratio)
  const style = getComputedStyle(canvas)
  const color = (name: string) => style.getPropertyValue(`--${name}`).trim()
  const ink = color(tone === 'solid' ? 'accent' : tone)

  // Expand both axes together so even the most divergent iterate remains on the curve.
  const bound = Math.max(2, ...path.map((x) => Math.abs(x) * 1.08))
  const bottom = height - 23
  const px = (x: number) => width / 2 + (x / bound) * (width / 2 - 20)
  const py = (x: number) => bottom - (loss(x, terrain) / loss(bound, terrain)) * (bottom - 8)

  ctx.font = `11px ${color('font-mono')}`
  ctx.fillStyle = color('text-2')
  ctx.textAlign = 'center'
  ctx.strokeStyle = color('line-strong')
  for (const x of [-bound, 0, bound]) {
    ctx.fillText(format(x), px(x), height - 5, 40)
    ctx.beginPath()
    ctx.moveTo(px(x), 8)
    ctx.lineTo(px(x), bottom)
    ctx.stroke()
  }
  ctx.beginPath()
  ctx.moveTo(px(-bound), bottom)
  ctx.lineTo(px(bound), bottom)
  ctx.stroke()

  ctx.beginPath()
  for (let i = 0; i <= width; i++) {
    const x = bound * (2 * i / width - 1)
    ctx.lineTo(px(x), py(x))
  }
  ctx.strokeStyle = color('text-2')
  ctx.lineWidth = 1.6
  ctx.stroke()
  ctx.lineTo(px(bound), bottom)
  ctx.lineTo(px(-bound), bottom)
  ctx.fillStyle = color('accent-softer')
  ctx.fill()

  ctx.beginPath()
  for (const x of path) ctx.lineTo(px(x), py(x))
  ctx.setLineDash([4, 3])
  ctx.strokeStyle = ink
  ctx.stroke()
  ctx.setLineDash([])
  path.forEach((x, index) => {
    const current = index === path.length - 1
    ctx.beginPath()
    ctx.arc(px(x), py(x), current ? 6 : 3, 0, 2 * Math.PI)
    ctx.fillStyle = current ? ink : color('surface')
    ctx.strokeStyle = current ? color('surface') : ink
    ctx.fill()
    ctx.stroke()
  })
}

export default function GradientDescentLab(props: LabProps) {
  const { theme } = useApp()
  const canvas = useRef<HTMLCanvasElement>(null)
  const [terrain, setTerrain] = useState<Terrain>('convex')
  const [rate, setRate] = useState(0.18)
  const [momentum, setMomentum] = useState(0)
  const [step, setStep] = useState(3)
  const [playing, setPlaying] = useState(false)
  const path = useMemo(() => trajectory(terrain, rate, momentum, step), [terrain, rate, momentum, step])
  const trend = useMemo(() => forecast(terrain, rate, momentum), [terrain, rate, momentum])
  const [tone, title, hint] = findings[trend]
  const x = path[step]
  const value = format(loss(x, terrain))
  const shape = terrain === 'convex' ? '凸函数' : '非凸函数'
  const limit = criticalRate(momentum).toFixed(2)

  useEffect(() => {
    const el = canvas.current!
    const observer = new ResizeObserver(() => draw(el, path, terrain, tone))
    observer.observe(el)
    return () => observer.disconnect()
  }, [theme, path, terrain, tone])

  useEffect(() => {
    if (!playing) return
    if (step === MAX_STEPS) {
      setPlaying(false)
      return
    }
    const timer = window.setTimeout(() => setStep(step + 1), 550)
    return () => window.clearTimeout(timer)
  }, [playing, step])

  function seek(next: number) {
    setPlaying(false)
    setStep(next)
  }

  return (
    <LabPanel
      {...props}
      observation={`我在梯度下降实验里选了${shape}，学习率 η=${rate}，动量 β=${momentum}，第 ${step} 步损失为 ${value}，预计${title}`}
    >
      <div className="lab-row">
        <Segmented<Terrain>
          label="损失地形" size="sm" value={terrain}
          options={[{ value: 'convex', label: '凸函数' }, { value: 'double', label: '非凸函数' }]}
          onChange={(next) => { setPlaying(false); setTerrain(next) }}
        />
        <span className="lab-metric">损失 L(x) <b className="mono">{value}</b></span>
      </div>
      <canvas
        ref={canvas} className="lab-terrain" role="img"
        aria-label={`${shape}损失曲线，第 ${step} 步参数 x 为 ${format(x)}，损失为 ${value}`}
      />
      <Finding tone={tone} title={title}>
        {terrain === 'convex' && trend === 'steady' ? `小球靠近谷底。当前动量下，η 的临界值是 ${limit}。` : hint}
      </Finding>
      <div>
        <Slider label="学习率 η" value={rate} min={0.01} max={1.2} step={0.01} display={rate.toFixed(2)}
          onChange={(v) => { setPlaying(false); setRate(v) }} />
        <Slider label="动量 β" value={momentum} min={0} max={0.9} step={0.05} display={momentum.toFixed(2)}
          onChange={(v) => { setPlaying(false); setMomentum(v) }} />
        <Slider label="步数" value={step} min={0} max={MAX_STEPS} onChange={seek} />
      </div>
      <div className="lab-row lab-actions">
        <Button size="sm" icon={<StepForward size={14} />} onClick={() => seek(step + 1)} disabled={step === MAX_STEPS}>
          走一步
        </Button>
        <Button
          size="sm" variant="soft" icon={playing ? <Pause size={14} /> : <Play size={14} />}
          onClick={() => {
            if (step === MAX_STEPS) setStep(0)
            setPlaying(!playing)
          }}
        >
          {playing ? '暂停' : '自动播放'}
        </Button>
        <Button size="sm" variant="ghost" icon={<RotateCcw size={14} />} onClick={() => seek(0)}>重置</Button>
      </div>
    </LabPanel>
  )
}
