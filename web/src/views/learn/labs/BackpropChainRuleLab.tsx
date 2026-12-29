import { useLayoutEffect, useRef, useState } from 'react'
import { RotateCcw, StepForward } from 'lucide-react'
import { Button, Segmented } from '../../../components/ui'
import { Finding, LabPanel, Slider } from './controls'
import { backprop, initialBackprop, stepBackprop, type BackpropState } from './backprop'
import type { LabProps } from './registry'
import './backprop.css'

type Values = ReturnType<typeof backprop>
const activations = { relu: 'ReLU', sigmoid: 'Sigmoid' }

function fmt(value: number, digits = 3) {
  if (!value) return '0'
  if (Math.abs(value) < 10 ** -digits) return value.toExponential(1)
  return String(+value.toFixed(digits))
}

function Flow({ transform, length, gradient }: { transform: string; length: number; gradient?: number }) {
  const reverse = gradient !== undefined
  const intensity = reverse ? 1 - Math.exp(-Math.abs(gradient)) : 0.6
  const width = reverse ? 1 + 4 * intensity : 2
  const color = reverse ? 'var(--bp-reverse)' : 'var(--bp-forward)'
  return (
    <g transform={transform} color={color} opacity={gradient === 0 ? 0.25 : 0.55 + 0.45 * intensity}>
      <path d={`M0 0H${length - 4}`} stroke="currentColor" strokeWidth={width} strokeDasharray={gradient === 0 ? '3 3' : undefined} />
      <path d={`M${length} 0l-8 -5v10Z`} fill="currentColor" />
      {gradient !== 0 && (
        <path className="bp-trace" d={`M0 0H${length - 5}`} stroke="white" strokeWidth={width * 0.65} />
      )}
    </g>
  )
}

function ChainGraph({ state, g }: { state: BackpropState; g: Values }) {
  const ref = useRef<HTMLDivElement>(null)
  const [vertical, setVertical] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current!
    const resize = () => setVertical(el.clientWidth < 530)
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const nodes = [
    { name: 'x', op: '输入', value: state.x, rule: '∂L/∂z₁ · w₁', grad: g.dL_dz1 * state.w1 },
    { name: 'z₁', op: 'w₁x + b₁', value: g.z1, rule: '∂L/∂a₁ · f′(z₁)', grad: g.dL_dz1 },
    { name: 'a₁', op: activations[state.activation] + '(z₁)', value: g.a1, rule: '∂L/∂ŷ · w₂', grad: g.dL_da1 },
    { name: 'ŷ', op: 'w₂a₁', value: g.yHat, rule: 'ŷ − y', grad: g.dL_dyHat },
    { name: 'L', op: '½(ŷ − y)²', value: g.L, rule: '反传起点', grad: 1 },
  ]
  const alt = nodes.map(({ name, value, grad }) => `${name} = ${fmt(value)}，∂L/∂${name} = ${fmt(grad)}`).join('。')
  return (
    <div className="bp-graph" ref={ref}>
      <div className="bp-legend">
        <span>前向计算 {vertical ? '↓' : '→'}</span>
        <span>{vertical ? '↑' : '←'} 反向梯度 · 线宽表示绝对值</span>
      </div>
      <svg role="img" aria-label={alt} viewBox={vertical ? '0 0 320 350' : '0 0 760 156'} textAnchor="middle">
        {nodes.map(({ name, op, value, rule, grad }, i) => (
          <g key={name} transform={vertical ? `translate(2 ${2 + i * 74})` : `translate(${2 + i * 159} 2)`}>
            {i < 4 && (
              <>
                <Flow transform={vertical ? 'translate(90 50) rotate(90)' : 'translate(120 40)'} length={vertical ? 24 : 39} />
                <Flow transform={vertical ? 'translate(230 74) rotate(-90)' : 'translate(159 114) rotate(180)'}
                  length={vertical ? 24 : 39} gradient={grad} />
              </>
            )}
            <rect width={vertical ? 316 : 120} height={vertical ? 50 : 152} rx="13" className="bp-node" />
            <path d={vertical ? 'M191 8v34' : 'M10 75h100'} stroke="var(--line-strong)" />
            <text x={vertical ? 50 : 60} y={vertical ? 21 : 24} className="bp-symbol">{name}</text>
            <text x={vertical ? 50 : 60} y={vertical ? 40 : 46} className="bp-op">{op}</text>
            <text x={vertical ? 140 : 60} y={vertical ? 32 : 67} className="bp-value">{fmt(value)}</text>
            <text x={vertical ? 252 : 60} y={vertical ? 20 : 96} className="bp-partial">∂L/∂{name}</text>
            {!vertical && <text x="60" y="117" className="bp-op">{rule}</text>}
            <text x={vertical ? 252 : 60} y={vertical ? 40 : 140} className="bp-grad">{fmt(grad)}</text>
          </g>
        ))}
      </svg>
    </div>
  )
}

