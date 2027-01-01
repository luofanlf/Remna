import type { DeleteInterviewProject, Evidence, EvidenceRequest, Interview, InterviewCommand, InterviewProject,
  InterviewQuery, InterviewReceipt, InterviewRelease, InterviewSource, InterviewSummary, SaveInterviewProject } from './interview'
import type { SteeringCommand, SteeringState, SteeringTarget, Task, TaskResult, TaskUpdate } from './tasks'
import type { DuplicateCheck, DuplicateResult, FollowUpCommand, FollowUpQuery, FollowUpReceipt } from './follow-up'
import type { Source, Batch, Citation, DocumentFormat, DocumentImport } from './document'
import { feedbackSchema, type Kind, type ProbeResult, type Settings, type Update } from './ai'
import { z } from 'zod'

interface Counts {
  total: number
  due: number
  nextRefreshAt: number | null
}
export interface Deck extends Counts {
  id: string
  name: string
}

export interface CardSummary {
  id: string
  deckId: string
  front: string
  dueAt: number | null
  revision: number
}

export interface Library extends Counts {
  decks: Deck[]
  cards: CardSummary[]
  at: number
  review: string[]
}

const name = z.string().trim().min(1).max(60)
const id = z.uuid()
const grade = z.int().min(1).max(4)
const fields = { deckId: id, front: z.string().trim().min(1).max(4000), back: z.string().trim().min(1).max(20000) }
export const reference = z.object({ id, revision: z.int().positive() })
export type Reference = z.infer<typeof reference>
const result = z.object({
  response: z.string().max(20000),
  feedback: feedbackSchema
}).optional()
export const actionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list') }),
  z.object({ op: z.literal('accept'), documentId: z.string().length(64), cards: z.array(z.object({
    id, front: fields.front, back: fields.back, category: name, allowDuplicate: z.boolean().optional()
  })).min(1) }),
  reference.extend({ op: z.literal('practice'), attempt: id, result, grade }),
  z.object({ op: z.literal('rate'), attempt: id, result, grade }),
  z.object({ op: z.literal('addCard'), ...fields }),
  reference.extend({ op: z.literal('editCard'), ...fields }),
  reference.extend({ op: z.literal('deleteCard') }),
  z.object({ op: z.literal('createDeck'), name }),
  z.object({ op: z.literal('renameDeck'), id, name }),
  z.object({ op: z.literal('deleteDeck'), id, moveTo: id.optional() })
])
export type LibraryAction = z.infer<typeof actionSchema>
export interface Preview {
  attempt: string
  at: number
  back: string
  choices: { grade: number; dueAt: number }[]
}

export interface WorkspaceSelection { id: string; name: string }

export type BackendState = 'restarting' | 'ready' | 'offline'

declare global {
  interface Window {
    remna: {
      onBackendState: (listener: (state: BackendState) => void) => () => void
      practiceQueue: (deckId: string | null) => Promise<string[]>
      importDocument: (title: string, data: Uint8Array, format: DocumentFormat, expectedId?: string) => Promise<DocumentImport>
      interviewProjects: () => Promise<InterviewProject[]>
      saveInterviewProject: (project: SaveInterviewProject) => Promise<InterviewProject>
      deleteInterviewProject: (project: DeleteInterviewProject) => Promise<void>
      interviews: (offset: number) => Promise<InterviewSummary[]>
      interview: (query: InterviewQuery) => Promise<Interview>
      interviewCommand: (command: InterviewCommand) => Promise<InterviewReceipt>
      releaseInterview: (target: InterviewRelease) => Promise<void>
      interviewEvidence: (query: EvidenceRequest) => Promise<Evidence>
      interviewSource: (card: Reference) => Promise<InterviewSource>
      selectWorkspace: () => Promise<WorkspaceSelection | null>
      releaseWorkspace: (id: string) => Promise<void>
      backup: (restore: boolean) => Promise<string>
      batch: (documentId: string) => Promise<Batch>
      runTask: (task: Task, onUpdate?: (update: TaskUpdate) => void) => Promise<TaskResult>
      steering: (target: SteeringTarget) => Promise<SteeringState>
      steer: (command: SteeringCommand) => Promise<SteeringState>
      followUp: (command: FollowUpCommand) => Promise<FollowUpReceipt>
      followUpStatus: (query: FollowUpQuery) => Promise<DuplicateResult>
      checkDrafts: (query: DuplicateCheck) => Promise<DuplicateResult>
      cancelTask: (taskId: string) => Promise<void>
      citation: (cardId: string) => Promise<Citation | null>
      document: (id: string) => Promise<Source>
      documents: () => Promise<Pick<Source, 'id' | 'title'>[]>
      transcribe: (bytes: Uint8Array, requestId: string) => Promise<string>
      cancelTranscription: (requestId: string) => Promise<void>
      settings: (kind: Kind) => Promise<Settings>
      configure: (kind: Kind, update: Update) => Promise<Settings>
      probe: (update: Update) => Promise<ProbeResult>
      library: (request: LibraryAction) => Promise<Library>
      preview: (card: Reference) => Promise<Preview>
      answer: (card: Reference) => Promise<string>
    }
  }
}
