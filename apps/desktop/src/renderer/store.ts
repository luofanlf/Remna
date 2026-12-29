import type { Kind } from '../shared/ai'
import { create } from 'zustand'
import { dueCards, practiceCards } from '../shared/queue'
import type { BackendState, Library, LibraryAction } from '../shared/library'

interface View {
  library: Library
  deckId: string | null
  today: boolean
  practice: string[] | null
  selected: string | null
  collapsed: boolean
  settingsOpen: Kind | null
  backend: BackendState
}

export const useView = create<View>(() => ({
  library: { decks: [], cards: [] },
  deckId: null,
  today: true,
  selected: null,
  practice: null,
  settingsOpen: null,
  backend: 'ready',
  collapsed: false
}))

export function orderedCards(cards: Library['cards'], ids: string[]) {
  const byId = new Map(cards.map(card => [card.id, card]))
  return ids.flatMap(id => byId.get(id) ?? [])
}

export function reviewCards(library: Library, cards: Library['cards']) {
  return window.remna.v2 ? orderedCards(cards, library.review ?? []) : dueCards(cards, Date.now())
}

// Background refreshes never restart a round or replace a newer write response.
export async function refresh() {
  const before = useView.getState().library
  const library = await window.remna.library({ op: 'list' })
  if (useView.getState().library === before) useView.setState({ library })
}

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
        ? reviewCards(library, scoped)[0]?.id ?? null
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

export async function startPractice(cards: Library['cards']) {
  const view = useView.getState()
  const practice = window.remna.v2
    ? await window.remna.practiceQueue(view.deckId)
    : practiceCards(cards).map(card => card.id)
  const current = useView.getState()
  if (current.deckId !== view.deckId || current.today !== view.today || current.selected !== view.selected) return
  if (practice.length) useView.setState({ practice, selected: practice[0] })
}

export function navigate(target?: Partial<Pick<View, 'deckId' | 'today'>>) {
  useView.setState(previous => {
    const { deckId, today } = { ...previous, ...target }
    // Opening a scope starts review. Returning from a card shows the list.
    const selected = target && today
      ? reviewCards(previous.library, previous.library.cards.filter(card => !deckId || card.deckId === deckId))[0]?.id ?? null
      : null
    return { deckId, today, selected, practice: null }
  })
}