function Product({ state, g, selected, select }: {
  state: BackpropState; g: Values; selected: number; select: (i: number) => void
}) {
  const prefix = [g.dL_dyHat, state.w2, g.da1_dz1]
  const terms = [
    { name: 'w₁', value: g.dL_dw1, formula: '(ŷ − y) · w₂ · f′(z₁) · x', factors: [...prefix, state.x] },
    { name: 'b₁', value: g.dL_db1, formula: '(ŷ − y) · w₂ · f′(z₁)', factors: prefix },
    { name: 'w₂', value: g.dL_dw2, formula: '(ŷ − y) · a₁', factors: [g.dL_dyHat, g.a1] },
  ]
  const { name, formula, factors, value } = terms[selected]
  const product = factors.map((v) => v < 0 ? `(${fmt(v)})` : fmt(v)).join(' × ')
  return (
    <div className="bp-product">
      <div className="bp-targets" role="group" aria-label="选择要拆解的梯度">
        {terms.map((term, i) => (
          <button type="button" key={term.name} aria-pressed={selected === i} onClick={() => select(i)}>
            ∂L/∂{term.name} <b className="mono">{fmt(term.value)}</b>
          </button>
        ))}
      </div>
      <div className="bp-equality">
        <span>∂L/∂{name} = {formula}</span>
        <span>{product} ≈ <b>{fmt(value)}</b></span>
      </div>
    </div>
  )
}

export default function BackpropChainRuleLab(props: LabProps) {
  const [state, setState] = useState(initialBackprop)
  const [previous, setPrevious] = useState<number>()
  const [selected, select] = useState(0)
  const { activation, x, w1, b1, w2, y } = state
  const g = backprop(state)
  const lr = 0.05
  const update = (changes: Partial<BackpropState>) => {
    setState({ ...state, ...changes })
    setPrevious(undefined)
  }
  const step = () => {
    const { state: next, lossBefore } = stepBackprop(state, lr)
    setState(next)
    setPrevious(lossBefore)
  }
  const alert = g.deadRelu ? 'Dead ReLU' : g.saturated ? 'Sigmoid 梯度饱和' : ''
  const loss = (previous === undefined ? '' : fmt(previous, 5) + ' → ') + fmt(g.L, 5)
  const observation = [
    `反向传播实验（${activations[activation]}），x=${fmt(x)}，w₁=${fmt(w1)}，b₁=${fmt(b1)}，w₂=${fmt(w2)}，目标 y=${fmt(y)}`,
    `z₁=${fmt(g.z1)}，a₁=${fmt(g.a1)}，ŷ=${fmt(g.yHat)}，Loss: ${loss}（η=${lr}）`,
    `∂L/∂ŷ=${fmt(g.dL_dyHat)}，∂L/∂a₁=${fmt(g.dL_da1)}，∂L/∂z₁=${fmt(g.dL_dz1)}`,
    `∂L/∂w₁=${fmt(g.dL_dw1)}，∂L/∂b₁=${fmt(g.dL_db1)}，∂L/∂w₂=${fmt(g.dL_dw2)}，${alert || '无警报'}`,
  ].join('。')

  return (
    <LabPanel {...props} observation={observation} askLabel="把当前反向传播现象发给导师讲解">
      <div className="lab-row">
        <Segmented<BackpropState['activation']>
          label="激活函数" size="sm" value={activation}
          options={[{ value: 'relu', label: 'ReLU' }, { value: 'sigmoid', label: 'Sigmoid' }]}
          onChange={(activation) => update({ activation })}
        />
        <output className="lab-metric bp-loss" aria-live="polite">Loss: <b className="mono">{loss}</b></output>
      </div>
      <ChainGraph state={state} g={g} />
      <Product state={state} g={g} selected={selected} select={select} />
      <div className="bp-sliders">
        {(['x', 'w1', 'w2', 'y'] as const).map((key) => {
          const bound = Math.max(2, Math.ceil(Math.abs(state[key])))
          return <Slider key={key} label={key === 'y' ? '目标 y' : key} min={-bound} max={bound} step={0.001}
            value={state[key]} display={fmt(state[key])} onChange={(v) => update({ [key]: v })} />
        })}
      </div>
      {alert && (
        <Finding title={alert} tone={g.deadRelu ? 'blind' : 'fading'}>
          {g.deadRelu
            ? 'z₁ ≤ 0，这个样本的激活值和参数梯度都为 0。调节 x 或 w₁，让 z₁ 回到正区间。'
            : `f′(z₁) ≈ ${fmt(g.da1_dz1, 4)} < 0.05，传回第一层的梯度被压小了。试着让 z₁ 靠近 0。`}
        </Finding>
      )}
      <div className="lab-row lab-actions">
        <Button size="sm" variant="primary" icon={<StepForward size={14} />} onClick={step}>
          执行 1 步反向传播更新
        </Button>
        <span className="lab-caption">η = {lr} · b₁ = {fmt(b1)}</span>
        <Button size="sm" variant="ghost" icon={<RotateCcw size={14} />} onClick={() => { update(initialBackprop); select(0) }}>
          重置
        </Button>
      </div>
    </LabPanel>
  )
}
