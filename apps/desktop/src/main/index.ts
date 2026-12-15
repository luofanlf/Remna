import { openLibrary } from './database'
import { registerLibrary } from './library-ipc'
import { app, BrowserWindow, dialog } from 'electron'
import { join } from 'node:path'

app.setName('Remna')

async function createWindow(library: ReturnType<typeof openLibrary>) {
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
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  registerLibrary(window, library)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.once('ready-to-show', () => window.show())
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (!app.isPackaged && devUrl) await window.loadURL(devUrl)
  else await window.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(async () => {
  const library = openLibrary(join(app.getPath('userData'), 'remna.sqlite'))
  app.once('will-quit', () => library.close())
  await createWindow(library)
}).catch(error => {
  dialog.showErrorBox('Remna 启动失败', String(error))
  app.quit()
})

app.on('window-all-closed', () => app.quit())
