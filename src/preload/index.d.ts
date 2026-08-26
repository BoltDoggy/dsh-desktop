import type { ElectronAPI } from '@electron-toolkit/preload'
import type { DshApi } from '../shared/dsh'

declare global {
  interface Window {
    electron: ElectronAPI
    api: { dsh: DshApi }
  }
}
