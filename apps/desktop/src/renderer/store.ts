import { create } from 'zustand'
import type { Library } from '../shared/library'

interface View {
  library: Library
  deckId: string | null
  today: boolean
  collapsed: boolean
}

// Temporary sample for the layout checkpoint.
export const useView = create<View>(() => ({
  library: {
    decks: [{ id: 'r', name: 'Redis' }, { id: 'm', name: 'MySQL' }],
    cards: [
      { id: '1', deckId: 'r', front: 'Redis 的 RDB 和 AOF 有什么区别？', dueAt: null, revision: 1 },
      { id: '2', deckId: 'r', front: 'Redis 如何清理过期的键？', dueAt: Date.now() + 86400000, revision: 1 }
    ]
  },
  deckId: null,
  today: false,
  collapsed: false
}))
