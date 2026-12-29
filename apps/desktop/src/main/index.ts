import { openLibrary } from './database'
import { registerLibrary } from './library-ipc'
import { registerBackend } from './rehearsal-ipc'
import { startBackend } from './sidecar/backend'
import { backendSession } from './sidecar/session'
import { agentCommand } from './sidecar/transport'
import { app, BrowserWindow, dialog, safeStorage } from 'electron'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, sep } from 'node:path'

app.setName('Remna')

function rehearsalDir() {
  if (process.env.REMNA_REHEARSAL !== '1') return
  const flag = '--user-data-dir='
  const dirs = process.argv.filter(arg => arg.startsWith(flag))
  const path = dirs[0]?.slice(flag.length)
  if (dirs.length !== 1 || !path || !isAbsolute(path)) throw new Error('演练需要独立的临时目录')
  const dir = realpathSync(path)
  if (![tmpdir(), '/tmp'].some(root => dir.startsWith(realpathSync(root) + sep))) {
    throw new Error('演练需要独立的临时目录')
  }
  return dir
}

async function createWindow(dir?: string) {
  const window = new BrowserWindow({
    title: 'Remna',
    width: 1080,
    height: 760,
    minWidth: 640,
    minHeight: 510,
    show: false,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      additionalArguments: dir ? ['--remna-rehearsal'] : [],
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  const session = window.webContents.session
  session.setPermissionRequestHandler((source, permission, respond, details) => {
    const audio = permission === 'media' && 'mediaTypes' in details && details.mediaTypes?.length === 1 &&
      details.mediaTypes[0] === 'audio'
    respond(source === window.webContents && !!audio)
  })
  if (dir) {
    const command = agentCommand(app.isPackaged, app.isPackaged ? process.resourcesPath : app.getAppPath())
    const backend = await backendSession(() => startBackend(command, dir, 20_000, safeStorage), state => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('backend:state', state)
    })
    registerBackend(window, backend, dir)
    app.once('will-quit', event => {
      event.preventDefault()
      void backend.close().finally(() => setImmediate(() => app.quit()))
    })
  } else {
    const library = openLibrary(join(app.getPath('userData'), 'remna.sqlite'))
    app.once('will-quit', () => library.close())
    registerLibrary(window, library)
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.once('ready-to-show', () => window.show())
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (!app.isPackaged && devUrl) await window.loadURL(devUrl)
  else await window.loadFile(join(__dirname, '../renderer/index.html'))
}

async function start() {
  const dir = rehearsalDir()
  if (dir) {
    app.setPath('userData', dir)
    if (!app.requestSingleInstanceLock()) return app.quit()
  }
  await app.whenReady()
  await createWindow(dir)
}

start().catch(error => {
  dialog.showErrorBox('Remna 启动失败', process.env.REMNA_REHEARSAL === '1'
    ? '请检查演练目录、后端版本和运行状态。' : String(error))
  app.quit()
})

app.on('window-all-closed', () => app.quit())
