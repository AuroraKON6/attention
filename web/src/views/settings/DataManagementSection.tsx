import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import {
  AlertCircle, Archive, CheckCircle2, CloudDownload, Copy, DatabaseBackup, FileArchive, FolderOpen, FolderUp, HardDrive, ShieldCheck, Upload,
} from 'lucide-react'
import { backup, downloadZip, validStagedRestore, type BackupCapabilities, type StagedRestore } from '../../api/v3_backup'
import { obsidian, type ObsidianPreview } from '../../api/v3_obsidian'
import { useApp } from '../../state/app'
import { cx } from '../../lib/format'
import { useDesktopBridge } from './DesktopBridge'
import { Card, copyText } from './settingsUi'
import '../../styles/offline-v130.css'

const TABLE_ORDER = ['users', 'sources', 'nodes', 'documents', 'edges', 'annotations', 'review_logs', 'study_days']

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function unavailableReason(reason?: string): string {
  if (reason === 'sqlite_only') return '完整灾难备份仅桌面本机（SQLite 本机存储）可用；当前后端不提供整库导出与恢复。'
  if (reason === 'desktop_only') return '完整灾难备份仅桌面本机可用（桌面应用 + 本机 SQLite）；当前环境已隐藏导出与恢复入口。'
  return '完整灾难备份仅桌面本机可用；当前环境已隐藏导出与恢复入口。'
}

