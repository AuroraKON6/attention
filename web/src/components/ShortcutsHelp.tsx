import { SHORTCUTS } from './shortcutsList'

export default function ShortcutsHelp() {
  return (
    <aside id="shortcut-help" aria-label="快捷键">
      <strong>快捷键</strong>
      {SHORTCUTS.map(([label, keys]) => (
        <div key={keys}>
          {label}
          <kbd className="kbd">{keys}</kbd>
        </div>
      ))}
    </aside>
  )
}
