import { navigate } from '../lib/hooks'

export interface QuickNote {
  id: string
  title: string
  updated_at: string
}

interface Props {
  due: number | null
  notes: QuickNote[]
  tasks: { item_id: string; through: number; to: number }[]
  onReflect: () => void
}

type Primary = 'review' | 'plan' | 'notes'

export default function TodayHero({ due, notes, tasks, onReflect }: Props) {
  const current = tasks.find((task) => task.through < task.to)
  let primary: Primary = 'plan'
  if (due !== null && due > 0) primary = 'review'
  else if (current) primary = 'plan'
  else if (notes.length > 0) primary = 'notes'

  const headline = primary === 'review'
    ? `先清掉 ${due} 张到期复习`
    : primary === 'plan'
      ? (current ? '接着读完当前学习计划' : '从学习计划开始今天')
      : `继续最近笔记：${notes[0].title}`
  const caption = primary === 'review'
    ? '复习完成后，新学到的内容才会真正留下。'
    : primary === 'plan'
      ? '按今天的节奏读一段，读完再确认进度。'
      : '把上次停下的笔记续上，比重新开始更容易。'
  const go = () => {
    if (primary === 'review') { navigate('review'); return }
    if (primary === 'plan') {
      document.querySelector('.study-list')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }
    if (notes[0]) navigate('learn', { doc: notes[0].id })
  }

  return (
    <>
      <section className="today-hero" data-today-hero data-primary-action={primary}>
        <div className="today-hero-copy">
          <span className="today-hero-eyebrow">今日主线</span>
          <h2>{headline}</h2>
          <p>{caption}</p>
        </div>
        <button type="button" className="btn btn-primary today-hero-go" data-today-primary onClick={go}>
          {primary === 'review' ? '进入复习' : primary === 'plan' ? '继续计划' : '打开笔记'}
        </button>
      </section>
      <section className="quick-actions" data-quick-actions aria-label="快捷操作">
        {notes.slice(0, 3).map((note) => (
          <button key={note.id} type="button" className="quick-note" data-quick-note={note.id}
            title={note.title} onClick={() => navigate('learn', { doc: note.id })}>
            {note.title}
          </button>
        ))}
        <button type="button" className="quick-action" data-quick-action="review" onClick={() => navigate('review')}>
          立即复习{due !== null ? `（${due}）` : ''}
        </button>
        <button type="button" className="quick-action" data-quick-action="reflection" onClick={onReflect}>
          记今日状态
        </button>
      </section>
    </>
  )
}
