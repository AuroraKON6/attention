import { Puzzle } from 'lucide-react'
import { Badge, Card, SettingRow, Switch } from './settingsUi'
import { PLUGINS, type PluginId, type UserSettings } from './settingsStore'

export function PluginsSection({
  settings, update,
}: {
  settings: UserSettings
  update: (patch: Partial<UserSettings>) => void
}) {
  const enabled = PLUGINS.filter((plugin) => settings.plugins[plugin.id]).length
  const toggle = (id: PluginId, next: boolean) => {
    update({ plugins: { ...settings.plugins, [id]: next } })
  }
  return (
    <div className="sc-stack">
      <Card
        title="内置学习扩展模块"
        desc={`按当前账号保存在此浏览器，已开启 ${enabled} / ${PLUGINS.length} 项。`}
        icon={<Puzzle size={17} />}
        testId="plugins"
      >
        <div className="sc-plugin-list">
          {PLUGINS.map((plugin) => {
            const on = settings.plugins[plugin.id]
            return (
              <SettingRow
                key={plugin.id}
                testId={`plugin-${plugin.id}`}
                title={<span className="sc-plugin-title">{plugin.name}<Badge tone={on ? 'accent' : 'neutral'}>{plugin.badge}</Badge></span>}
                desc={plugin.description}
              >
                <Switch
                  label={plugin.name}
                  testId={`plugin-switch-${plugin.id}`}
                  checked={on}
                  onChange={(next) => toggle(plugin.id, next)}
                />
              </SettingRow>
            )
          })}
        </div>
        <p className="sc-hint">插件开关会即时保存到本地，并在下次打开应用时继续生效。</p>
      </Card>
    </div>
  )
}
