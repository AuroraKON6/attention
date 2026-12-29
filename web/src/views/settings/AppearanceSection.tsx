import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { Check, ImagePlus, Moon, Palette, RotateCcw, Sun, Trash2 } from 'lucide-react'
import { useApp } from '../../state/app'
import {
  CUSTOM_SKIN_ID, DEFAULT_SKIN_ID, SKIN_CHANGED_EVENT, SKINS, compressImageFile, defaultsForSkin,
  defaultSkinSettings, hydrateSkin, loadSkin, resolvePreset, saveSkin,
  type SkinPageKey, type SkinPreset, type SkinSettings,
} from '../../theme/skins'
import { Card, Choice, SettingRow, Switch } from './settingsUi'
import type { UserSettings } from './settingsStore'

const SCOPES: { id: SkinPageKey; label: string; hint: string }[] = [
  { id: 'index', label: '全库 AI', hint: '检索首页与 Vibe 图解学习' },
  { id: 'learn', label: '工作台', hint: '笔记与资料阅读、写作' },
  { id: 'graph', label: '知识图谱', hint: '二维 / 三维知识图谱' },
  { id: 'today', label: '今日', hint: '学习计划与番茄钟' },
  { id: 'review', label: '复习', hint: 'FSRS-6 间隔复习' },
]

