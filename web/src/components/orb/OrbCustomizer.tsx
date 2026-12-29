import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { useEscape } from '../../lib/shortcuts'
import { CRYSTAL_PRESET_CHOICES, ORB_SCHEMES, ORB_SKINS, type OrbPrefs } from './orbPrefs'

interface Props {
  prefs: OrbPrefs
  onChange: (patch: Partial<OrbPrefs>) => void
  onReset: () => void
  onClose: () => void
  /** Trigger button that anchors the floating panel. */
  anchorRef: RefObject<HTMLButtonElement | null>
}

function lighten(hex: string, t: number): string {
  const raw = hex.replace('#', '')
  if (raw.length !== 6) return '#ffffff'
  const n = parseInt(raw, 16)
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v + (255 - v) * t))
  return '#' + ch.map((v) => v.toString(16).padStart(2, '0')).join('')
}

export function OrbCustomizer({ prefs, onChange, onReset, onClose, anchorRef }: Props) {
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
  useEscape(true, onClose)

  useLayoutEffect(() => {
    const place = () => {
      const anchor = anchorRef.current?.getBoundingClientRect()
      const panel = panelRef.current
      if (!anchor || !panel) return
      const w = panel.offsetWidth || 276
      const h = panel.offsetHeight || 380
      const pad = 10
      const clampY = (y: number) => Math.max(pad, Math.min(y, window.innerHeight - h - pad))
      const shell = anchorRef.current?.closest('[data-orb-shell]')?.getBoundingClientRect() ?? anchor
      const host = anchorRef.current?.closest('.teacher-intro, .teacher-card, .dock')?.getBoundingClientRect() ?? shell
      const midY = clampY(shell.top + shell.height / 2 - h / 2)
      let left: number
      let top: number
      if (host.right + 14 + w <= window.innerWidth - pad) {
        left = host.right + 14
        top = midY
      } else if (host.left - 14 - w >= pad) {
        left = host.left - 14 - w
        top = midY
      } else {
        left = Math.max(pad, Math.min(anchor.left + anchor.width / 2 - w / 2, window.innerWidth - w - pad))
        top = anchor.bottom + 10
        if (top + h > window.innerHeight - pad) top = Math.max(pad, anchor.top - h - 10)
      }
      setPos({ top, left })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [anchorRef, prefs.skin, prefs.crystalPreset])

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return
      onClose()
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [anchorRef, onClose])

  const pickPreset = (id: OrbPrefs['crystalPreset']) => {
    const preset = CRYSTAL_PRESET_CHOICES.find((p) => p.id === id)
    if (!preset) return
    onChange({ crystalPreset: preset.id, color: preset.color.toLowerCase(), highlight: lighten(preset.color, 0.55) })
  }

  return createPortal(
    <div
      ref={panelRef}
      className="orb-customizer"
      role="dialog"
      aria-label="光球外观"
      data-orb-customizer=""
      style={{ top: pos.top, left: pos.left }}
    >
      <div className="orb-customizer-head">
        <span className="orb-customizer-title">光球外观</span>
        <div className="orb-customizer-actions">
          <button type="button" className="orb-customizer-reset" data-orb-reset="" onClick={onReset}>
            恢复默认
          </button>
          <button type="button" className="orb-customizer-close" aria-label="关闭调色板" onClick={onClose}>
            <X size={13} strokeWidth={2} />
          </button>
        </div>
      </div>

      <div className="orb-customizer-label">皮肤</div>
      <div className="orb-skin-grid" role="radiogroup" aria-label="光球皮肤">
        {ORB_SKINS.map((skin) => (
          <button
            key={skin.id}
            type="button"
            role="radio"
            aria-checked={prefs.skin === skin.id}
            data-skin={skin.id}
            className={`orb-skin-btn${prefs.skin === skin.id ? ' is-active' : ''}`}
            onClick={() => onChange({ skin: skin.id })}
          >
            <span
              className={`orb-skin-preview is-${skin.id}`}
              aria-hidden="true"
              style={{ '--p-color': prefs.color, '--p-highlight': prefs.highlight } as CSSProperties}
            />
            <span className="orb-skin-text">
              <strong>{skin.label}</strong>
              <small>{skin.hint}</small>
            </span>
          </button>
        ))}
      </div>

      <div className="orb-customizer-label">精选配色</div>
      <div className="orb-swatch-row" role="radiogroup" aria-label="精选配色">
        {ORB_SCHEMES.map((scheme) => {
          const active = prefs.color === scheme.color && prefs.highlight === scheme.highlight
          return (
            <button
              key={scheme.id}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={scheme.label}
              title={scheme.label}
              data-scheme={scheme.id}
              className={`orb-swatch${active ? ' is-active' : ''}`}
              style={{ background: `radial-gradient(circle at 34% 30%, ${scheme.highlight}, ${scheme.color} 78%)` }}
              onClick={() => onChange({ color: scheme.color, highlight: scheme.highlight })}
            />
          )
        })}
      </div>

      <div className="orb-customizer-colors">
        <label className="orb-color-field">
          <span>主色</span>
          <input
            type="color"
            value={prefs.color}
            data-color-input="color"
            aria-label="自定义主色"
            onChange={(e) => onChange({ color: e.target.value.toLowerCase() })}
          />
        </label>
        <label className="orb-color-field">
          <span>高光</span>
          <input
            type="color"
            value={prefs.highlight}
            data-color-input="highlight"
            aria-label="自定义高光色"
            onChange={(e) => onChange({ highlight: e.target.value.toLowerCase() })}
          />
        </label>
      </div>

      {prefs.skin === 'crystal' && (
        <>
          <div className="orb-customizer-label">晶格预设</div>
          <div className="orb-preset-grid" role="radiogroup" aria-label="晶格预设">
            {CRYSTAL_PRESET_CHOICES.map((preset) => (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={prefs.crystalPreset === preset.id}
                data-crystal-preset={preset.id}
                className={`orb-preset${prefs.crystalPreset === preset.id ? ' is-active' : ''}`}
                onClick={() => pickPreset(preset.id)}
              >
                <i style={{ background: preset.color }} aria-hidden="true" />
                {preset.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>,
    document.body,
  )
}
