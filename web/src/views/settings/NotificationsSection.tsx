import { useEffect, useState } from 'react'
import { Bell, BellRing, Clock, Timer } from 'lucide-react'
import { useApp } from '../../state/app'
import { Badge, Card, SettingRow, Switch } from './settingsUi'
import type { UserSettings } from './settingsStore'

type PermissionStateView = NotificationPermission | 'unsupported'

const PERMISSION_LABEL: Record<PermissionStateView, string> = {
  granted: '已授权',
  denied: '已拒绝',
  default: '未授权',
  unsupported: '浏览器不支持',
}

export function NotificationsSection({
  settings, update,
}: {
  settings: UserSettings
  update: (patch: Partial<UserSettings>) => void
}) {
  const { toast } = useApp()
  const supported = typeof Notification !== 'undefined'
  const [permission, setPermission] = useState<PermissionStateView>(supported ? Notification.permission : 'unsupported')
  const [requesting, setRequesting] = useState(false)

  useEffect(() => {
    if (!supported) return
    setPermission(Notification.permission)
    const refresh = () => setPermission(Notification.permission)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [supported])

  const requestPermission = async () => {
    if (!supported || requesting) return
    setRequesting(true)
    try {
      const result = await Notification.requestPermission()
      setPermission(result)
      toast(result === 'granted' ? '已开启浏览器通知' : result === 'denied' ? '通知权限被拒绝，请在浏览器站点设置中开启' : '尚未授予通知权限')
    } catch {
      toast('无法请求通知权限，请检查浏览器设置')
    } finally {
      setRequesting(false)
    }
  }

  const testNotification = () => {
    if (!supported || Notification.permission !== 'granted') {
      toast('请先开启通知权限')
      return
    }
    try {
      const notice = new Notification('Attention 通知测试', {
        body: '通知已开启，专注完成与每日复习提醒会在这里出现。',
        tag: 'attention-settings-test',
      })
      notice.onclick = () => { notice.close(); window.focus() }
      toast('已发送一条测试通知')
    } catch {
      toast('当前环境无法弹出系统通知')
    }
  }

  const denied = permission === 'denied'
  const granted = permission === 'granted'

  return (
    <div className="sc-stack">
      <Card
        title="浏览器通知权限"
        desc="页面打开时接收番茄钟完成与每日待复习提醒；不会在后台偷偷唤醒浏览器。"
        icon={<Bell size={17} />}
        testId="notifications"
      >
        <SettingRow
          title="通知授权状态"
          desc={permission === 'unsupported'
            ? '当前浏览器不支持 Web Notification，仍可在应用内查看提醒。'
            : denied ? '通知已被浏览器拒绝，请在地址栏左侧的站点设置中重新允许。'
              : granted ? '浏览器已允许 Attention 发送系统通知。' : '点击开启后，浏览器会弹出授权提示。'}
        >
          <div className="sc-inline-actions">
            <span className="sc-mic-status" data-notification-permission={permission}>
              <Badge tone={granted ? 'green' : denied ? 'danger' : 'neutral'}>{PERMISSION_LABEL[permission]}</Badge>
            </span>
            <button type="button" className="sc-btn sc-btn-accent" data-notification-request disabled={!supported || requesting || granted} onClick={() => void requestPermission()}>
              <BellRing size={14} />{requesting ? '请求中…' : granted ? '已开启' : '开启通知'}
            </button>
            <button type="button" className="sc-btn" data-notification-test disabled={!supported || !granted} onClick={testNotification}>
              测试通知
            </button>
          </div>
        </SettingRow>
      </Card>

      <Card title="学习提醒" desc="提醒偏好按当前账号保存在本浏览器。" icon={<Timer size={17} />} testId="reminders">
        <SettingRow title="番茄钟完成提醒" desc="专注计时结束时发送一条系统通知，并沿用番茄钟内的提示音。">
          <Switch label="番茄钟完成提醒" testId="pomodoro-notify" checked={settings.pomodoroNotify} onChange={(next) => update({ pomodoroNotify: next })} />
        </SettingRow>
        <SettingRow title="FSRS-6 每日待复习提醒" desc="当天有到期知识点时，在设定时间之后提醒一次。">
          <Switch label="FSRS-6 每日待复习提醒" testId="fsrs-notify" checked={settings.fsrsNotify} onChange={(next) => update({ fsrsNotify: next })} />
        </SettingRow>
        <SettingRow title="每日提醒时间" desc="按设备本地时区计算，当天只提醒一次。">
          <label className="sc-time-field">
            <Clock size={14} aria-hidden />
            <input
              type="time"
              aria-label="每日提醒时间"
              data-reminder-time
              value={settings.reviewReminderTime}
              disabled={!settings.fsrsNotify}
              onChange={(event) => update({ reviewReminderTime: event.target.value || '20:00' })}
            />
          </label>
        </SettingRow>
      </Card>
    </div>
  )
}