export function AppearanceSection({
  settings, update,
}: {
  settings: UserSettings
  update: (patch: Partial<UserSettings>) => void
}) {
  const app = useApp()
  const userId = app.authUser?.user_id ?? app.me?.user_id ?? null
  const [skin, setSkin] = useState<SkinSettings>(() => loadSkin(userId))
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let active = true
    const sync = () => { if (active) setSkin(loadSkin(userId)) }
    const loaded = loadSkin(userId)
    setSkin({ ...loaded, pageScopes: { ...settings.skinScopes } })
    void hydrateSkin(userId).then((changed) => { if (changed) sync() })
    window.addEventListener(SKIN_CHANGED_EVENT, sync)
    return () => { active = false; window.removeEventListener(SKIN_CHANGED_EVENT, sync) }
  }, [userId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setSkin((prev) => (JSON.stringify(prev.pageScopes) === JSON.stringify(settings.skinScopes)
      ? prev : { ...prev, pageScopes: { ...settings.skinScopes } }))
  }, [settings.skinScopes])

  const commit = (next: SkinSettings, note = '') => {
    try {
      const saved = saveSkin(userId, next)
      setSkin(saved)
      window.dispatchEvent(new CustomEvent(SKIN_CHANGED_EVENT))
      setError('')
      setMessage(note)
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : '保存失败，请稍后重试')
      setMessage('')
    }
  }

  const selectSkin = (preset: SkinPreset) => {
    if (preset.id === CUSTOM_SKIN_ID && !skin.customImage) return
    commit({ ...skin, skinId: preset.id, ...defaultsForSkin(preset.id) }, `已切换到「${preset.name}」`)
  }

  const toggleScope = (id: SkinPageKey, next: boolean) => {
    const skinScopes = { ...settings.skinScopes, [id]: next }
    update({ skinScopes })
    setSkin((prev) => ({ ...prev, pageScopes: { ...skinScopes } }))
    window.dispatchEvent(new CustomEvent(SKIN_CHANGED_EVENT))
    setError('')
    const label = SCOPES.find((scope) => scope.id === id)?.label ?? id
    setMessage(next ? `已开启「${label}」页背景` : `已关闭「${label}」页背景`)
  }

  const pickFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const { dataUrl, name } = await compressImageFile(file)
      commit({
        ...skin, skinId: CUSTOM_SKIN_ID, customImage: dataUrl, customName: name,
        ...defaultsForSkin(CUSTOM_SKIN_ID),
      }, `已应用自定义背景「${name}」`)
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : '图片处理失败，请更换图片')
      setMessage('')
    } finally {
      setBusy(false)
    }
  }

  const customPreset = skin.customImage ? resolvePreset({ ...skin, skinId: CUSTOM_SKIN_ID }) : null
  const isDefault = skin.skinId === DEFAULT_SKIN_ID

  return (
    <div className="sc-stack">
      <Card title="主题" desc="浅色是暖纸面阅读体验，深色适合夜间长时间学习。" icon={app.theme === 'light' ? <Sun size={17} /> : <Moon size={17} />} testId="theme">
        <SettingRow title="界面配色" desc={`当前：${app.theme === 'light' ? '浅色' : '深色'}主题`} stacked>
          <Choice
            label="界面配色"
            value={app.theme}
            onChange={(value) => { if (value !== app.theme) app.toggleTheme() }}
            options={[
              { value: 'light', label: '浅色', icon: <Sun size={14} /> },
              { value: 'dark', label: '深色', icon: <Moon size={14} /> },
            ]}
          />
        </SettingRow>
      </Card>

      <Card
        title="皮肤与动态背景"
        icon={<Palette size={17} />}
        testId="skins"
      >
        <div className="sc-skin-grid" role="group" aria-label="皮肤预览网格">
          {SKINS.map((preset) => {
            const active = skin.skinId === preset.id
            return (
              <button
                key={preset.id}
                type="button"
                className={`sc-skin-card${active ? ' is-active' : ''}`}
                data-skin-id={preset.id}
                aria-pressed={active}
                disabled={busy}
                onClick={() => selectSkin(preset)}
              >
                <span className="sc-skin-preview" style={{ background: preset.swatchCss }} data-skin-swatch={preset.swatchCss} aria-hidden />
                <span className="sc-skin-meta">
                  <strong>{preset.name}{active && <Check size={13} strokeWidth={2.4} />}</strong>
                  <small>{preset.subtitle}</small>
                </span>
              </button>
            )
          })}
          {customPreset ? (
            <button
              type="button"
              className={`sc-skin-card${skin.skinId === CUSTOM_SKIN_ID ? ' is-active' : ''}`}
              data-skin-id="custom"
              aria-pressed={skin.skinId === CUSTOM_SKIN_ID}
              disabled={busy}
              onClick={() => selectSkin(customPreset)}
            >
              <span className="sc-skin-preview" style={{ background: customPreset.swatchCss }} aria-hidden />
              <span className="sc-skin-meta">
                <strong>自定义背景图{skin.skinId === CUSTOM_SKIN_ID && <Check size={13} strokeWidth={2.4} />}</strong>
                <small>{skin.customName ? `本地图片 · ${skin.customName}` : '本地图片 · 已压缩至 1920px 内'}</small>
              </span>
            </button>
          ) : (
            <div className="sc-skin-card sc-skin-card--empty" data-skin-custom-empty>
              <span className="sc-skin-preview sc-skin-preview--empty" aria-hidden><ImagePlus size={20} /></span>
              <span className="sc-skin-meta">
                <strong>自定义本地背景</strong>
                <small>PNG / JPEG / WebP，自动压缩至 1.8 MB 内</small>
              </span>
            </div>
          )}
        </div>

        <div className="sc-skin-actions">
          <input
            ref={fileRef}
            className="sc-file-input"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            data-skin-upload
            disabled={busy}
            onChange={(event) => void pickFile(event)}
          />
          <button type="button" className="sc-btn" disabled={busy} onClick={() => fileRef.current?.click()}>
            <ImagePlus size={14} />{busy ? '正在处理图片…' : skin.customImage ? '更换本地背景图' : '选择本地背景图'}
          </button>
          {skin.customImage && (
            <button
              type="button"
              className="sc-btn"
              disabled={busy}
              onClick={() => commit({ ...defaultSkinSettings() }, '已移除自定义背景并恢复静谧原纸')}
            >
              <Trash2 size={14} />移除自定义图片
            </button>
          )}
          <button type="button" className="sc-btn" disabled={busy} data-skin-reset onClick={() => commit(defaultSkinSettings(), '已恢复静谧原纸与默认生效页面')}>
            <RotateCcw size={14} />恢复默认
          </button>
          {skin.customName && <span className="sc-hint">{skin.customName}</span>}
        </div>

        <div className="sc-slider-grid">
          <label className="sc-slider-field">
            <span>阅读蒙层透明度</span>
            <output>{Math.round(skin.overlay * 100)}%</output>
            <input
              type="range" min={0} max={85} step={1}
              value={Math.round(skin.overlay * 100)}
              disabled={isDefault || busy}
              aria-label="阅读蒙层透明度"
              data-skin-overlay
              onChange={(event) => commit({ ...skin, overlay: Number(event.target.value) / 100 })}
            />
          </label>
          <label className="sc-slider-field">
            <span>背景柔和模糊</span>
            <output>{Math.round(skin.blur)} px</output>
            <input
              type="range" min={0} max={16} step={1}
              value={Math.round(skin.blur)}
              disabled={isDefault || busy}
              aria-label="背景柔和模糊"
              data-skin-blur
              onChange={(event) => commit({ ...skin, blur: Number(event.target.value) })}
            />
          </label>
        </div>
        {message && <p className="sc-alert is-ok" role="status">{message}</p>}
        {error && <p className="sc-alert is-error" role="alert">{error}</p>}
      </Card>

      <Card
        title="背景生效页面"
        desc="默认仅应用于全库 AI 页，其它页面保持清爽，可按需单独开启。"
        icon={<Palette size={17} />}
        testId="skin-scopes"
      >
        <div className="sc-scope-list">
          {SCOPES.map((scope) => (
            <SettingRow key={scope.id} title={scope.label} desc={scope.hint}>
              <Switch
                label={`背景在${scope.label}生效`}
                testId={`skin-scope-${scope.id}`}
                checked={settings.skinScopes[scope.id]}
                onChange={(next) => toggleScope(scope.id, next)}
              />
            </SettingRow>
          ))}
        </div>
        <p className="sc-hint">默认仅应用于全库 AI 页，其它页面保持清爽，可按需单独开启；关闭后该页不加载任何背景引擎。</p>
      </Card>
    </div>
  )
}
