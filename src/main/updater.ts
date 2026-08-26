import { app, dialog } from 'electron'
import { autoUpdater, type Logger } from 'electron-updater'

/**
 * Background auto-update against GitHub Releases (docs/dsh-electron-desktop.md
 * §5 M2). The feed comes from the electron-builder publish config baked into
 * app-update.yml at build time. Update checks are strictly best-effort:
 * failures log and never disturb the session.
 *
 * macOS note: applying updates requires a signed build (Squirrel.Mac
 * verifies the new bundle's signature); unsigned dev builds only log errors.
 */

const STARTUP_DELAY_MS = 10_000
const RECHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

const logger: Logger = {
  info: (message) => console.log(`[update] ${String(message)}`),
  warn: (message) => console.warn(`[update] ${String(message)}`),
  error: (message) => console.error(`[update] ${String(message)}`),
  debug: (message) => console.log(`[update:debug] ${String(message)}`)
}

/** True for the in-flight check triggered from the menu (wants UI feedback). */
let manualCheck = false

let prepareQuit: () => Promise<void> = async () => {}

async function runCheck(isManual: boolean): Promise<void> {
  manualCheck = isManual
  try {
    await autoUpdater.checkForUpdates()
  } catch (error) {
    // Network/feed errors also arrive via the 'error' event, which owns the
    // manual-failure dialog; swallow the promise rejection here.
    console.error(`[update] check failed: ${String(error)}`)
  }
}

/** Wire event handlers and schedule background checks. Dev mode is a no-op. */
export function setupUpdater(beforeInstall: () => Promise<void>): void {
  prepareQuit = beforeInstall
  if (!app.isPackaged) {
    console.log('[update] dev run — auto-update disabled')
    return
  }
  autoUpdater.logger = logger
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true

  autoUpdater.on('update-not-available', (info) => {
    if (!manualCheck) return
    manualCheck = false
    void dialog.showMessageBox({
      type: 'info',
      message: '已是最新版本',
      detail: `当前版本 ${info.version ?? app.getVersion()}`
    })
  })

  autoUpdater.on('error', (error) => {
    if (!manualCheck) return
    manualCheck = false
    void dialog.showMessageBox({
      type: 'warning',
      message: '检查更新失败',
      detail: String(error)
    })
  })

  autoUpdater.on('update-downloaded', (info) => {
    console.log(`[update] ${info.version ?? '?'} downloaded, prompting to install`)
    void dialog
      .showMessageBox({
        type: 'info',
        message: '更新已就绪',
        detail: `新版本 ${info.version ?? '?'} 已下载，重启后安装。`,
        buttons: ['重启并安装', '稍后'],
        defaultId: 0,
        cancelId: 1
      })
      .then(async ({ response }) => {
        if (response !== 0) return
        // Reap the sidecar first so quit-and-install leaves nothing behind.
        await prepareQuit()
        autoUpdater.quitAndInstall()
      })
  })

  setTimeout(() => void runCheck(false), STARTUP_DELAY_MS).unref?.()
  setInterval(() => void runCheck(false), RECHECK_INTERVAL_MS).unref?.()
}

/** Menu entry: explicit check with user-facing feedback. */
export function checkForUpdates(): void {
  if (!app.isPackaged) {
    void dialog.showMessageBox({
      type: 'info',
      message: '开发模式不支持检查更新',
      detail: 'auto-update 仅在打包后的 App 中可用。'
    })
    return
  }
  void runCheck(true)
}
