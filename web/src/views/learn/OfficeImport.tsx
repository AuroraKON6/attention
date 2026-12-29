import { useId, useRef, useState } from 'react'
import { FileUp } from 'lucide-react'
import { Button } from '../../components/ui'
import './office-import.css'

export type OfficeKind = 'docx' | 'pptx' | 'image'
const MAX_OFFICE = 25 * 1024 ** 2
const MAX_IMAGE = 10 * 1024 ** 2
const IMAGE_EXT: Record<string, string> = { png: 'PNG', jpg: 'JPG', jpeg: 'JPG', webp: 'WEBP' }

export function officeKind(file: File): OfficeKind | null {
  const suffix = file.name.split('.').pop()?.toLowerCase() ?? ''
  if (suffix === 'docx') return 'docx'
  if (suffix === 'pptx') return 'pptx'
  if (suffix in IMAGE_EXT) return 'image'
  return null
}

export function officeBadge(file: File) {
  const suffix = file.name.split('.').pop()?.toLowerCase() ?? ''
  if (suffix === 'docx') return { label: 'DOCX', tone: 'word' }
  if (suffix === 'pptx') return { label: 'PPTX', tone: 'ppt' }
  return { label: IMAGE_EXT[suffix] ?? 'IMG', tone: 'image' }
}

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KiB'
  return (bytes / 1024 ** 2).toFixed(1) + ' MiB'
}

function validate(file: File): string | null {
  const kind = officeKind(file)
  if (!kind) return '仅支持 .docx、.pptx、.png、.jpg、.jpeg、.webp 文件。'
  const limit = kind === 'image' ? MAX_IMAGE : MAX_OFFICE
  if (file.size > limit) return kind === 'image' ? '图片不能超过 10 MiB。' : 'Word / PPT 文件不能超过 25 MiB。'
  if (!file.size) return '文件内容为空，请重新选择。'
  return null
}

export default function OfficeImport({ file, onPick, progress }: {
  file?: File
  onPick: (file: File | null) => void
  progress: string
}) {
  const input = useRef<HTMLInputElement>(null)
  const description = useId()
  const [drag, setDrag] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)

  const accept = (files: FileList | null) => {
    if (!files?.length) return
    if (files.length !== 1) {
      setLocalError('请一次选择一个文件。')
      return
    }
    const selected = files[0]
    const problem = validate(selected)
    if (problem) {
      setLocalError(problem)
      return
    }
    setLocalError(null)
    onPick(selected)
  }
  const badge = file ? officeBadge(file) : null
  return <div className="office-import"
    onDragOver={e => {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      setDrag(true)
    }}
    onDragLeave={e => {
      if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDrag(false)
    }}
    onDrop={e => {
      e.preventDefault()
      setDrag(false)
      accept(e.dataTransfer.files)
    }}>
    <div className={'office-drop' + (drag ? ' is-dragging' : '')}>
      <input type="file" hidden ref={input} accept=".docx,.pptx,.png,.jpg,.jpeg,.webp" onChange={e => {
        accept(e.currentTarget.files)
        e.currentTarget.value = ''
      }} />
      <button className="office-pick" type="button" aria-label="选择 Word / PPT / 图片" aria-describedby={description}
        onClick={() => input.current?.click()}>
        {badge ? <span className={'office-badge tone-' + badge.tone}>{badge.label}</span> : <FileUp size={18} />}
        <span id={description} aria-live="polite">
          {file && badge ? <>
            <strong title={file.name}>{file.name}</strong>
            <small>{sizeLabel(file.size)} · {badge.label} · 重新选择</small>
          </> : <>
            <strong>选择 Word / PPT / 图片</strong><span> 或拖拽文件到此处</span>
            <small>DOCX、PPTX、PNG、JPG、WEBP · Word/PPT ≤25 MiB · 图片 ≤10 MiB</small>
          </>}
        </span>
      </button>
      {file && <Button type="button" variant="ghost" onClick={() => {
        setLocalError(null)
        onPick(null)
      }}>清除</Button>}
    </div>
    {badge && <p className="office-meta" role="status">
      <span className={'office-badge tone-' + badge.tone}>{badge.label}</span>
      <span>{badge.tone === 'word' ? 'Word 文档 · 保留标题、列表、表格、分页与内嵌图片'
        : badge.tone === 'ppt' ? 'PowerPoint 演示 · 按幻灯片顺序导入'
          : '图片资料 · 支持视觉提炼知识点与画笔标注'}</span>
    </p>}
    {progress && <p className="field-hint" role="status">{progress}</p>}
    {localError && <p className="office-error" role="alert">{localError}</p>}
  </div>
}
