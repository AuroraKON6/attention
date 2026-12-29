import { contextBridge, ipcRenderer } from 'electron'
import type {
  AttentionDesktopAPI, DesktopAuthState, MiniTimerControlAction, UpdateState,
} from './types'

const api: AttentionDesktopAPI = {
  platform: process.platform as 'darwin' | 'win32' | 'linux',
  setTitleBarTheme: theme => ipcRenderer.invoke('desktop:setTitleBarTheme', theme),
  getSettings: () => ipcRenderer.invoke('desktop:settings'),
  saveSettings: patch => ipcRenderer.invoke('desktop:save', patch),
  testRelay: input => ipcRenderer.invoke('desktop:test', input),
  testAi: input => ipcRenderer.invoke('desktop:testAi', input),
  revealSecret: kind => ipcRenderer.invoke('desktop:revealSecret', kind),
  openDataDir: () => ipcRenderer.invoke('desktop:open'),
  getUpdateState: () => ipcRenderer.invoke('desktop:state'),
  checkForUpdates: () => ipcRenderer.invoke('desktop:check'),
  downloadUpdate: () => ipcRenderer.invoke('desktop:download'),
  installAndRestart: () => ipcRenderer.invoke('desktop:install'),
  onUpdateState(listener) {
    const receive = (_event: Electron.IpcRendererEvent, state: UpdateState) => listener(state)
    ipcRenderer.on('desktop:update', receive)
    return () => ipcRenderer.removeListener('desktop:update', receive)
  },
  authState: () => ipcRenderer.invoke('desktop:authState'),
  authConfig: () => ipcRenderer.invoke('desktop:authConfig'),
  authSetServer: url => ipcRenderer.invoke('desktop:authSetServer', url),
  authSendCode: input => ipcRenderer.invoke('desktop:authSendCode', input),
  authVerify: input => ipcRenderer.invoke('desktop:authVerify', input),
  authPasswordLogin: (identifier, password) => ipcRenderer.invoke('desktop:authPasswordLogin', { identifier, password }),
  authRedeem: code => ipcRenderer.invoke('desktop:authRedeem', code),
  authLogout: () => ipcRenderer.invoke('desktop:authLogout'),
  authEnterOffline: () => ipcRenderer.invoke('desktop:authEnterOffline'),
  authRetryOnline: () => ipcRenderer.invoke('desktop:authRetryOnline'),
  applyStagedBackup: candidateId => ipcRenderer.invoke('desktop:applyStagedBackup', candidateId),
  uiPrefsLoad: userId => ipcRenderer.invoke('desktop:uiPrefsLoad', userId),
  uiPrefsSave: (userId, data) => ipcRenderer.invoke('desktop:uiPrefsSave', { userId, data }),
  agentPickDirectory: () => ipcRenderer.invoke('desktop:agentPickDirectory'),
  agentRevoke: () => ipcRenderer.invoke('desktop:agentRevoke'),
  miniTimerUpdate: snapshot => ipcRenderer.invoke('desktop:miniTimerUpdate', snapshot),
  miniTimerOpen: () => ipcRenderer.invoke('desktop:miniTimerOpen'),
  miniTimerClose: () => ipcRenderer.invoke('desktop:miniTimerClose'),
  onMiniTimerControl(listener) {
    const receive = (_event: Electron.IpcRendererEvent, action: MiniTimerControlAction) => {
      if (action === 'toggle' || action === 'reset') listener(action as MiniTimerControlAction)
    }
    ipcRenderer.on('desktop:miniTimerControl', receive)
    return () => ipcRenderer.removeListener('desktop:miniTimerControl', receive)
  },
  onAuthState(listener) {
    const receive = (_event: Electron.IpcRendererEvent, state: DesktopAuthState) => listener(state)
    ipcRenderer.on('desktop:auth', receive)
    return () => ipcRenderer.removeListener('desktop:auth', receive)
  },
}
if (process.isMainFrame) contextBridge.exposeInMainWorld('attentionDesktop', api)
