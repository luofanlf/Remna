import { create } from 'zustand'
import { dueCards } from '../shared/queue'
import type { Library, LibraryAction } from '../shared/library'

interface View {
  library: Library
  deckId: string | null
  today: boolean
  selected: string | null
  collapsed: boolean
}

export const useView = create<View>(() => ({
  library: { decks: [], cards: [] },
  deckId: null,
  today: false,
  selected: null,
  collapsed: false
}))

export async function change(action: LibraryAction) {
  try {
    const library = await window.remna.library(action)
    useView.setState(previous => {
      const active = library.decks.find(deck => deck.id === previous.deckId)
      const created = action.op === 'createDeck' ? library.decks.find(deck => deck.name === action.name) : null
      const deckId = created?.id ?? active?.id ?? null
      const scoped = library.cards.filter(card => !deckId || card.deckId === deckId)
      const selected = action.op === 'rate' && previous.today
        ? dueCards(scoped, Date.now())[0]?.id ?? null
        : null
      return { library, selected, deckId }
    })
  } catch (error) {
    throw String(error).split('Error: ').pop()
  }
}
