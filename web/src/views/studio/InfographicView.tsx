import { RichText } from '../../components/RichText'
import { Button } from '../../components/ui'
import { readInfo } from './read'

function esc(s: string) {
  return s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch] ?? ch))
}

export function InfographicView({ content }: { content: unknown }) {
  const info = readInfo(content)
  function download() {
    const sections = info.sections.map((s) => `<section><h2>${esc(s.icon)} ${esc(s.title)}</h2><ul>${s.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></section>`).join('')
    const stats = info.stats.map((s) => `<span><b>${esc(s.value)}</b>${esc(s.label)}</span>`).join('')
    const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${esc(info.headline || '信息图')}</title><style>
      body{margin:0;background:#f6f3ec;color:#24312c;font:16px/1.6 "Songti SC","Iowan Old Style",serif}
      main{max-width:760px;margin:32px auto;background:#fffdf8;border:1px solid #e4ddd0;border-radius:18px;overflow:hidden}
      header{padding:28px 24px;background:#e7f2ec} h1{margin:0 0 8px;font-size:32px;letter-spacing:-.03em}
      .stats{display:flex;flex-wrap:wrap;gap:8px;padding:0 24px 8px} .stats span{border:1px solid #d5e4dc;border-radius:999px;padding:6px 12px;background:#fff}
      .grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:16px 24px 24px} section{border:1px solid #ece6da;border-radius:12px;padding:12px 14px}
      footer{padding:16px 24px 22px;background:#24312c;color:#f6f3ec} @media(max-width:640px){.grid{grid-template-columns:1fr}}
    </style><main><header><h1>${esc(info.headline)}</h1><p>${esc(info.subtitle)}</p></header><div class="stats">${stats}</div><div class="grid">${sections}</div><footer>${esc(info.takeaway)}</footer></main>`
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = (info.headline || '信息图').slice(0, 40) + '.html'
    a.click()
    URL.revokeObjectURL(url)
  }
  return (
    <div className="studio-poster-wrap">
      <div className="studio-toolbar"><Button type="button" variant="soft" onClick={download}>导出 HTML</Button></div>
      <article className="studio-poster" data-theme={info.theme}>
        <header>
          <h3>{info.headline || '信息图'}</h3>
          {info.subtitle && <p><RichText text={info.subtitle} /></p>}
        </header>
        <div className="studio-metrics">
          {info.stats.map((s) => <span key={s.label}><b>{s.value}</b>{s.label}</span>)}
        </div>
        <div className="studio-poster-grid">
          {info.sections.map((s) => (
            <section key={s.title}>
              <h4><i>{s.icon}</i>{s.title}</h4>
              <ul>{s.points.map((p) => <li key={p}><RichText text={p} /></li>)}</ul>
            </section>
          ))}
        </div>
        {info.takeaway && <footer><RichText text={info.takeaway} /></footer>}
      </article>
    </div>
  )
}
