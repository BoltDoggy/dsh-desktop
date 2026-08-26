import { Menu, Tray, nativeImage, type MenuItemConstructorOptions } from 'electron'
import icon from '../../resources/icon.png?asset'

export interface TrayActions {
  showMainWindow: () => void
  restartDsh: () => void
  checkForUpdates: () => void
}

/**
 * Tray icon (docs/dsh-electron-desktop.md §3.1 "macOS 关窗不退出"): keeps the
 * app — and with it the dsh sidecar — alive after the last window closes, and
 * offers reopen/restart/quit while no window (and on win/linux no menu bar)
 * exists. Returns null when the environment cannot provide a tray; callers
 * fall back to quit-on-window-closed.
 */
export function setupTray(actions: TrayActions): Tray | null {
  const image = nativeImage.createFromPath(icon).resize({ width: 16, height: 16 })
  let tray: Tray
  try {
    tray = new Tray(image)
  } catch (error) {
    console.error(`[tray] creation failed: ${String(error)}`)
    return null
  }
  tray.setToolTip('DeepSeek Harness')

  const template: MenuItemConstructorOptions[] = [
    { label: '打开主窗口', click: () => actions.showMainWindow() },
    { type: 'separator' },
    { label: '重启 dsh 服务', click: () => actions.restartDsh() },
    { label: '检查更新…', click: () => actions.checkForUpdates() },
    { type: 'separator' },
    { role: 'quit' }
  ]
  tray.setContextMenu(Menu.buildFromTemplate(template))

  // Windows convention: single left-click reopens the window, right-click
  // opens the menu. On macOS the menu opens on click (platform convention)
  // and the click event is not delivered once a context menu is set; Linux
  // click delivery varies by desktop environment.
  if (process.platform === 'win32') tray.on('click', () => actions.showMainWindow())

  console.log('[tray] created')
  return tray
}
