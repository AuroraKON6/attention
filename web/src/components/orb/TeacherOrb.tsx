import { lazy, Suspense, useCallback, useRef, useState, type CSSProperties } from 'react'
import { Palette } from 'lucide-react'
import { useApp } from '../../state/app'
import { cx } from '../../lib/format'
import { OrbCustomizer } from './OrbCustomizer'
import { resetOrbPrefs, saveOrbPrefs, useOrbPrefs, type OrbPrefs } from './orbPrefs'
import type { SignalOrbState } from './SignalOrb'
import './orb.css'

const SignalOrb = lazy(() => import('./SignalOrb').then((m) => ({ default: m.SignalOrb })))
const CrystalizedBall = lazy(() => import('./CrystalizedBall').then((m) => ({ default: m.CrystalizedBall })))
const Strands = lazy(() => import('./Strands').then((m) => ({ default: m.Strands })))

export interface TeacherOrbProps {
  size?: number
  state?: SignalOrbState
  level?: number
  customizable?: boolean
  className?: string
}

const STATE_ENERGY: Record<SignalOrbState, number> = { idle: 0.34, listening: 0.6, thinking: 0.58, speaking: 0.82 }

function OrbFallback({ color, highlight }: { color: string; highlight: string }) {
  return (
    <div
      className="orb-fallback-gradient"
      aria-hidden="true"
      style={{ '--orb-color': color, '--orb-highlight': highlight } as CSSProperties}
    />
  )
}

export function TeacherOrb({ size = 136, state = 'idle', level, customizable = false, className }: TeacherOrbProps) {
  const { me, theme } = useApp()
  const userId = me?.user_id ?? null
  const prefs = useOrbPrefs(userId)
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const onChange = useCallback(
    (patch: Partial<OrbPrefs>) => {
      saveOrbPrefs(userId, patch)
    },
    [userId],
  )
  const onReset = useCallback(() => {
    resetOrbPrefs(userId)
    setOpen(false)
  }, [userId])
  const onClose = useCallback(() => setOpen(false), [])

  const energy = level ?? STATE_ENERGY[state]
  const surfaceStyle = {
    '--orb-color': prefs.color,
    '--orb-highlight': prefs.highlight,
  } as CSSProperties

  return (
    <div
      className={cx('teacher-orb-shell', className)}
      data-orb-shell=""
      data-orb-skin={prefs.skin}
      data-orb-size={size < 80 ? 'sm' : 'lg'}
      style={{ width: size, height: size, ...surfaceStyle }}
    >
      <div className="teacher-orb-stage">
        <Suspense fallback={<OrbFallback color={prefs.color} highlight={prefs.highlight} />}>
          {prefs.skin === 'signal' && (
            <SignalOrb
              state={state}
              level={level}
              size={size}
              color={prefs.color}
              highlight={prefs.highlight}
              className="orb-skin"
            />
          )}
          {prefs.skin === 'crystal' && (
            <CrystalizedBall
              preset={prefs.crystalPreset}
              color={prefs.color}
              theme={theme === 'light' ? 'light' : 'dark'}
              size={0.86}
              state={state}
              level={level}
              className="orb-skin"
            />
          )}
          {prefs.skin === 'strands' && (
            <Strands
              color={prefs.color}
              accent={prefs.highlight}
              energy={energy}
              listening={state === 'listening' || state === 'speaking'}
              level={level}
              lightMode={false}
              glass
              interactive
              clickPulse
              className="orb-skin"
            />
          )}
        </Suspense>
      </div>
      {customizable && (
        <button
          ref={triggerRef}
          type="button"
          className="orb-customize-btn"
          aria-label="自定义光球外观"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <Palette size={size < 80 ? 11 : 14} strokeWidth={1.9} />
        </button>
      )}
      {customizable && open && (
        <OrbCustomizer
          prefs={prefs}
          onChange={onChange}
          onReset={onReset}
          onClose={onClose}
          anchorRef={triggerRef}
        />
      )}
    </div>
  )
}
