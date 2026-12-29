export interface Section {
  location: string
  text: string
}

export interface Source {
  id: string
  title: string
  sections: Section[]
}

export type DocumentFormat = 'txt' | 'md' | 'markdown' | 'pdf'
export interface DocumentImport {
  id: string
  title: string
  existing: boolean
  total: number
  requiresConfirmation: boolean
  sample: Section[]
}

export interface Draft {
  id: string
  category: string
  front: string
  back: string
  quote: string
  section: number
  duplicate: number
}
export interface Batch {
  completed: number
  cards: Draft[]
}
export interface Citation {
  title: string
  quote: string
  location: string
}
