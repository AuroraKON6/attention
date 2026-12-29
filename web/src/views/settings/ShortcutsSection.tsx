import { Keyboard } from 'lucide-react'
import { Card } from './settingsUi'

interface ShortcutRow {
  group: string
  label: string
  keys: string[]
  hint: string
}

const SHORTCUTS: ShortcutRow[] = [
  { group: '导航', label: '全库检索', keys: ['⌘', 'K'], hint: '在任意页面打开全库 AI 检索' },
  { group: '导航', label: '打开设置', keys: ['⌘', ','], hint: '进入全屏统一设置中心' },
  { group: '导航', label: '新建笔记', keys: ['工作台'], hint: '在工作台笔记库顶部点击「新建笔记」' },
  { group: '导航', label: '快捷键帮助', keys: ['?'], hint: '在应用内显示快捷键浮层' },
  { group: '编辑', label: '加粗', keys: ['⌘', 'B'], hint: '对选中文字切换 **加粗**' },
  { group: '编辑', label: '斜体', keys: ['⌘', 'I'], hint: '对选中文字切换 *斜体*' },
  { group: '编辑', label: '行内代码', keys: ['工具条', '`'], hint: '在编辑器格式工具条中一键切换' },
  { group: '编辑', label: '数学公式', keys: ['工具条', '$'], hint: '将选区包裹为 $行内公式$' },
  { group: '编辑', label: '双向链接', keys: ['工具条', '[[ ]]'], hint: '插入 Wiki 双链并自动补全笔记' },
  { group: '编辑', label: '保存笔记', keys: ['⌘', 'S'], hint: '立即保存当前笔记' },
  { group: '编辑', label: '撤销 / 重做', keys: ['⌘', 'Z'], hint: '重做为 ⇧ ⌘ Z' },
  { group: '学习', label: '显示答案', keys: ['Space'], hint: '复习卡片遮罩状态下揭示答案' },
  { group: '学习', label: '复习评分', keys: ['1', '2', '3', '4'], hint: '忘了 / 模糊 / 记牢 / 简单' },
  { group: '通用', label: '关闭最上层', keys: ['Esc'], hint: '关闭弹窗、浮层或正在口述的胶囊' },
]

export function ShortcutsSection() {
  const groups = [...new Set(SHORTCUTS.map((row) => row.group))]
  return (
    <div className="sc-stack">
      <Card
        title="键盘快捷键速查表"
        desc="常用操作一眼可见；按 ⌘ , 可在任意页面直接打开这个设置中心。"
        icon={<Keyboard size={17} />}
        testId="shortcuts"
      >
        <div className="sc-shortcut-groups">
          {groups.map((group) => (
            <div key={group} className="sc-shortcut-group">
              <h3>{group}</h3>
              <div className="sc-shortcut-table" role="table" aria-label={`${group}快捷键`}>
                {SHORTCUTS.filter((row) => row.group === group).map((row) => (
                  <div key={row.label} className="sc-shortcut-row" role="row">
                    <div className="sc-shortcut-action" role="cell">
                      <strong>{row.label}</strong>
                      <span>{row.hint}</span>
                    </div>
                    <div className="sc-shortcut-keys" role="cell">
                      {row.keys.map((key, index) => (
                        <kbd key={`${key}-${index}`} className="sc-kbd">{key}</kbd>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Card>
    </div>
  )
}
