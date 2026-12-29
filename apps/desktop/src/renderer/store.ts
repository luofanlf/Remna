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
  today: true,
  selected: null,
  practice: null,
  settingsOpen: null,
  collapsed: false
}))

export async function change(action: LibraryAction) {
  try {
    const library = await window.remna.library(action)
    const apply = () => useView.setState(previous => {
      const active = library.decks.find(deck => deck.id === previous.deckId)
      const created = action.op === 'createDeck' ? library.decks.find(deck => deck.name === action.name) : null
      const deckId = created?.id ?? active?.id ?? null
      const scoped = library.cards.filter(card => !deckId || card.deckId === deckId)
      if (action.op === 'practice') {
        if (!previous.practice || previous.selected !== action.id) return { library }
        const index = previous.practice.indexOf(action.id)
        return { library, selected: previous.practice[index + 1] ?? null }
      }
      const today = previous.today && action.op !== 'addCard'
      const selected = today && (action.op === 'list' || action.op === 'rate')
        ? dueCards(scoped, Date.now())[0]?.id ?? null
        : null
      return { library, selected, deckId, today, practice: null }
    })
    // Only snapshot the card after a successful save. Never wait for animation to finish.
    if ((action.op === 'rate' || action.op === 'practice') && document.startViewTransition &&
      document.visibilityState === 'visible' && matchMedia('(prefers-reduced-motion: no-preference)').matches) {
      await document.startViewTransition(apply).updateCallbackDone
    } else apply()
  } catch (error) {
    throw String(error).split('Error: ').pop()
  }
}

export function startPractice(cards: Library['cards']) {
  const practice = practiceCards(cards).map(card => card.id)
  if (practice.length) useView.setState({ practice, selected: practice[0] })
}

export function navigate(target?: Partial<Pick<View, 'deckId' | 'today'>>) {
  useView.setState(previous => {
    const { deckId, today } = { ...previous, ...target }
    // Opening a scope starts review. Returning from a card shows the list.
    const selected = target && today
      ? dueCards(previous.library.cards.filter(card => !deckId || card.deckId === deckId), Date.now())[0]?.id ?? null
      : null
    return { deckId, today, selected, practice: null }
  })
}
