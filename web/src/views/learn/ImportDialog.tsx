import { useMemo, useRef, useState } from 'react'
import { BookOpenText, ClipboardPaste, FileUp, Link2 } from 'lucide-react'
import { api, ApiError } from '../../api'
import { reader, readerError } from '../../api/v3_reader'
import { v14 } from '../../api/v14'
import { Banner, Button, Dialog, Segmented } from '../../components/ui'
import { useApp } from '../../state/app'
import { LocalTextFile, readLocalText } from './LocalTextFile'
import OfficeImport, { officeKind } from './OfficeImport'
import { previewImport } from './transcript'
import '../../styles/import.css'

type Tab = 'link' | 'text' | 'pdf' | 'article' | 'office'
type Draft = { title?: string; text?: string; file?: File; autoTitle?: boolean }

const ERRORS: Record<string, string> = {
  invalid_pages: 'PDF 文字索引无效，请重新选择文件。',
  no_course_content: '没有找到正文，请检查文件内容。',
  url_or_text_required: '请填写链接或粘贴资料文本',
  only_http_urls: '仅支持 http(s) 公开链接',
  upstream_failed: '字幕服务暂时不可用，可以先粘贴字幕文本',
  office_too_large: '文档或图片超过大小限制（Word/PPT ≤25 MiB，图片 ≤10 MiB）。',
  invalid_office: '无法读取该 Word / PPT 文件，请确认文件未损坏且未加密。',
  encrypted_office: '文件已加密，请移除密码后再导入。',
  unsafe_office: '文档包含不安全的路径或外部引用，已拒绝导入。',
  invalid_image_type: '仅支持 PNG、JPEG、WEBP 图片。',
  image_too_large: '图片超过 10 MiB 或像素过大，请压缩后重试。',
}