export function DataManagementSection({
  obsidianOn, onOpenPlugins, onReloadNotes,
}: {
  obsidianOn: boolean
  onOpenPlugins: () => void
  onReloadNotes: () => Promise<void>
}) {
  const app = useApp()
  const bridge = useDesktopBridge()
  const desktop = Boolean(bridge.api)
  const dataDir = bridge.config?.dataDir ?? ''
  const copyDataDir = async () => {
    if (!dataDir) return
    const ok = await copyText(dataDir)
    app.toast(ok ? '已复制本地数据目录' : '复制失败，请手动选择复制')
  }
  const [caps, setCaps] = useState<BackupCapabilities | null>(null)
  const [capsFailed, setCapsFailed] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [backupSha, setBackupSha] = useState('')
  const [backupError, setBackupError] = useState('')
  const [restoreFile, setRestoreFile] = useState<File | null>(null)
  const [restoring, setRestoring] = useState(false)
  const [staged, setStaged] = useState<StagedRestore | null>(null)
  const [restoreError, setRestoreError] = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [applying, setApplying] = useState(false)
  const [appliedSha, setAppliedSha] = useState('')
  const restoreInput = useRef<HTMLInputElement>(null)

  const [obsFile, setObsFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<ObsidianPreview | null>(null)
  const [obsBusy, setObsBusy] = useState('')
  const [obsError, setObsError] = useState('')
  const [obsCreated, setObsCreated] = useState<number | null>(null)
  const [obsSha, setObsSha] = useState('')

  const locked = restoring || applying
  const lockedRef = useRef(locked)
  lockedRef.current = locked

  useEffect(() => {
    let alive = true
    backup.capabilities().then(
      (value) => { if (alive) { setCaps(value); setCapsFailed(false) } },
      () => { if (alive) { setCaps(null); setCapsFailed(true) } },
    )
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (!locked) return
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    const blockClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('[data-data-management]')) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      app.toast('恢复进行中，请暂时不要关闭应用或切换账号')
    }
    const blockKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.metaKey || event.ctrlKey) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    window.addEventListener('beforeunload', beforeUnload)
    window.addEventListener('click', blockClick, true)
    window.addEventListener('keydown', blockKey, true)
    return () => {
      window.removeEventListener('beforeunload', beforeUnload)
      window.removeEventListener('click', blockClick, true)
      window.removeEventListener('keydown', blockKey, true)
    }
  }, [locked, app])

  async function refreshAfterChange() {
    try { await onReloadNotes() } catch { /* notes reload is best-effort after replace */ }
    void app.refreshSources()
    void app.refreshMe()
    app.bump()
    try { window.dispatchEvent(new CustomEvent('attention:desktop-restarted')) } catch { /* non-browser */ }
  }

  async function exportBackup() {
    if (exporting) return
    setExporting(true)
    setBackupError('')
    setBackupSha('')
    try {
      const result = await backup.export()
      downloadZip(result.blob, result.filename)
      setBackupSha(result.manifest_sha256)
      app.toast('完整备份已导出')
    } catch (error) {
      setBackupError(errorText(error, '导出完整备份失败'))
    } finally {
      setExporting(false)
    }
  }

  async function validateRestore() {
    if (!restoreFile || restoring) return
    setRestoring(true)
    setRestoreError('')
    setAppliedSha('')
    setStaged(null)
    try {
      const candidate = await backup.restore(restoreFile)
      if (!validStagedRestore(candidate)) throw new Error('备份验真响应无效：未保存候选，也不会应用恢复')
      setStaged(candidate)
    } catch (error) {
      setRestoreError(errorText(error, '备份验真失败，原库未切换'))
    } finally {
      setRestoring(false)
    }
  }

  async function applyRestore() {
    if (!staged || applying) return
    setConfirmOpen(false)
    if (!validStagedRestore(staged)) {
      setStaged(null)
      setRestoreError('备份验真响应无效：原库未切换，不会调用应用恢复')
      return
    }
    setApplying(true)
    setRestoreError('')
    const candidate = staged
    try {
      const bridge = window.attentionDesktop
      if (!bridge?.applyStagedBackup) throw new Error('仅桌面本机支持应用已验真的暂存备份')
      const result = await bridge.applyStagedBackup(candidate.candidate_id)
      if (!result?.ok) throw new Error(result?.error || '应用暂存备份失败')
      setAppliedSha(result.manifest_sha256 || candidate.manifest_sha256)
      setStaged(null)
      await refreshAfterChange()
      app.toast('备份已恢复')
    } catch (error) {
      setStaged(null)
      setRestoreError(`恢复应用失败，原库未切换：${errorText(error, '请稍后重试')}`)
    } finally {
      setApplying(false)
    }
  }

  async function previewObsidian() {
    if (!obsidianOn || !obsFile || obsBusy) return
    setObsBusy('preview')
    setObsError('')
    setObsCreated(null)
    try {
      setPreview(await obsidian.preview(obsFile))
    } catch (error) {
      setPreview(null)
      setObsError(errorText(error, 'Obsidian ZIP 预览失败'))
    } finally {
      setObsBusy('')
    }
  }

  async function applyObsidian() {
    if (!obsidianOn || !obsFile || !preview || obsBusy || preview.dry_run === false) return
    setObsBusy('apply')
    setObsError('')
    try {
      const result = await obsidian.apply(obsFile)
      setPreview(result)
      setObsCreated(result.created_doc_ids ? result.created_doc_ids.length : result.counts.create)
      await refreshAfterChange()
      app.toast(`Obsidian 导入完成：新建 ${result.created_doc_ids ? result.created_doc_ids.length : result.counts.create} 篇笔记`)
    } catch (error) {
      setObsError(errorText(error, 'Obsidian 导入失败，未修改笔记库'))
    } finally {
      setObsBusy('')
    }
  }

  async function exportObsidian() {
    if (!obsidianOn || obsBusy) return
    setObsBusy('export')
    setObsError('')
    setObsSha('')
    try {
      const result = await obsidian.exportZip()
      downloadZip(result.blob, result.filename)
      setObsSha(result.archive_sha256)
      app.toast('Obsidian 笔记库 ZIP 已导出')
    } catch (error) {
      setObsError(errorText(error, 'Obsidian ZIP 导出失败'))
    } finally {
      setObsBusy('')
    }
  }

  const tables = useMemo(() => staged
    ? [...TABLE_ORDER.map((name) => [name, staged.tables[name] ?? 0] as const), ...Object.entries(staged.tables).filter(([name]) => !TABLE_ORDER.includes(name))]
    : [], [staged])
  const visibleEntries = preview ? preview.entries.slice(0, 200) : []

  return (
    <div className="data-management sc-stack" data-data-management data-restore-locked={locked ? 'true' : undefined}>
      <Card title="本地数据与备份" desc="本机数据目录、完整备份恢复与 Obsidian ZIP 导入导出。" icon={<HardDrive size={17} />} testId="local-data-card">
        <div className="dm-local" data-local-data>
          <span className="dm-mode-badge" data-data-mode-badge>{desktop ? '桌面本机 · SQLite' : '浏览器模式 · 自建服务'}</span>
          {desktop ? (
            <>
              <code className="dm-path" data-data-dir title={dataDir || '正在读取数据目录…'}>{dataDir || '正在读取数据目录…'}</code>
              <div className="dm-local-actions">
                <button type="button" className="sc-btn sc-btn-sm" data-open-data-dir disabled={!dataDir} onClick={() => bridge.openDataDir()}>
                  <FolderOpen size={14} />打开目录
                </button>
                <button type="button" className="sc-btn sc-btn-sm" data-copy-data-dir disabled={!dataDir} onClick={() => void copyDataDir()}>
                  <Copy size={14} />复制路径
                </button>
              </div>
            </>
          ) : (
            <p className="dm-local-hint">网页端数据保存在你连接的自建学习服务中；完整备份与 Obsidian ZIP 仍可在下方使用。</p>
          )}
        </div>
      </Card>
      {capsFailed ? (
        <Card title="数据管理" desc="完整灾难备份能力暂不可用，已按 fail-closed 隐藏导出与恢复入口。" icon={<DatabaseBackup size={17} />} testId="backup-unavailable">
          <p className="dm-note" data-backup-unavailable>无法确认本机灾难备份能力；仅桌面本机可执行完整备份与恢复。</p>
        </Card>
      ) : !caps ? (
        <Card title="数据管理" desc="正在检查本机备份能力…" icon={<DatabaseBackup size={17} />} testId="backup-loading">
          <p className="dm-note" role="status">正在检查本机备份能力…</p>
        </Card>
      ) : !caps.available ? (
        <Card title="完整灾难备份 / 校验恢复（单 ZIP）" icon={<DatabaseBackup size={17} />} testId="backup-unavailable">
          <p className="dm-note" data-backup-unavailable>{unavailableReason(caps.reason)}</p>
        </Card>
      ) : (
        <Card
          title="完整灾难备份 / 校验恢复（单 ZIP）"
          desc="整库八表与资料库原件打进同一个 ZIP；恢复先上传验真，再二次确认由桌面应用切换，失败时原库保持不变。"
          icon={<DatabaseBackup size={17} />}
          testId="backup-group"
        >
          <div className="dm-group" data-backup-group>
            <div className="dm-group-head">
              <h3>完整灾难备份 / 校验恢复（单 ZIP）</h3>
              <small>本机整库灾难备份 · 仅桌面本机</small>
            </div>
            <p className="dm-note">导出会生成 <code>attention-v3-backup.zip</code> 并展示清单元数据 SHA-256；它包含数据库八表与全部原件，不会上传到云端。</p>
            <div className="dm-actions">
              <button type="button" className="sc-btn sc-btn-accent" data-backup-export disabled={exporting || locked} onClick={() => void exportBackup()}>
                <CloudDownload size={14} />{exporting ? '正在打包导出…' : '导出完整备份（单 ZIP）'}
              </button>
            </div>
            {backupSha && (
              <p className="dm-ok" data-backup-sha>manifest SHA-256：<span className="dm-checksum">{backupSha}</span></p>
            )}
            {backupError && <p className="dm-error" role="alert">{backupError}</p>}

            <hr className="sc-divider" />
            <h4 className="dm-subtitle"><ShieldCheck size={15} />校验恢复（先验真、后切换）</h4>
            <p className="dm-note">选择完整备份 ZIP 后先上传到临时独立目录验真；验真只返回候选库信息，尚未切换原库。</p>
            <div className="dm-actions">
              <input ref={restoreInput} type="file" accept=".zip,application/zip" className="dm-file" data-backup-file disabled={locked}
                onChange={(event: ChangeEvent<HTMLInputElement>) => {
                  const file = event.target.files?.[0] ?? null
                  setRestoreFile(file)
                  setStaged(null)
                  setRestoreError('')
                  setAppliedSha('')
                  event.target.value = ''
                }} />
              <button type="button" className="sc-btn" data-backup-validate disabled={!restoreFile || restoring || applying}
                onClick={() => void validateRestore()}>
                <Upload size={14} />{restoring ? '正在验真…' : '上传并验真'}
              </button>
            </div>
            {restoring && <p className="dm-note" role="status" data-backup-restoring>正在上传并验真：期间请勿关闭应用或切换账号…</p>}
            {staged && (
              <div className="dm-summary" data-backup-staged>
                <strong><CheckCircle2 size={14} /> 验真通过（尚未切换原库）</strong>
                <div>candidate：<code>{staged.candidate_id}</code> · 文件 {staged.files} 个</div>
                <div>manifest SHA-256：<span className="dm-checksum" data-backup-staged-sha>{staged.manifest_sha256}</span></div>
                <ul className="dm-table" data-backup-tables>
                  {tables.map(([name, count]) => <li key={name}>{name}: {count}</li>)}
                </ul>
                <div className="dm-actions">
                  <button type="button" className="sc-btn sc-btn-accent" data-backup-apply disabled={applying || locked}
                    onClick={() => setConfirmOpen(true)}>
                    <DatabaseBackup size={14} />二次确认并应用恢复
                  </button>
                </div>
              </div>
            )}
            {applying && <p className="dm-note" role="status" data-backup-applying>正在停止本地服务并切换原库，请勿关闭应用或切换账号…</p>}
            {appliedSha && <p className="dm-ok" data-backup-applied>恢复完成，原库已切换并重启服务 · manifest SHA-256：<span className="dm-checksum">{appliedSha}</span></p>}
            {restoreError && <p className="dm-error" role="alert" data-backup-error>{restoreError}</p>}
          </div>
        </Card>
      )}

      <Card
        title="Obsidian 笔记库导入 / 导出（保目录 ZIP）"
        desc="导入一个 Obsidian ZIP：先 dry_run=1 预览 create/skip/conflict 与附件，确认后再 dry_run=0；导出只下载一个单 ZIP。"
        icon={<FileArchive size={17} />}
        testId="obsidian-zip-group"
      >
        <div className="dm-group" data-obsidian-group>
          <div className="dm-group-head">
            <h3>Obsidian 笔记库导入 / 导出（保目录 ZIP）</h3>
            <small>保留目录、frontmatter tags、双链与附件相对路径</small>
          </div>
          {!obsidianOn ? (
            <div className="sc-note-box" data-obsidian-disabled role="status">
              <AlertCircle size={16} strokeWidth={1.8} aria-hidden />
              <div>
                <strong>Obsidian 双向导入导出已在「设置 → 插件」中关闭</strong>
                <p>当前已拦截 Obsidian ZIP 导入、预览与导出，开启插件后立即恢复。</p>
                <button type="button" className="sc-btn sc-btn-accent" data-open-plugins onClick={onOpenPlugins}>
                  前往「设置 → 插件」开启
                </button>
              </div>
            </div>
          ) : (
            <>
              <p className="dm-note">导入不会覆盖同名冲突笔记；同路径且内容一致会标记为 skip。ZIP 内仅接受安全相对路径。</p>
              <div className="dm-actions">
                <input type="file" accept=".zip,application/zip" className="dm-file" data-obsidian-file disabled={Boolean(obsBusy)}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => {
                    const file = event.target.files?.[0] ?? null
                    setObsFile(file)
                    setPreview(null)
                    setObsCreated(null)
                    setObsError('')
                    event.target.value = ''
                  }} />
                <button type="button" className="sc-btn" data-obsidian-preview disabled={!obsFile || Boolean(obsBusy)}
                  onClick={() => void previewObsidian()}>
                  <FolderUp size={14} />{obsBusy === 'preview' ? '正在预览…' : '预览导入（dry_run=1）'}
                </button>
              </div>
              {preview && (
                <div className="dm-summary" data-obsidian-preview-result>
                  <strong><Archive size={14} /> {preview.dry_run ? '预览（尚未写入）' : '导入结果'}</strong>
                  <div data-obsidian-counts>
                    create {preview.counts.create} · skip {preview.counts.skip} · conflict {preview.counts.conflict}
                    {' '}· folders {preview.counts.folders} · attachments {preview.counts.attachments}
                  </div>
                  {preview.archive_sha256 && <div>archive SHA-256：<span className="dm-checksum">{preview.archive_sha256}</span></div>}
                  <ul className="dm-entries" data-obsidian-entries>
                    {visibleEntries.map((entry, index) => (
                      <li key={entry.path + ':' + index} className={cx('dm-entry-' + entry.action)} data-entry-action={entry.action}>
                        <span>{entry.path}</span> · <span>{entry.kind}</span> · <strong>{entry.action}</strong>
                        {entry.reason ? ` · ${entry.reason}` : ''}
                      </li>
                    ))}
                    {preview.entries.length > visibleEntries.length && (
                      <li>… 另有 {preview.entries.length - visibleEntries.length} 项未展开</li>
                    )}
                  </ul>
                  {preview.dry_run !== false ? (
                    <div className="dm-actions">
                      <button type="button" className="sc-btn sc-btn-accent" data-obsidian-apply disabled={Boolean(obsBusy)}
                        onClick={() => void applyObsidian()}>
                        <FolderUp size={14} />{obsBusy === 'apply' ? '正在导入…' : `确认导入（仅新建 ${preview.counts.create}）`}
                      </button>
                      <span className="sc-hint">冲突项不会覆盖，跳过项不会写入。</span>
                    </div>
                  ) : (
                    <p className="dm-ok" data-obsidian-result>已导入：新建 {obsCreated ?? 0} 篇笔记，已刷新笔记库、资料与账户用量。</p>
                  )}
                </div>
              )}
              {obsError && <p className="dm-error" role="alert" data-obsidian-error>{obsError}</p>}

              <hr className="sc-divider" />
              <div className="dm-actions">
                <button type="button" className="sc-btn" data-obsidian-export disabled={Boolean(obsBusy)}
                  onClick={() => void exportObsidian()}>
                  <CloudDownload size={14} />{obsBusy === 'export' ? '正在打包…' : '导出 Obsidian ZIP（单文件）'}
                </button>
                <span className="sc-hint">只触发一次单 ZIP 下载（attention-obsidian.zip），不再逐篇弹下载。</span>
              </div>
              {obsSha && <p className="dm-ok" data-obsidian-sha>archive SHA-256：<span className="dm-checksum">{obsSha}</span></p>}
            </>
          )}
        </div>
      </Card>

      {confirmOpen && staged && (
        <div className="dm-confirm-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget && !applying) setConfirmOpen(false) }}>
          <div className="dm-confirm" role="dialog" aria-modal="true" aria-label="确认应用恢复" data-backup-confirm>
            <h4>确认应用已验真的暂存备份？</h4>
            <p>{`即将用候选库替换本机当前数据库与资料库，并重启本地服务。\n恢复完成前不要关闭应用或切换账号。\n\nmanifest SHA-256：${staged.manifest_sha256}`}</p>
            <div className="dm-confirm-actions">
              <button type="button" className="sc-btn" data-backup-cancel disabled={applying} onClick={() => setConfirmOpen(false)}>取消</button>
              <button type="button" className="sc-btn sc-btn-accent" data-backup-apply-confirm disabled={applying} onClick={() => void applyRestore()}>
                <DatabaseBackup size={14} />确认应用恢复
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default DataManagementSection
