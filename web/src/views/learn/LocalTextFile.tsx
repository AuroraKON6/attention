import { useId, useRef, useState } from 'react'
import { BookOpenText, FileInput } from 'lucide-react'
import { Button } from '../../components/ui'

// Match the v3 multipart text-field budget before allocating an ArrayBuffer.
const maxBytes = 8 * 1024 ** 2
const captions = ['.srt', '.vtt', '.json', '.json3', '.txt']
const formats = (subtitle: boolean) => subtitle ? captions : ['.md', '.markdown', ...captions]

type Result = { text: string } | { error: string; pdf?: File }

export async function readLocalText(file: File, subtitle: boolean): Promise<Result> {
  const pdf = { error: '这是 PDF 文件，请在 PDF 页导入。', pdf: file }
  if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') return pdf
  const allowed = formats(subtitle)
  const suffix = file.name.slice(file.name.lastIndexOf('.')).toLowerCase()
  if (!allowed.includes(suffix)) {
    return { error: '不支持这种文件，请选择 ' + allowed.join('、') + ' 文件。' }
  }
  if (file.size > maxBytes) return { error: '文件超过 8 MiB，请拆分成较小的文件后再试。' }
  let data: ArrayBuffer
  try {
    data = await file.arrayBuffer()
  } catch {
    return { error: '无法读取文件，请检查文件是否可用，或直接粘贴内容。' }
  }
  if (new TextDecoder().decode(data.slice(0, 5)) === '%PDF-') return pdf
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    return { error: '无法按 UTF-8 读取，请将文件另存为 UTF-8 文本后再试。' }
  }
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text)) {
    return { error: '文件包含二进制内容，请选择 UTF-8 文本文件。' }
  }
  if (!text.trim()) return { error: '文件内容为空，请重新选择或直接粘贴内容。' }
  return { text: text.replace(/\r\n?/g, '\n') }
}

function size(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KiB'
  return (bytes / 1024 ** 2).toFixed(1) + ' MiB'
}

interface Props {
  subtitle?: boolean
  file?: File
  reading: boolean
  onPick: (files: FileList) => void
  onClear: () => void
}

export function LocalTextFile({ subtitle = false, file, reading, onPick, onClear }: Props) {
  const input = useRef<HTMLInputElement>(null)
  const description = useId()
  const [drag, setDrag] = useState(false)
  const choose = subtitle ? '选择本地字幕文件' : '选择本地文件'
  return <div className={'local-file' + (drag ? ' is-dragging' : '')}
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
      onPick(e.dataTransfer.files)
    }}>
    <input type="file" hidden ref={input} accept={formats(subtitle).join(',')} onChange={e => {
      if (e.currentTarget.files?.length) onPick(e.currentTarget.files)
      e.currentTarget.value = ''
    }} />
    <button className="local-pick" type="button" autoFocus={!subtitle} aria-label={choose}
      aria-describedby={description} onClick={() => input.current?.click()}>
      {file ? <BookOpenText size={18} /> : <FileInput size={18} />}
      <span id={description} aria-live="polite">
        {reading ? '正在读取文件…' : file ? <>
          <strong title={file.name}>{file.name}</strong>
          <small>{size(file.size)} · 重新选择</small>
        </> : <>
          <strong>{choose}</strong><span> 或拖拽文件到此处</span>
          <small>{subtitle ? 'SRT、VTT、B 站 JSON、YouTube JSON3、TXT' : 'MD、Markdown、TXT、SRT、VTT、JSON'} · UTF-8 · ≤8 MiB</small>
        </>}
      </span>
    </button>
    {file && <Button type="button" variant="ghost" onClick={onClear}>清除</Button>}
  </div>
}
