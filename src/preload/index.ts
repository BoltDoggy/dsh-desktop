import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import type { DshApi, DshStatus } from '../shared/dsh'

// Custom APIs for renderer
const api: { dsh: DshApi } = {
  dsh: {
    getStatus: (): Promise<DshStatus | null> => ipcRenderer.invoke('dsh:get-status'),
    restart: (): Promise<DshStatus | null> => ipcRenderer.invoke('dsh:restart'),
    selectWorkspace: (): Promise<string | null> => ipcRenderer.invoke('dsh:select-workspace'),
    recheckCredentials: (): Promise<boolean> => ipcRenderer.invoke('dsh:recheck-credentials'),
    revealLog: (): Promise<boolean> => ipcRenderer.invoke('dsh:reveal-log'),
    onState: (listener: (status: DshStatus) => void): (() => void) => {
      const subscription = (_event: IpcRendererEvent, status: DshStatus): void => listener(status)
      ipcRenderer.on('dsh:state', subscription)
      return () => {
        ipcRenderer.removeListener('dsh:state', subscription)
      }
    }
  }
}

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
