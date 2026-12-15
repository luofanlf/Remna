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
