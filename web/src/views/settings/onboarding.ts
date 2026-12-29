import type { Space } from '../../lib/hooks'

export interface OnboardingInput {
  loggedIn: boolean
  noteCount: number
  sourceCount: number
  visited: string[]
}

export interface OnboardingStep {
  id: string
  title: string
  description: string
  done: boolean
  target?: Space
  visit?: string
  actionLabel?: string
}

export function buildOnboardingSteps(input: OnboardingInput): OnboardingStep[] {
  const visited = new Set(input.visited)
  const steps: Omit<OnboardingStep, 'done'>[] = [
    {
      id: 'login', title: '完成账号登录',
      description: '登录后，笔记库、设置与会员权益都会跟随你的账户。',
      actionLabel: '',
    },
    {
      id: 'note', title: '创建或打开第一篇笔记',
      description: '在工作台写下第一条想法，支持 Markdown 与 [[双向链接]]。',
      target: 'learn',
    },
    {
      id: 'source', title: '导入一份学习资料（PDF / 网页 / 视频）',
      description: '在工作台点击「导入资料」，把 PDF、网页或视频字幕收进同一个知识库。',
      target: 'learn',
    },
    {
      id: 'vibe', title: '在「全库 AI」体验一次交互式图解学习',
      description: '在全库 AI 输入一个问题并开启 Vibe 图解，用可交互图示建立直觉。',
      target: 'index', visit: 'vibe',
    },
    {
      id: 'studio', title: '体验右侧 AI 助手或 Studio 创作',
      description: '打开 Studio 创作台，把笔记与资料变成播客、思维导图或闪卡。',
      target: 'studio', visit: 'studio',
    },
    {
      id: 'graph', title: '打开「知识图谱」查看概念连接',
      description: '查看笔记之间的双链与概念图，发现知识之间的连接。',
      target: 'graph', visit: 'graph',
    },
    {
      id: 'today', title: '在「今日」体验专注番茄或学习热力图',
      description: '打开今日学习，开启一次专注番茄钟或查看年度学习热力图。',
      target: 'today', visit: 'today',
    },
    {
      id: 'review', title: '在「复习」体验一次 FSRS-6 艾宾浩斯复习',
      description: '按遗忘曲线复习到期知识点，在快要忘记时把记忆唤醒。',
      target: 'review', visit: 'review',
    },
  ]
  return steps.map((step) => {
    let done = false
    if (step.id === 'login') done = input.loggedIn
    else if (step.id === 'note') done = input.noteCount >= 1
    else if (step.id === 'source') done = input.sourceCount >= 1
    else if (step.visit) done = visited.has(step.visit)
    return { ...step, done, actionLabel: '去完成 →' }
  })
}

export function onboardingProgress(input: OnboardingInput): { steps: OnboardingStep[]; done: number; total: number } {
  const steps = buildOnboardingSteps(input)
  return { steps, done: steps.filter((step) => step.done).length, total: steps.length }
}
