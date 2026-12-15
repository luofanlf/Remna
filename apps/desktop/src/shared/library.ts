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
  revision: number
}

export interface Library {
  decks: Deck[]
  cards: CardSummary[]
}

export function isDue(card: CardSummary, now: number) {
  return card.dueAt === null || card.dueAt <= now
}

const name = z.string().trim().min(1).max(60)
const id = z.uuid()
export const actionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list') }),
  z.object({ op: z.literal('createDeck'), name }),
  z.object({ op: z.literal('renameDeck'), id, name }),
  z.object({ op: z.literal('deleteDeck'), id, moveTo: id.optional() })
])
export type LibraryAction = z.infer<typeof actionSchema>
declare global {
  interface Window {
    remna: { library: (request: LibraryAction) => Promise<Library> }
  }
}
