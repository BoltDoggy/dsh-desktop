import { app, Menu, Tray, nativeImage, type MenuItemConstructorOptions } from 'electron'
import icon from '../../resources/icon.png?asset'
import trayTemplate from '../../resources/tray-template.png?asset'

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
  // macOS: monochrome whale template image (adapts to the menu-bar's light or
  // dark appearance); the @2x sibling next to the file is picked up for
  // retina. Elsewhere: a shrunken copy of the colorful app icon.
  const image =
    process.platform === 'darwin'
      ? nativeImage.createFromPath(trayTemplate)
      : nativeImage.createFromPath(icon).resize({ width: 16, height: 16 })
  if (process.platform === 'darwin') image.setTemplateImage(true)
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
    // Explicit label: role:'quit' renders as English "Quit <package name>",
    // clashing with the Chinese menu.
    { label: '退出', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() }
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
