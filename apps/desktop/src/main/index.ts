import { app, BrowserWindow, dialog, safeStorage } from 'electron'
import { join } from 'node:path'
import { registerBackend } from './library-ipc'
import { BackendRpcError, startBackend } from './sidecar/backend'
import { backendSession } from './sidecar/session'
import { agentCommand } from './sidecar/transport'

app.setName('Remna')

// Independent QA suites may use their own Playwright config.
const isolatedWorker = process.env.TEST_WORKER_INDEX !== undefined && app.commandLine.hasSwitch('user-data-dir')
const background = process.env.REMNA_BACKGROUND === '1' ||
  (isolatedWorker && process.env.REMNA_BACKGROUND !== '0')
if (background && process.platform === 'darwin') app.setActivationPolicy('accessory')

async function start() {
  if (!app.requestSingleInstanceLock()) return app.quit()
  await app.whenReady()
  if (process.platform === 'darwin') {
    if (background) app.dock?.hide()
    else if (!app.isPackaged) app.dock?.setIcon(join(app.getAppPath(), 'build/icon.png'))
  }
  const dir = app.getPath('userData')
  const window = new BrowserWindow({
    title: 'Remna',
    width: 1080,
    height: 760,
    minWidth: 640,
    minHeight: 510,
    show: false,
    focusable: !background,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: !background
    }
  })
  const contents = window.webContents
  contents.session.setPermissionRequestHandler((source, permission, respond, details) => {
    const audio = permission === 'media' && 'mediaTypes' in details && details.mediaTypes?.length === 1 &&
      details.mediaTypes[0] === 'audio'
    respond(source === contents && details.isMainFrame && !!audio)
  })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', event => event.preventDefault())
  app.on('second-instance', () => {
    if (background || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.focus()
  })

  const command = agentCommand(app.isPackaged, app.isPackaged ? process.resourcesPath : app.getAppPath())
  const backend = backendSession(() => startBackend(command, dir, 120_000, safeStorage), state => {
    if (!contents.isDestroyed()) contents.send('backend:state', state)
  })
  app.once('will-quit', event => {
    event.preventDefault()
    void backend.then(session => session.close()).catch(() => {}).finally(() => setImmediate(() => app.quit()))
  })
  const session = await backend
  if (window.isDestroyed()) return
  registerBackend(window, session, dir)
  if (!background) window.once('ready-to-show', () => window.show())
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (!app.isPackaged && devUrl) await window.loadURL(devUrl)
  else await window.loadFile(join(__dirname, '../renderer/index.html'))
}

start().catch(error => {
  const code = error instanceof BackendRpcError ? error.code : undefined
  let message = '无法打开本地资料库或连接后端。请检查应用版本、目录权限及磁盘空间，再重新启动。'
  if (code === -32020) message = '磁盘空间不足，无法保留升级副本。请释放空间后重新启动。'
  if (code === -32021) message = '资料库正被占用。请退出其他版本的 Remna 后重新启动。'
  if (code === -32004) message = '资料库未通过校验。请保留原目录和备份，检查资料库是否缺失或版本不兼容。'
  if (background) console.error('Remna 启动已停止', message)
  else dialog.showErrorBox('Remna 启动已停止', message)
  app.quit()
})

app.on('window-all-closed', () => app.quit())