export default function ImportDialog({ onClose, onImported, initialUrl = '' }: { onClose: () => void; onImported: (sourceId: string) => void; initialUrl?: string }) {
  const { refreshSources, bump, toast } = useApp()
  const [tab, setTab] = useState<Tab>('link')
  const [url, setUrl] = useState(initialUrl)
  const [pdfFile, setPdfFile] = useState<File>()
  const [officeFile, setOfficeFile] = useState<File>()
  const [progress, setProgress] = useState('')
  const [drafts, setDrafts] = useState<Record<Tab, Draft>>({ link: {}, text: {}, pdf: {}, article: {}, office: {} })
  const { title = '', text = '', file: local, autoTitle } = drafts[tab]
  const update = (patch: Draft) => setDrafts(all => ({ ...all, [tab]: { ...all[tab], ...patch } }))
  const setTitle = (title: string) => update({ title, autoTitle: false })
  const setText = (text: string) => {
    resetMessage()
    update({ text })
  }
  const [pdfCandidate, setPdfCandidate] = useState<File>()
  const [scannedFile, setScannedFile] = useState<File>()
  const pdfInput = useRef<HTMLInputElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const [pasteHint, setPasteHint] = useState('')
  // Avoid building a large array of subtitle matches on every keystroke.
  const preview = useMemo(() => tab !== 'link' || text.length > 256 * 1024 ? null : previewImport(text, true), [text, tab])
  const [busy, setBusy] = useState<'submit' | 'read' | null>(null)
  const pending = useRef(false)
  const [error, setError] = useState<string | null>(null)

  const valid = tab === 'office' ? !!officeFile : tab === 'pdf' ? !!pdfFile
    : tab === 'link' || tab === 'article' ? /^https?:\/\/\S+$/i.test(url.trim()) : text.trim().length > 0
  const pickOffice = (file: File | null) => {
    resetMessage()
    setOfficeFile(file ?? undefined)
    if (!file) return
    const useName = !title.trim() || autoTitle
    update({ autoTitle: useName, title: useName ? file.name.replace(/\.[^.]+$/, '') : title })
  }

  const resetMessage = () => {
    setError(null)
    setPdfCandidate(undefined)
    setScannedFile(undefined)
    setPasteHint('')
  }
  const switchTo = (next: Tab) => {
    resetMessage()
    setTab(next)
  }
  const pick = async (files: FileList) => {
    if (busy || !files.length) return
    resetMessage()
    if (files.length !== 1) return setError('请一次选择一个文件。')
    const selected = files[0]
    setBusy('read')
    try {
      const result = await readLocalText(selected, tab === 'link')
      if ('error' in result) {
        setError(result.error)
        setPdfCandidate(result.pdf)
        return
      }
      const useName = !title.trim() || autoTitle
      update({ text: result.text, file: selected, autoTitle: useName,
        title: useName ? selected.name.replace(/\.[^.]+$/, '') : title })
    } finally {
      setBusy(null)
    }
  }
  const picker = <LocalTextFile subtitle={tab === 'link'} file={local} reading={busy === 'read'} onPick={pick}
    onClear={() => {
      resetMessage()
      update({ file: undefined, text: '', title: autoTitle ? '' : title, autoTitle: false })
    }} />

  const paste = async () => {
    const el = field.current
    el?.focus()
    try {
      const value = await navigator.clipboard.readText()
      if (!el || field.current !== el) return
      if (!value.trim()) throw new Error()
      el.setRangeText(value, el.selectionStart, el.selectionEnd, 'end')
      setText(el.value)
    } catch {
      setPasteHint('未读取到剪贴板文本，请用 ⌘ V 或 Ctrl V 粘贴。')
    }
  }

  const submit = async () => {
    if (pending.current || busy || !valid) return
    pending.current = true
    setBusy('submit')
    resetMessage()
    const create = async () => {
      const label = title.trim() || undefined
      if (tab === 'office') {
        if (api.mode === 'mock') throw Error('请在连接服务后导入 Word / PPT / 图片。')
        if (!officeFile) throw Error('请选择 Word、PPT 或图片文件。')
        const kind = officeKind(officeFile)
        if (!kind) throw Error('仅支持 .docx、.pptx、.png、.jpg、.jpeg、.webp 文件。')
        setProgress('正在上传并解析文档…')
        return reader.office(officeFile, kind, label ?? officeFile.name.replace(/\.[^.]+$/, ''))
      }
      if (tab === 'text') return api.mode === 'mock'
        ? api.createSource({ kind: 'markdown', title: label || '我的资料', text })
        : reader.create({ kind: 'article', title: label, text })
      if (api.mode === 'mock') {
        if (tab !== 'link') throw Error('请在连接服务后导入网页或 PDF。')
        return api.createSource({ kind: 'course', url, title: label, text: (preview?.text ?? text.trim()) || undefined })
      }
      if (tab === 'pdf') {
        setProgress('正在本地检查文件…')
        if (!pdfFile) throw Error('请选择 PDF 文件。')
        const { extractPages } = await import('../../reader/pdf/PdfReader')
        const pages = await extractPages(pdfFile, setProgress)
        setProgress('正在上传文字与 PDF…')
        // A drop can lack a MIME type. Only set it after PDF.js has parsed the file.
        const pdf = pdfFile.type === 'application/pdf' ? pdfFile : new File([pdfFile], pdfFile.name, { type: 'application/pdf' })
        return reader.pdf(pdf, pages, label ?? pdf.name.replace(/\.pdf$/i, ''))
      }
      const link = { url: url.trim(), title: label }
      if (tab === 'article') return reader.create({ kind: 'article', ...link })
      // Preserve fractional SRT/VTT, JSON and raw chapter times on the private video path.
      return reader.create({ kind: 'video', ...link, text: text.trim() || undefined })
    }
    try {
      const out = await create()
      refreshSources()
      bump()
      toast(out.compiled ? '资料已导入' : '已保存链接，可随时补交字幕')
      onImported(out.source_id)
    } catch (e) {
      const detail = e instanceof ApiError ? String(e.detail) : ''
      const scanned = (e as { code?: string })?.code === 'scanned_pdf' || detail === 'scanned_pdf'
      if (scanned && pdfFile) {
        // V14-24: explicit opt-in only; old POST /v3/sources still rejects scanned PDFs.
        setScannedFile(pdfFile)
        setError('这份 PDF 是扫描件，没有文字层（scanned_pdf）。可显式改用「以图页模式导入」，逐页保留为图片，不会自动 OCR。')
      } else {
        setError(tab === 'article' && !['storage_quota', 'ai_quota'].includes(detail) ? '无法获取正文，可粘贴有权使用的私有文本。' : ERRORS[detail] ?? readerError(e))
      }
    } finally {
      setProgress('')
      pending.current = false
      setBusy(null)
    }
  }

  const importImagePdf = async () => {
    if (pending.current || busy || !scannedFile) return
    const picked = scannedFile
    pending.current = true
    setBusy('submit')
    resetMessage()
    setProgress('正在以图页模式上传 PDF…')
    try {
      const pdf = picked.type === 'application/pdf' ? picked : new File([picked], picked.name, { type: 'application/pdf' })
      const out = await v14.imagePdf(pdf, title.trim() || pdf.name.replace(/\.pdf$/i, ''))
      refreshSources()
      bump()
      toast('已以图页模式导入：逐页图片，未做 OCR')
      onImported(out.source_id)
    } catch (e) {
      const detail = e instanceof ApiError ? String(e.detail) : ''
      setError(ERRORS[detail] ?? readerError(e))
    } finally {
      setProgress('')
      pending.current = false
      setBusy(null)
    }
  }

  return (
    <Dialog
      title="添加资料"
      onClose={() => { if (!busy) onClose() }}
      footer={
        <>
          <Button variant="ghost" disabled={!!busy} onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" disabled={!valid || Boolean(busy)} loading={busy === 'submit'} onClick={submit}>
            导入
          </Button>
        </>
      }
    >
      <fieldset disabled={!!busy} className="import reader-import">
        <Segmented
          label="导入方式"
          value={tab}
          onChange={switchTo}
          options={[
            { value: 'link', label: '网课链接', icon: <Link2 size={13} /> },
            { value: 'pdf', label: 'PDF' },
            { value: 'article', label: '网页' },
            { value: 'text', label: '资料文本', icon: <BookOpenText size={13} /> },
            { value: 'office', label: 'Word/PPT/图片', icon: <FileUp size={13} /> },
          ]}
        />
        {error && (
          <Banner tone="danger" title={error} onClose={resetMessage} action={scannedFile ? (
            <Button type="button" variant="soft" data-image-pdf-import disabled={!!busy} onClick={() => void importImagePdf()}>
              以图页模式导入
            </Button>
          ) : pdfCandidate ? (
            <Button type="button" variant="soft" onClick={() => {
              setPdfFile(pdfCandidate)
              switchTo('pdf')
            }}>切换到 PDF</Button>
          ) : undefined} />
        )}
        {tab === 'office' ? (
          <>
            <OfficeImport file={officeFile} onPick={pickOffice} progress={progress} />
            <label><span className="field-label">标题（可选）</span>
              <input className="input" value={title} onChange={e => setTitle(e.target.value)} /></label>
          </>
        ) : tab === 'pdf' || tab === 'article' ? (
          <>
            {tab === 'pdf' ? <div>
              <span className="field-label">文字 PDF · 50 MiB 以内，最多 1,000 页</span>
              <input type="file" hidden ref={pdfInput} accept="application/pdf,.pdf" onChange={e => {
                const next = e.currentTarget.files?.[0]
                if (next) { resetMessage(); setPdfFile(next) }
                e.currentTarget.value = ''
              }} />
              <Button type="button" variant="soft" onClick={() => pdfInput.current?.click()}>{pdfFile ? '更换 PDF 文件' : '选择 PDF 文件'}</Button>
              {pdfFile && <p className="field-hint" role="status">{pdfFile.name}</p>}
              <p className="field-hint">导入前在本机检查文字层，随后上传原件和逐页文本。</p>
            </div> : <div>
              <label>
                <span className="field-label">公开网页链接</span>
                <input className="input" inputMode="url" placeholder="https://…" value={url} onChange={e => setUrl(e.target.value)} />
              </label>
              <p className="field-hint">保存去广告的正文快照。需登录或脚本加载的网页可改用私有文本。</p>
              <Button type="button" variant="soft" onClick={() => {
                if (title && !drafts.text.title) setDrafts(all => ({ ...all, text: { ...all.text, title } }))
                switchTo('text')
              }}>选择本地文件或粘贴私有文本</Button>
            </div>}
            <label><span className="field-label">标题（可选）</span>
              <input className="input" value={title} onChange={e => setTitle(e.target.value)} /></label>
            <p role="status" className="field-hint">{progress}</p>
          </>
        ) : tab === 'link' ? (
          <>
            <label>
              <span className="field-label">B 站 / YouTube 公开课链接</span>
              <input
                className="input"
                autoFocus
                inputMode="url"
                placeholder="https://www.bilibili.com/video/BV…（也支持 YouTube / 公开课链接）"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
            <label>
              <span className="field-label">标题（可选）</span>
              <input className="input" placeholder="自动从链接推断" value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            {picker}
            <div>
              <div className="import-paste">
                <label className="field-label" htmlFor="chapters">章节（可选）</label>
                <Button size="sm" variant="ghost" icon={<ClipboardPaste size={13} />} onClick={paste}>
                  粘贴 B 站简介时间轴 / 字幕
                </Button>
              </div>
              <textarea
                id="chapters"
                ref={field}
                className="textarea mono-ish"
                rows={4}
                placeholder={'00:00 引言\n05:30 第一部分'}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              <p className="field-hint">{pasteHint || '每行写「分:秒 标题」或「[起秒-止秒] 内容」，也可粘贴 SRT / VTT。'}</p>
              <p className="field-hint">导入字幕后会新建私有快照。</p>
            </div>
          </>
        ) : (
          <>
            {picker}
            <label>
              <span className="field-label">标题</span>
              <input className="input" placeholder="例如：读书摘录" value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label>
              <span className="field-label">Markdown 或纯文本</span>
              <textarea
                className="textarea"
                rows={6}
                placeholder="选择文件后可在这里修改，也可以直接粘贴正文。"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              <p className="field-hint">点击「导入」后保存为私有文章，保留标题、列表和代码。可在阅读时划重点或提炼知识点。</p>
            </label>
          </>
        )}
        <div className="import-preview" role="status">
          {preview && preview.count > 0 && (
            <>
              <strong>预计生成 {preview.count} 个知识节点</strong>
              <span>{preview.estimatedEnd && '末章暂按 60 秒估算 · '}以服务端编译为准</span>
            </>
          )}
        </div>
      </fieldset>
    </Dialog>
  )
}
