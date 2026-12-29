import { useState } from 'react'
import { Bell, BellOff, ChevronDown, SlidersHorizontal, Plus, X } from 'lucide-react'
import { Button, Segmented } from '../components/ui'
import { api } from '../api'
import type { SourceItem } from '../api/v3types'
import type { Mode, Settings } from '../api/v3_study'
import { navigate } from '../lib/hooks'
import { authorize, enabled, silence } from './notifications'

export const labels = { free: '自由', gentle: '温和', strict: '严格' }
const hints = {
  free: '只计时和记录。今天不再安排任务或发送提醒。',
  gentle: '按顺序确认学习进度，全部完成后自动打卡。',
  strict: '确认任务后，用两分钟回答一道原文问题。通过后打卡。',
}

interface Props {
  settings: Settings
  sources: (SourceItem & { capabilities?: { timeline: boolean } })[]
  multiple: boolean
  busy: boolean
  save: (patch: Partial<Settings>) => void
}

export function ModeSettings({ settings: s, sources, multiple, busy, save }: Props) {
  const [device, setDevice] = useState(enabled(api.userId))
  const ids = s.source_ids
  const choices = sources.filter(item => !ids.includes(item.source_id))
  const scope = api.userId
  async function switchAlerts() {
    if (device) silence(scope)
    else await authorize(scope)
    setDevice(enabled(scope))
    window.dispatchEvent(new Event('study-reminders'))
  }

  return <section className="study-panel settings-panel">
    <div className="study-line">
      <h2><SlidersHorizontal size={17}/>监督方式</h2>
      <Segmented<Mode> label="监督方式" value={s.mode}
        options={(['free', 'gentle', 'strict'] as const).map(value => ({ value, label: labels[value], disabled: busy }))}
        onChange={mode => mode !== s.mode && save({ mode })} />
    </div>
    <p>{hints[s.mode]}</p>
    {s.mode !== 'free' && <>
      <div className="study-line plan-heading"><h3>计划资料</h3><span>{s.minutes} 分钟 / 天</span></div>
      <ol className="plan-sources">
        {ids.map((id, index) => {
          const src = sources.find(item => item.source_id === id)
          const needText = src?.compiled === false || (src?.kind === 'video' && !src.capabilities?.timeline)
          return <li key={id}>
            <span>{index + 1}</span>
            <div>{src?.title || '资料不可用'}
              {needText && <p>暂无时间线，请在工作台补交字幕。</p>}
              {!multiple && index > 0 && <p>当前权益仅安排第一份资料。</p>}
            </div>
            <Button variant="ghost" disabled={busy} icon={<X size={16}/>} aria-label={'移出计划 ' + src?.title}
              onClick={() => save({ source_ids: ids.filter(value => value !== id) })}/>
          </li>
        })}
      </ol>
      {choices.length > 0 && <label className="source-picker">
        <Plus size={16}/>
        <select aria-label="加入计划" disabled={busy} value="" onChange={e => {
          if (e.target.value) save({ source_ids: multiple ? [...ids, e.target.value] : [e.target.value] })
        }}>
          <option value="" disabled>{!multiple && ids.length ? '更换资料（免费单来源）' : '加入计划'}</option>
          {choices.map(item => <option key={item.source_id} value={item.source_id}>{item.title}</option>)}
        </select>
      </label>}
      {!sources.length && <Button onClick={() => navigate('learn')} icon={<Plus size={16}/>}>去工作台添加资料</Button>}
    </>}
    <details>
      <summary><ChevronDown size={15}/>时间与提醒</summary>
      <form key={JSON.stringify([s.minutes, s.tz, s.next_tz, s.reminder, s.recall])}
        onSubmit={event => {
          event.preventDefault()
          const data = new FormData(event.currentTarget)
          const tz = String(data.get('tz')).trim()
          const minutes = Number(data.get('minutes'))
          save({ ...(tz !== (s.next_tz || s.tz) && { tz }), ...(s.minutes !== minutes && { minutes }),
            reminder: String(data.get('time') || '') || null, recall: data.has('recall') })
        }}>
        <label>每日分钟<input type="number" required name="minutes" min={30} max={60} defaultValue={s.minutes}/></label>
        <label>学习时区<input name="tz" required defaultValue={s.next_tz || s.tz} placeholder="Asia/Shanghai"/></label>
        <p>{s.next_tz ? '下一学习日启用 ' + s.next_tz : '时区变更从下一学习日生效。'}</p>
        <label>每日提醒<input type="time" name="time" defaultValue={s.reminder || ''}/></label>
        <label>完成后显示复习入口<input name="recall" type="checkbox" defaultChecked={s.recall}/></label>
        <Button disabled={busy} type="submit">保存时间与提醒</Button>
      </form>
      {s.mode !== 'free' && <>
        <Button variant="ghost" icon={device ? <BellOff size={15}/> : <Bell size={15}/>}
          disabled={!device && !s.reminder} onClick={switchAlerts}>{device ? '关闭本设备通知' : '允许本设备通知'}</Button>
        <p>{device ? '前台运行或恢复时检查。阅读、写作和计时期间静默。' : '仅应用内显示。保存提醒时间后，可单独授权本设备。'}</p>
      </>}
    </details>
  </section>
}
