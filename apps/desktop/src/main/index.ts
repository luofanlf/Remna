import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'

app.setName('Remna')

async function createWindow() {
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

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.once('ready-to-show', () => window.show())
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (!app.isPackaged && devUrl) await window.loadURL(devUrl)
  else await window.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(async () => {
  await createWindow()
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) void createWindow()
  })
})

app.on('window-all-closed', () => app.quit())
