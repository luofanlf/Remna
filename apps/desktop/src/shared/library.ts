import type { Source, Batch, Generation, Citation } from './document'
import { feedbackSchema, type Feedback, type Kind, type Settings, type Update } from './ai'
import { z } from 'zod'

export interface Deck {
  id: string
  name: string
}

export interface CardSummary {
  id: string
  deckId: string
  front: string
  dueAt: number | null
  lastStudied?: number | null
  revision: number
}

export interface Library {
  decks: Deck[]
  cards: CardSummary[]
}


const name = z.string().trim().min(1).max(60)
const id = z.uuid()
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
    id, front: fields.front, back: fields.back, category: name
  })).min(1) }),
  reference.extend({ op: z.literal('practice'), attempt: id, result }),
  z.object({ op: z.literal('rate'), attempt: id, result, grade: z.int().min(1).max(4) }),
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

declare global {
  interface Window {
    remna: {
      backup: (restore: boolean) => Promise<string>
      batch: (documentId: string) => Promise<Batch>
      generate: (request: Generation) => Promise<Batch>
      stopGeneration: (token: string) => Promise<void>
      citation: (cardId: string) => Promise<Citation | null>
      addDocument: (input: Omit<Source, 'id'>) => Promise<{ source: Source; existing: boolean }>
      document: (id: string) => Promise<Source>
      documents: () => Promise<Pick<Source, 'id' | 'title'>[]>
      transcribe: (bytes: Uint8Array) => Promise<string>
      grade: (card: Reference, response: string) => Promise<Feedback>
      cancelGrade: () => Promise<void>
      settings: (kind: Kind) => Promise<Settings>
      configure: (kind: Kind, update: Update) => Promise<Settings>
      probe: (update: Update) => Promise<string>
      library: (request: LibraryAction) => Promise<Library>
      preview: (card: Reference) => Promise<Preview>
      answer: (card: Reference) => Promise<string>
    }
  }
}
