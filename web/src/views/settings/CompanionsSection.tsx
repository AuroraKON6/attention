import type { CSSProperties } from 'react'
import { RotateCcw, Smile } from 'lucide-react'
import { openMembershipModal } from '../../lib/paywall'
import {
  CRYSTAL_PRESET_CHOICES, ORB_SCHEMES, ORB_SKINS,
  resetOrbPrefs, saveOrbPrefs, useOrbPrefs,
  type OrbPrefs, type OrbSkin,
} from '../../components/orb/orbPrefs'
import { useApp } from '../../state/app'
import { Card, SettingRow, Switch } from './settingsUi'

function lighten(hex: string, t: number): string {
  const raw = hex.replace('#', '')
  if (raw.length !== 6) return '#ffffff'
  const n = parseInt(raw, 16)
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v + (255 - v) * t))
  return '#' + ch.map((v) => v.toString(16).padStart(2, '0')).join('')
}

export function CompanionsSection() {
  const app = useApp()
  const userId = app.authUser?.user_id ?? app.me?.user_id ?? null
  const prefs = useOrbPrefs(userId)
  const patch = (next: Partial<OrbPrefs>) => { saveOrbPrefs(userId, next) }

  const toggleCompanion = (next: boolean) => {
    if (next && app.aiRequiresMembership) {
      openMembershipModal({ feature: 'AI 语音伴学' })
      return
    }
    app.setCompanion(next)
  }

  const pickPreset = (presetId: OrbPrefs['crystalPreset']) => {
    const preset = CRYSTAL_PRESET_CHOICES.find((item) => item.id === presetId)
    if (!preset) return
    patch({ crystalPreset: preset.id, color: preset.color.toLowerCase(), highlight: lighten(preset.color, 0.55) })
  }

  return (
    <div className="sc-stack">
      <Card title="陪学模式" desc="在阅读与复习时显示伴学导师和动态光球；关闭时不建立连接。" icon={<Smile size={17} />} testId="companions">
        <SettingRow title="启用陪学模式" desc="开启后可随时在伴学面板中展开导师、语音与光球外观调色板。">
          <Switch label="陪学模式" testId="companion-switch" checked={app.companion} onChange={toggleCompanion} />
        </SettingRow>
      </Card>

      <Card
        title="动态光球皮肤"
        desc="选择伴学光球的造型与配色，修改会实时预览并保存到当前账号。"
        icon={<span className="sc-orb-mini" style={{ ['--c1' as string]: prefs.color, ['--c2' as string]: prefs.highlight }} aria-hidden />}
        actions={
          <button type="button" className="sc-btn" onClick={() => resetOrbPrefs(userId)}>
            <RotateCcw size={14} />恢复默认
          </button>
        }
        testId="orb-prefs"
      >
        <div className="sc-orb-layout">
          <div
            className="sc-orb-preview"
            data-orb-preview
            data-orb-skin={prefs.skin}
            style={{ ['--c1' as string]: prefs.color, ['--c2' as string]: prefs.highlight } as CSSProperties}
            aria-hidden
          >
            <span className="sc-orb-core" />
            <small>{ORB_SKINS.find((item) => item.id === prefs.skin)?.label ?? '动态光球'}</small>
          </div>
          <div className="sc-orb-controls">
            <div className="sc-field-label">皮肤造型</div>
            <div className="sc-skin-row" role="radiogroup" aria-label="光球皮肤">
              {ORB_SKINS.map((skin) => (
                <button
                  key={skin.id}
                  type="button"
                  role="radio"
                  aria-checked={prefs.skin === skin.id}
                  data-orb-skin-id={skin.id}
                  className={`sc-skin-chip${prefs.skin === skin.id ? ' is-active' : ''}`}
                  onClick={() => patch({ skin: skin.id as OrbSkin })}
                >
                  <span className={`sc-orb-dot is-${skin.id}`} style={{ ['--c1' as string]: prefs.color, ['--c2' as string]: prefs.highlight }} aria-hidden />
                  <span><strong>{skin.label}</strong><small>{skin.hint}</small></span>
                </button>
              ))}
            </div>

            <div className="sc-field-label">精选配色</div>
            <div className="sc-swatch-row" role="radiogroup" aria-label="精选配色">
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
                    data-orb-scheme={scheme.id}
                    className={`sc-swatch${active ? ' is-active' : ''}`}
                    style={{ background: `radial-gradient(circle at 34% 30%, ${scheme.highlight}, ${scheme.color} 78%)` }}
                    onClick={() => patch({ color: scheme.color, highlight: scheme.highlight })}
                  />
                )
              })}
            </div>

            <div className="sc-color-fields">
              <label className="sc-color-field">
                <span>自定义主色</span>
                <input type="color" value={prefs.color} data-orb-color="color" onChange={(event) => patch({ color: event.target.value.toLowerCase() })} />
              </label>
              <label className="sc-color-field">
                <span>自定义高光色</span>
                <input type="color" value={prefs.highlight} data-orb-color="highlight" onChange={(event) => patch({ highlight: event.target.value.toLowerCase() })} />
              </label>
            </div>

            {prefs.skin === 'crystal' && (
              <>
                <div className="sc-field-label">晶格预设</div>
                <div className="sc-preset-row" role="radiogroup" aria-label="晶格预设">
                  {CRYSTAL_PRESET_CHOICES.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      role="radio"
                      aria-checked={prefs.crystalPreset === preset.id}
                      className={`sc-preset-chip${prefs.crystalPreset === preset.id ? ' is-active' : ''}`}
                      onClick={() => pickPreset(preset.id)}
                    >
                      <i style={{ background: preset.color }} aria-hidden />
                      {preset.label}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      </Card>
    </div>
  )
}
