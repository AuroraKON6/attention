import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { MessageCircleQuestion } from 'lucide-react'
import { speechSeconds } from '../../../lib/format'
import type { LabProps } from './registry'
import './labs.css'

export type Tone = 'solid' | 'fading' | 'blind'

export function LabPanel({ node, onAskTutor, observation, askLabel, children }: LabProps & {
  observation: string
  askLabel?: string
  children: ReactNode
}) {
  const text = `${observation}。请结合活笔记「${node.concept_key.slice(0, 40)}」解释原因。`
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    panel.current?.scrollIntoView({ block: 'nearest' })
  }, [])

  return (
    <div className="lab-panel" ref={panel}>
      {children}
      <button className="lab-ask" type="button" onClick={() => onAskTutor(text)}>
        <MessageCircleQuestion size={15} strokeWidth={1.8} aria-hidden />
        {askLabel ?? '把当前实验现象发给导师讲解'}
        <span>用量 {speechSeconds(text)} 秒</span>
      </button>
    </div>
  )
}

export function Slider({ label, value, min, max, step = 1, display, onChange }: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  display?: string
  onChange: (value: number) => void
}) {
  return (
    <label className="lab-slider">
      {label}
      <input
        type="range" min={min} max={max} step={step} value={value}
        aria-label={label} aria-valuetext={display}
        style={{ backgroundImage: `linear-gradient(to right, var(--accent) ${100 * (value - min) / (max - min)}%, var(--line-strong) 0)` }}
        onChange={(e) => onChange(e.currentTarget.valueAsNumber)}
      />
      <span className="mono">{display ?? value}</span>
    </label>
  )
}

export function Finding({ tone, title, children }: { tone: Tone; title: string; children: ReactNode }) {
  return (
    <p className={`lab-finding lab-${tone}`} role="status">
      <strong>{title}</strong>{children}
    </p>
  )
}
