import type { Kind } from '../shared/ai'
import { create } from 'zustand'
import { dueCards, practiceCards } from '../shared/queue'
import type { Library, LibraryAction } from '../shared/library'

interface View {
  library: Library
  deckId: string | null
  today: boolean
  practice: string[] | null
  selected: string | null
  collapsed: boolean
  settingsOpen: Kind | null
}

export const useView = create<View>(() => ({
  library: { decks: [], cards: [] },
  deckId: null,
  today: false,
  selected: null,
  practice: null,
  settingsOpen: null,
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
      if (action.op === 'practice') {
        if (!previous.practice || previous.selected !== action.id) return { library }
        const index = previous.practice.indexOf(action.id)
        return { library, selected: previous.practice[index + 1] ?? null }
      }
      const selected = action.op === 'rate' && previous.today
        ? dueCards(scoped, Date.now())[0]?.id ?? null
        : null
      return { library, selected, deckId, practice: null }
    })
  } catch (error) {
    throw String(error).split('Error: ').pop()
  }
}

export function startPractice(cards: Library['cards']) {
  const practice = practiceCards(cards).map(card => card.id)
  if (practice.length) useView.setState({ practice, selected: practice[0] })
}

export function navigate(target: Partial<Pick<View, 'deckId' | 'today'>> = {}) {
  useView.setState({ ...target, selected: null, practice: null })
}
