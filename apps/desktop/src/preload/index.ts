import { contextBridge, ipcRenderer } from 'electron'
import type { LibraryAction, Reference } from '../shared/library'

contextBridge.exposeInMainWorld('remna', {
  library: (request: LibraryAction) => ipcRenderer.invoke('library', request),
  answer: (card: Reference) => ipcRenderer.invoke('answer', card)
} satisfies Window['remna'])
