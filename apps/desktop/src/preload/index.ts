import type { TaskUpdate } from '../shared/tasks'
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { BackendState, LibraryAction, Reference } from '../shared/library'

contextBridge.exposeInMainWorld('remna', {
  onBackendState(callback) {
    const listener = (_event: IpcRendererEvent, state: BackendState) => callback(state)
    ipcRenderer.on('backend:state', listener)
    return () => { ipcRenderer.removeListener('backend:state', listener) }
  },
  practiceQueue: deckId => ipcRenderer.invoke('practiceQueue', deckId),
  importDocument: (title, bytes, format, expectedId) =>
    ipcRenderer.invoke('importDocument', title, bytes, format, expectedId),
  interviewProjects: () => ipcRenderer.invoke('interview:projects'),
  saveInterviewProject: project => ipcRenderer.invoke('interview:saveProject', project),
  deleteInterviewProject: project => ipcRenderer.invoke('interview:deleteProject', project),
  interviews: offset => ipcRenderer.invoke('interview:list', offset),
  interview: query => ipcRenderer.invoke('interview:get', query),
  interviewCommand: command => ipcRenderer.invoke('interview:command', command),
  releaseInterview: target => ipcRenderer.invoke('interview:release', target),
  interviewEvidence: query => ipcRenderer.invoke('interview:evidence', query),
  interviewSource: card => ipcRenderer.invoke('interview:citation', card),
  selectWorkspace: () => ipcRenderer.invoke('workspace:select'),
  releaseWorkspace: id => ipcRenderer.invoke('workspace:release', id),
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
  steering: target => ipcRenderer.invoke('agent:steering', target),
  steer: command => ipcRenderer.invoke('agent:steer', command),
  followUp: command => ipcRenderer.invoke('agent:followUp', command),
  followUpStatus: query => ipcRenderer.invoke('agent:followUpStatus', query),
  checkDrafts: query => ipcRenderer.invoke('draft:check', query),
  cancelTask: taskId => ipcRenderer.invoke('agent:cancel', taskId),
  citation: id => ipcRenderer.invoke('citation', id),
  document: id => ipcRenderer.invoke('document', id),
  documents: () => ipcRenderer.invoke('documents'),
  transcribe: (bytes, requestId) => ipcRenderer.invoke('transcribe', bytes, requestId),
  cancelTranscription: requestId => ipcRenderer.invoke('cancelTranscription', requestId),
  settings: kind => ipcRenderer.invoke('settings', kind),
  configure: (kind, update) => ipcRenderer.invoke('configure', kind, update),
  probe: update => ipcRenderer.invoke('probe', update),
  library: (request: LibraryAction) => ipcRenderer.invoke('library', request),
  preview: (card: Reference) => ipcRenderer.invoke('preview', card),
  answer: (card: Reference) => ipcRenderer.invoke('answer', card)
} satisfies Window['remna'])
