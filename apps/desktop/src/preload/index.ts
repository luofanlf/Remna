import { contextBridge, ipcRenderer } from 'electron'
import type { LibraryAction } from '../shared/library'

contextBridge.exposeInMainWorld('remna', {
  library: (request: LibraryAction) => ipcRenderer.invoke('library', request)
} satisfies Window['remna'])
