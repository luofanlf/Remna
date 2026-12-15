import { contextBridge, ipcRenderer } from 'electron'
import type { LibraryAction, Reference } from '../shared/library'

contextBridge.exposeInMainWorld('remna', {
  backup: restore => ipcRenderer.invoke('backup', restore),
  batch: id => ipcRenderer.invoke('batch', id),
  generate: input => ipcRenderer.invoke('generate', input),
  stopGeneration: token => ipcRenderer.invoke('stopGeneration', token),
  citation: id => ipcRenderer.invoke('citation', id),
  addDocument: input => ipcRenderer.invoke('addDocument', input),
  document: id => ipcRenderer.invoke('document', id),
  documents: () => ipcRenderer.invoke('documents'),
  transcribe: bytes => ipcRenderer.invoke('transcribe', bytes),
  grade: (card, response) => ipcRenderer.invoke('grade', card, response),
  cancelGrade: () => ipcRenderer.invoke('cancelGrade'),
  settings: kind => ipcRenderer.invoke('settings', kind),
  configure: (kind, update) => ipcRenderer.invoke('configure', kind, update),
  probe: update => ipcRenderer.invoke('probe', update),
  library: (request: LibraryAction) => ipcRenderer.invoke('library', request),
  preview: (card: Reference) => ipcRenderer.invoke('preview', card),
  answer: (card: Reference) => ipcRenderer.invoke('answer', card)
} satisfies Window['remna'])
