import { useEffect, useState } from 'react'
import { Mic, MessageSquare, Volume2 } from 'lucide-react'
import { VoicePill } from '../../components/VoicePill'
import { useApp } from '../../state/app'
import { Badge, Card, SettingRow, Switch } from './settingsUi'
import type { UserSettings } from './settingsStore'

type MicState = 'unknown' | 'checking' | 'granted' | 'denied' | 'unavailable'

const MIC_LABEL: Record<MicState, string> = {
  unknown: '未检测',
  checking: '检测中…',
  granted: '已授权',
  denied: '未授权 / 已拒绝',
  unavailable: '未检测到麦克风',
}

const MIC_GUIDE: Record<MicState, string> = {
  unknown: '点击「检测麦克风权限」或按住下方口述胶囊，浏览器会询问一次麦克风权限。',
  checking: '正在向浏览器查询麦克风权限状态…',
  granted: '麦克风已可用。按住口述胶囊可查看实时声波，松开或再次点击结束测试。',
  denied: '麦克风权限被拒绝。请在浏览器地址栏左侧的站点设置中允许「麦克风」，然后重新检测。',
  unavailable: '当前设备或浏览器未提供麦克风设备；可改用键盘输入或检查系统输入设备。',
}

export function ChatVoiceSection({
  settings, update,
}: {
  settings: UserSettings
  update: (patch: Partial<UserSettings>) => void
}) {
  const { toast } = useApp()
  const [recording, setRecording] = useState(false)
  const [micState, setMicState] = useState<MicState>('unknown')
  const [checking, setChecking] = useState(false)

  const refreshPermission = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicState('unavailable')
      return
    }
    try {
      const permissions = navigator.permissions
      if (!permissions?.query) return
      const status = await permissions.query({ name: 'microphone' } as PermissionDescriptor)
      const map = (state: PermissionState): MicState => state === 'granted' ? 'granted' : state === 'denied' ? 'denied' : 'unknown'
      setMicState((prev) => (prev === 'granted' && status.state === 'prompt' ? prev : map(status.state)))
      status.onchange = () => setMicState(map(status.state))
    } catch {
      /* Permission API may not support microphone; the manual check still works. */
    }
  }

  useEffect(() => { void refreshPermission() }, [])

  const checkMic = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicState('unavailable')
      toast('当前浏览器不支持麦克风采集')
      return
    }
    setChecking(true)
    setMicState('checking')
    let stream: MediaStream | null = null
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      setMicState('granted')
      toast('麦克风工作正常')
    } catch (error) {
      const name = error instanceof DOMException ? error.name : ''
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        setMicState('unavailable')
        toast('没有找到可用的麦克风设备')
      } else {
        setMicState('denied')
        toast('未获得麦克风权限，请在浏览器站点设置中允许')
      }
    } finally {
      stream?.getTracks().forEach((track) => track.stop())
      setChecking(false)
    }
  }

  const speakSample = () => {
    if (!('speechSynthesis' in window) || !window.SpeechSynthesisUtterance) {
      toast('当前浏览器不支持语音朗读')
      return
    }
    try {
      window.speechSynthesis.cancel()
      const utterance = new SpeechSynthesisUtterance('欢迎使用 Attention，这是语音朗读测试。')
      utterance.lang = 'zh-CN'
      utterance.onerror = () => toast('浏览器朗读失败，请检查系统语音设置')
      window.speechSynthesis.speak(utterance)
      toast('正在试听朗读')
    } catch {
      toast('无法启动语音朗读')
    }
  }

  const speechSupported = typeof window !== 'undefined' &&
    Boolean((window as Window & { webkitSpeechRecognition?: unknown; SpeechRecognition?: unknown }).SpeechRecognition ||
      (window as Window & { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition)

  return (
    <div className="sc-stack">
      <Card title="口述语音输入" desc="说话代替打字，适用于复习回答、学习记录与 AI 提问。" icon={<Mic size={17} />} testId="chat-voice">
        <SettingRow title="启用口述语音输入" desc={speechSupported ? '当前浏览器支持语音识别；首次使用会请求麦克风权限。' : '当前浏览器未提供语音识别，但可先测试麦克风采集与权限状态。'}>
          <Switch label="启用口述语音输入" testId="voice-input" checked={settings.voiceInput} onChange={(next) => update({ voiceInput: next })} />
        </SettingRow>
        <div className="sc-mic-panel" data-mic-panel>
          <div className="sc-mic-head">
            <div>
              <strong><Mic size={15} />麦克风权限</strong>
              <span className="sc-mic-status" data-mic-permission={micState}>
                <Badge tone={micState === 'granted' ? 'green' : micState === 'denied' ? 'danger' : 'neutral'}>{MIC_LABEL[micState]}</Badge>
              </span>
            </div>
            <button type="button" className="sc-btn" data-mic-check disabled={checking} onClick={() => void checkMic()}>
              {checking ? '检测中…' : '检测麦克风权限'}
            </button>
          </div>
          <p className="sc-hint">{MIC_GUIDE[micState]}</p>
          <div className="sc-voice-demo">
            <VoicePill
              recording={recording && settings.voiceInput}
              reactive="mic"
              showTime
              slideToCancel={false}
              mode="auto"
              label="测试口述语音"
              disabled={!settings.voiceInput}
              onStart={() => { setRecording(true); setMicState('granted') }}
              onStop={() => { setRecording(false); void refreshPermission() }}
            />
            <span className="sc-voice-state" data-voice-recording={recording ? 'on' : 'off'}>
              {!settings.voiceInput ? '口述语音输入已关闭' : recording ? '正在采集麦克风…点击停止' : '点击或按住测试麦克风波形'}
            </span>
          </div>
        </div>
      </Card>

      <Card title="语音朗读与对话输出" desc="控制朗读入口和回答的呈现节奏。" icon={<Volume2 size={17} />} testId="chat-output">
        <SettingRow title="TTS 语音朗读" desc="优先使用云端 AI 朗读回答；未配置云端语音时自动退回浏览器朗读。">
          <Switch
            label="TTS 语音朗读"
            testId="tts-enabled"
            checked={settings.ttsEnabled}
            onChange={(next) => {
              update({ ttsEnabled: next })
              if (!next) window.speechSynthesis?.cancel()
            }}
          />
        </SettingRow>
        <div className="sc-inline-actions sc-tts-try">
          <button type="button" className="sc-btn" data-tts-test disabled={!settings.ttsEnabled} onClick={speakSample}>
            <Volume2 size={14} />试听朗读
          </button>
          <span className="sc-hint">{settings.ttsEnabled ? '将使用系统或云端语音朗读一句示例。' : '开启 TTS 语音朗读后可试听。'}</span>
        </div>
        <SettingRow title="对话流式输出" desc="开启后回答边生成边显示；关闭后等待完整回答再一次性呈现。">
          <Switch label="对话流式输出" testId="streaming" checked={settings.streaming} onChange={(next) => update({ streaming: next })} />
        </SettingRow>
        <div className="sc-note-box">
          <MessageSquare size={16} strokeWidth={1.8} aria-hidden />
          <div>
            <strong>输出偏好</strong>
            <p>对话偏好保存在当前账号的浏览器设置中，刷新或重新打开应用后继续生效。</p>
          </div>
        </div>
      </Card>
    </div>
  )
}
