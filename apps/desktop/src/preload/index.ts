import type { TaskUpdate } from '../shared/tasks'
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { LibraryAction, Reference } from '../shared/library'

contextBridge.exposeInMainWorld('remna', {
  backup: restore => ipcRenderer.invoke('backup', restore),
  batch: id => ipcRenderer.invoke('batch', id),
  async runTask(task, onUpdate) {
    const listener = (_event: IpcRendererEvent, update: TaskUpdate) => {
      if (update.taskId === task.taskId && update.version === task.version) onUpdate?.(update)
    }
    if (onUpdate) ipcRenderer.on('agent:update', listener)
    try {
      return await ipcRenderer.invoke('agent:run', task)
    } finally {
      if (onUpdate) ipcRenderer.removeListener('agent:update', listener)
    }
  },
  cancelTask: taskId => ipcRenderer.invoke('agent:cancel', taskId),
  citation: id => ipcRenderer.invoke('citation', id),
  addDocument: input => ipcRenderer.invoke('addDocument', input),
  document: id => ipcRenderer.invoke('document', id),
  documents: () => ipcRenderer.invoke('documents'),
  transcribe: bytes => ipcRenderer.invoke('transcribe', bytes),
  settings: kind => ipcRenderer.invoke('settings', kind),
  configure: (kind, update) => ipcRenderer.invoke('configure', kind, update),
  probe: update => ipcRenderer.invoke('probe', update),
  library: (request: LibraryAction) => ipcRenderer.invoke('library', request),
  preview: (card: Reference) => ipcRenderer.invoke('preview', card),
  answer: (card: Reference) => ipcRenderer.invoke('answer', card)
} satisfies Window['remna'])
