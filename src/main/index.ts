import {
  app,
  shell,
  BrowserWindow,
  ipcMain,
  Menu,
  type Tray,
  type MenuItemConstructorOptions
} from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { DshManager } from './dsh'
import { setupUpdater, checkForUpdates } from './updater'
import { setupTray } from './tray'

let mainWindow: BrowserWindow | null = null
let manager: DshManager | null = null
let tray: Tray | null = null
let cleanedUp = false

function isLocalPageUrl(url: string): boolean {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl && url.startsWith(devUrl)) return true
  return url.startsWith('file://')
}

function isSidecarUrl(url: string): boolean {
  const { port } = manager?.status ?? { port: null }
  return port !== null && url.startsWith(`http://127.0.0.1:${port}`)
}

function loadLocalPage(win: BrowserWindow): void {
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function createWindow(): void {
  // Create the browser window.
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#101014',
    title: 'DeepSeek Harness',
    // hiddenInset keeps the native title bar: traffic lights inset at
    // (16,16) and a system-managed drag strip across the top. The drag strip
    // is where the user grabs the window; page content starts below it.
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 8 },
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })
  mainWindow = win

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    void shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // The dsh web UI has no drag region of its own and hiddenInset leaves no
  // usable native strip over web content, so inject one: a transparent strip
  // pinned to the top of the sidecar page. It sits over the page's own top
  // padding, so no interactive element is swallowed (verified against the
  // sidebar/header layout).
  const SIDECAR_DRAG_CSS = `
    body::before {
      content: '';
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      height: 28px;
      -webkit-app-region: drag;
      z-index: 2147483647;
    }
  `
  win.webContents.on('did-navigate', (_event, url) => {
    if (isSidecarUrl(url)) void win.webContents.insertCSS(SIDECAR_DRAG_CSS)
  })

  // In-page navigation stays inside our origins (local page + sidecar); any
  // other destination goes to the default browser.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isLocalPageUrl(url) || isSidecarUrl(url)) return
    event.preventDefault()
    if (/^https?:/i.test(url)) void shell.openExternal(url)
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  loadLocalPage(win)

  // A recreated window (macOS dock re-activate) jumps straight to the UI when
  // the sidecar is already serving.
  const status = manager?.status
  if (status?.state === 'ready' && status.url) void win.loadURL(status.url)
}

/** Show/focus the window, recreating it if it was closed (tray, relaunch). */
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function startDsh(): void {
  if (!manager) {
    manager = new DshManager()
    manager.onState((status) => {
      const win = mainWindow
      if (!win || win.isDestroyed()) return
      if (status.state === 'ready' && status.url) {
        void win.loadURL(status.url)
        return
      }
      // A dead sidecar means the local error page goes back into the window.
      if (isSidecarUrl(win.webContents.getURL())) loadLocalPage(win)
      win.webContents.send('dsh:state', status)
    })
  }
  void manager.start()
}

/** Application menu: sidecar controls plus the standard role menus. */
function setupMenu(): void {
  const isMac = process.platform === 'darwin'
  const appMenu: MenuItemConstructorOptions[] = isMac ? [{ role: 'appMenu' }] : []
  const quitMenu: MenuItemConstructorOptions[] = isMac ? [] : [{ role: 'quit' }]
  const template: MenuItemConstructorOptions[] = [
    ...appMenu,
    {
      label: '文件',
      submenu: [
        {
          label: '重启 dsh 服务',
          accelerator: 'CmdOrCtrl+Alt+R',
          click: () => void manager?.restart()
        },
        {
          label: '检查更新…',
          click: () => checkForUpdates()
        },
        { type: 'separator' },
        ...quitMenu
      ]
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

async function cleanup(): Promise<void> {
  if (cleanedUp) return
  cleanedUp = true
  await manager?.teardown('stopped')
}

const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showMainWindow()
  })

  // This method will be called when Electron has finished
  // initialization and is ready to create browser windows.
  // Some APIs can only be used after this event occurs.
  app.whenReady().then(() => {
    // Set app user model id for windows
    electronApp.setAppUserModelId('com.electron')

    // Default open or close DevTools by F12 in development
    // and ignore CommandOrControl + R in production.
    // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    ipcMain.handle('dsh:get-status', () => manager?.status ?? null)
    ipcMain.handle('dsh:restart', async () => {
      if (!manager) return null
      await manager.restart()
      return manager.status
    })
    ipcMain.handle('dsh:reveal-log', () => {
      const logFile = manager?.status.logFile ?? null
      if (logFile === null) return false
      shell.showItemInFolder(logFile)
      return true
    })

    setupMenu()
    createWindow()
    startDsh()
    tray = setupTray({
      showMainWindow,
      restartDsh: () => void manager?.restart(),
      checkForUpdates
    })
    // Background update checks against GitHub Releases; cleanup() runs before
    // quit-and-install so the sidecar is reaped first.
    setupUpdater(() => cleanup())

    app.on('activate', function () {
      // On macOS it's common to re-create a window in the app when the
      // dock icon is clicked and there are no other windows open.
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    // Stay resident: on macOS by convention, elsewhere via the tray (the app
    // menu is gone with the window, so quitting comes from the tray menu).
    // Without a tray (creation failed, no system-tray support) fall back to
    // the quit-on-close behavior.
    if (process.platform === 'darwin' || tray) return
    app.quit()
  })

  // Remove the tray icon explicitly; quitting without destroy() can leave a
  // ghost icon behind on Windows/Linux.
  app.on('will-quit', () => tray?.destroy())

  // Tear the sidecar down before the process goes away: one SIGTERM, a 6s
  // drain budget, then SIGKILL (DshManager.teardown). Quitting is deferred
  // until the child is gone so no dsh process outlives the app.
  app.on('before-quit', (event) => {
    if (cleanedUp) return
    event.preventDefault()
    void cleanup().then(() => app.quit())
  })

  // Last resort for exits that skip the before-quit handshake.
  process.on('exit', () => manager?.killSync())
}
