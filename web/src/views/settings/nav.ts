export type SectionId =
  | 'general' | 'plugins'
  | 'agents' | 'ai-accounts' | 'companions' | 'chat-voice'
  | 'mobile'
  | 'appearance' | 'notifications' | 'shortcuts' | 'privacy'
  | 'usage-account' | 'library-settings' | 'onboarding'

export interface NavItem {
  id: SectionId
  label: string
  hint: string
  keywords: string
}

export interface NavGroup {
  id: string
  title: string
  items: NavItem[]
}

export const NAV_GROUPS: NavGroup[] = [
  {
    id: 'primary',
    title: '',
    items: [
      {
        id: 'general', label: '通用', hint: '账号、桌面服务与基础学习偏好',
        keywords: '通用 账号 登录 注册 退出 会员 升级 激活码 桌面 更新 版本 服务 偏好 陪学 先修星图 默认进入 general account login logout membership update desktop preference',
      },
      {
        id: 'plugins', label: '插件', hint: '内置学习扩展模块开关',
        keywords: '插件 扩展 模块 obsidian 双向导入 阅读器 vibe 图解 studio 创作 fsrs 遗忘曲线 3d 动态球 伴学 划词 ai 解释 plugins extensions',
      },
    ],
  },
  {
    id: 'ai',
    title: '智能体与 AI',
    items: [
      {
        id: 'agents', label: '智能体 / 学习助手', hint: '默认模型、知识点上限与讲解风格',
        keywords: '智能体 学习助手 对话 模型 提炼 知识点 数量 上限 滑块 讲解 风格 agents assistant model concept limit style',
      },
      {
        id: 'ai-accounts', label: 'AI 提供商账户', hint: '云端中转与自有 API Key',
        keywords: 'ai 提供商 账户 云端 中转 自有 api key byok 百炼 openai deepseek 密钥 provider account relay',
      },
      {
        id: 'companions', label: '机器人 / 伴学角色', hint: '陪学模式与动态光球外观',
        keywords: '机器人 伴学 角色 陪学 光球 皮肤 配色 自定义 signal crystal strands orb companion',
      },
      {
        id: 'chat-voice', label: '聊天与语音', hint: '口述输入、语音朗读与流式输出',
        keywords: '聊天 语音 口述 麦克风 权限 tts 朗读 流式 输出 对话 voice mic speech tts streaming',
      },
    ],
  },
  {
    id: 'connect',
    title: '连接',
    items: [
      {
        id: 'mobile', label: '移动端', hint: '手机扫码访问与连接说明',
        keywords: '移动端 手机 安卓 平板 扫码 二维码 链接 局域网 公网 mobile qr scan',
      },
    ],
  },
  {
    id: 'app',
    title: '应用',
    items: [
      {
        id: 'appearance', label: '外观', hint: '浅色深色、皮肤背景与生效范围',
        keywords: '外观 主题 深色 浅色 皮肤 动态 背景 背景图 蒙层 透明度 模糊 生效范围 全库 工作台 知识图谱 今日 复习 theme dark light skin background',
      },
      {
        id: 'notifications', label: '通知', hint: '浏览器授权、番茄钟与复习提醒',
        keywords: '通知 授权 浏览器 番茄钟 完成 提醒 fsrs 每日 待复习 提醒时间 notifications permission pomodoro reminder',
      },
      {
        id: 'shortcuts', label: '键盘快捷键', hint: '常用操作速查表',
        keywords: '键盘 快捷键 速查 全库检索 新建笔记 加粗 斜体 行内代码 公式 链接 保存 复习评分 打开设置 shortcuts keyboard',
      },
      {
        id: 'privacy', label: '隐私与安全', hint: '本地数据、钥匙串、导出与缓存',
        keywords: '隐私 安全 本地 数据 钥匙串 加密 导出 全部 笔记 obsidian markdown 清理 缓存 退出 登录 privacy security export cache',
      },
    ],
  },
]

export const NOTES_GROUP_TITLE = '已加入的笔记'

export const BOTTOM_ITEMS: NavItem[] = [
  {
    id: 'usage-account', label: '用量与账户', hint: '会员权益、AI 额度与账号',
    keywords: '用量 账户 账号 免费 pro 权益 对比 ai 额度 激活码 升级 退出 usage account quota',
  },
  {
    id: 'library-settings', label: '笔记库设置', hint: '导入导出、示例课程与置顶',
    keywords: '笔记库 设置 导入 obsidian 文件夹 markdown 批量 导出 示例 课程 置顶 library import export sample pinned',
  },
  {
    id: 'onboarding', label: '入门清单', hint: '8 项入门成长步骤',
    keywords: '入门 清单 新手 引导 进度 8 项 onboarding checklist guide progress',
  },
]

export const NOTES_NAV_ITEM: NavItem = {
  id: 'general', label: NOTES_GROUP_TITLE, hint: '已加入的笔记',
  keywords: '已加入的笔记 笔记 列表 notes',
}

export function matchesSearch(text: string, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return text.toLowerCase().includes(q)
}

export function itemMatches(item: NavItem, query: string): boolean {
  return matchesSearch(`${item.label} ${item.hint} ${item.keywords}`, query)
}

export function findNavItem(id: SectionId): NavItem | undefined {
  for (const group of NAV_GROUPS) {
    const found = group.items.find((item) => item.id === id)
    if (found) return found
  }
  return BOTTOM_ITEMS.find((item) => item.id === id)
}
