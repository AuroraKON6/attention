import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { Check, ImagePlus, Palette, RotateCcw, Trash2 } from 'lucide-react'
import { useApp } from '../../state/app'
import {
  CUSTOM_SKIN_ID, DEFAULT_SKIN_ID, SKIN_CHANGED_EVENT, SKINS, compressImageFile, defaultsForSkin,
  defaultSkinSettings, hydrateSkin, loadSkin, resolvePreset, saveSkin,
  type SkinPageKey, type SkinPreset, type SkinSettings,
} from '../../theme/skins'

const SCOPE_OPTIONS: { id: SkinPageKey; label: string; hint: string }[] = [
  { id: 'index', label: '全库 AI', hint: '默认开启' },
  { id: 'learn', label: '工作台', hint: '笔记与资料' },
  { id: 'graph', label: '知识图谱', hint: '图谱视图' },
  { id: 'today', label: '今日', hint: '学习计划' },
  { id: 'review', label: '复习', hint: 'FSRS-6' },
]

export default function SkinPicker({ showHeader = true }: { showHeader?: boolean } = {}) {
  const { authUser, me } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? null
  const [settings, setSettings] = useState<SkinSettings>(() => loadSkin(userId))
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let active = true
    const sync = () => { if (active) setSettings(loadSkin(userId)) }
    sync()
    void hydrateSkin(userId).then((changed) => { if (changed) sync() })
    window.addEventListener(SKIN_CHANGED_EVENT, sync)
    return () => { active = false; window.removeEventListener(SKIN_CHANGED_EVENT, sync) }
  }, [userId])

  function commit(next: SkinSettings, note = '') {
    try {
      const saved = saveSkin(userId, next)
      setSettings(saved)
      window.dispatchEvent(new CustomEvent(SKIN_CHANGED_EVENT))
      setError('')
      setMessage(note)
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : '保存失败，请稍后重试')
      setMessage('')
    }
  }

  function selectSkin(preset: SkinPreset) {
    if (preset.id === CUSTOM_SKIN_ID && !settings.customImage) return
    commit({ ...settings, skinId: preset.id, ...defaultsForSkin(preset.id) }, `已切换到「${preset.name}」`)
  }

  function toggleScope(id: SkinPageKey, next: boolean) {
    const option = SCOPE_OPTIONS.find((item) => item.id === id)
    commit(
      { ...settings, pageScopes: { ...settings.pageScopes, [id]: next } },
      next ? `已开启「${option?.label ?? id}」页背景` : `已关闭「${option?.label ?? id}」页背景`,
    )
  }

  async function pickFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const { dataUrl, name } = await compressImageFile(file)
      commit({
        ...settings,
        skinId: CUSTOM_SKIN_ID,
        customImage: dataUrl,
        customName: name,
        ...defaultsForSkin(CUSTOM_SKIN_ID),
      }, `已应用自定义背景「${name}」`)
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : '图片处理失败，请更换图片')
      setMessage('')
    } finally {
      setBusy(false)
    }
  }

  function restoreDefault() {
    commit(defaultSkinSettings(), '已恢复静谧原纸与默认生效页面')
  }

  const customPreset = settings.customImage
    ? resolvePreset({ ...settings, skinId: CUSTOM_SKIN_ID })
    : null
  const isDefault = settings.skinId === DEFAULT_SKIN_ID
  const activeName = resolvePreset(settings).name

  return (
    <div className="skin-picker" data-skin-picker>
      {showHeader && (
        <div className="skin-picker-head">
          <div className="skin-picker-title">
            <h3><Palette size={17} strokeWidth={1.8} />外观与皮肤</h3>
          </div>
        </div>
      )}

      <div className="skin-grid" role="group" aria-label="内置皮肤">
        {SKINS.map((preset) => {
          const active = settings.skinId === preset.id
          return (
            <button
              key={preset.id}
              type="button"
              className={`skin-card${active ? ' is-active' : ''}`}
              data-skin-id={preset.id}
              aria-pressed={active}
              disabled={busy}
              onClick={() => selectSkin(preset)}
            >
              <span className="skin-preview" style={{ background: preset.swatchCss }} data-skin-swatch={preset.swatchCss} aria-hidden="true" />
              <span className="skin-card-meta">
                <span className="skin-card-name">
                  {preset.name}
                  {active && <Check size={13} strokeWidth={2.4} aria-hidden="true" />}
                </span>
                <span className="skin-card-sub">{preset.subtitle}</span>
              </span>
            </button>
          )
        })}
        {customPreset ? (
          <button
            type="button"
            className={`skin-card${settings.skinId === CUSTOM_SKIN_ID ? ' is-active' : ''}`}
            data-skin-id="custom"
            aria-pressed={settings.skinId === CUSTOM_SKIN_ID}
            disabled={busy}
            onClick={() => selectSkin(customPreset)}
          >
            <span className="skin-preview" style={{ background: customPreset.swatchCss }} aria-hidden="true" />
            <span className="skin-card-meta">
              <span className="skin-card-name">
                自定义背景图
                {settings.skinId === CUSTOM_SKIN_ID && <Check size={13} strokeWidth={2.4} aria-hidden="true" />}
              </span>
              <span className="skin-card-sub">
                {settings.customName ? `本地图片 · ${settings.customName}` : '本地图片 · 已等比压缩至 1920px 内'}
              </span>
            </span>
          </button>
        ) : (
          <div className="skin-card" data-skin-custom-empty>
            <span className="skin-preview skin-preview--empty" aria-hidden="true">
              <ImagePlus size={20} strokeWidth={1.6} />
            </span>
            <span className="skin-card-meta">
              <span className="skin-card-name">自定义本地背景</span>
              <span className="skin-card-sub">支持 PNG / JPEG / WebP，自动压缩至 1.8 MB 内</span>
            </span>
          </div>
        )}
      </div>

      <div className="skin-custom-row">
        <input
          ref={fileRef}
          className="skin-file-input"
          type="file"
          accept="image/png,image/jpeg,image/webp"
          data-skin-file
          disabled={busy}
          onChange={pickFile}
        />
        <button
          type="button"
          className="skin-btn"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
        >
          <ImagePlus size={14} strokeWidth={1.8} />
          {busy ? '正在处理图片…' : settings.customImage ? '更换本地背景图' : '选择本地背景图'}
        </button>
        {settings.customImage && (
          <button type="button" className="skin-btn skin-btn--ghost" disabled={busy} onClick={restoreDefault}>
            <Trash2 size={14} strokeWidth={1.8} />
            移除自定义图片
          </button>
        )}
        {settings.customName && <span className="skin-custom-name">{settings.customName}</span>}
      </div>

      <div className="skin-sliders">
        <label className="skin-slider">
          <span>阅读蒙层透明度</span>
          <output>{Math.round(settings.overlay * 100)}%</output>
          <input
            type="range"
            min={0}
            max={85}
            step={1}
            value={Math.round(settings.overlay * 100)}
            disabled={isDefault || busy}
            aria-label="阅读蒙层透明度"
            onChange={(event) => commit({ ...settings, overlay: Number(event.target.value) / 100 })}
          />
        </label>
        <label className="skin-slider">
          <span>背景柔和模糊</span>
          <output>{Math.round(settings.blur)} px</output>
          <input
            type="range"
            min={0}
            max={16}
            step={1}
            value={Math.round(settings.blur)}
            disabled={isDefault || busy}
            aria-label="背景柔和模糊"
            onChange={(event) => commit({ ...settings, blur: Number(event.target.value) })}
          />
        </label>
      </div>

      <section className="skin-scope-section" aria-label="背景生效页面">
        <div className="skin-scope-head">
          <strong>背景生效页面</strong>
          <small>默认仅应用于全库 AI 页，其它页面保持清爽，可按需单独开启。</small>
        </div>
        <div className="skin-scope-grid" role="group" aria-label="背景生效页面开关">
          {SCOPE_OPTIONS.map((option) => {
            const checked = settings.pageScopes[option.id]
            return (
              <button
                key={option.id}
                type="button"
                role="switch"
                aria-checked={checked}
                aria-label={`背景在${option.label}生效`}
                className={`skin-scope-option${checked ? ' is-on' : ''}`}
                data-skin-scope={option.id}
                disabled={busy}
                onClick={() => toggleScope(option.id, !checked)}
              >
                <span className="skin-scope-text">
                  <strong>{option.label}</strong>
                  <small>{option.hint}</small>
                </span>
                <span className="skin-scope-toggle" aria-hidden="true"><i /></span>
              </button>
            )
          })}
        </div>
      </section>

      <div className="skin-picker-foot">
        <p className={`skin-picker-message${error ? ' is-error' : message ? ' is-ok' : ''}`}
          role={error ? 'alert' : 'status'}>
          {error || message || `当前皮肤：${activeName}`}
        </p>
        <button
          type="button"
          className="skin-btn skin-btn--ghost"
          disabled={busy || isDefault}
          onClick={restoreDefault}
        >
          <RotateCcw size={14} strokeWidth={1.8} />
          恢复默认
        </button>
      </div>
    </div>
  )
}
