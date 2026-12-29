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

export function splitText(value: string, page?: number): Section[] {
  const text = value.trim().replaceAll('\r\n', '\n')
  if (!text) return []
  const parts = text.split(/\n\s*\n/)
  const sections: Section[] = []
  let start = 1
  let chunk = ''
  function flush() {
    if (!chunk) return
    const location = page ? '第 ' + page + ' 页' : '第 ' + start + ' 段起'
    sections.push({ location, text: chunk })
    chunk = ''
  }
  for (const [index, part] of parts.entries()) {
    if (chunk.length + part.length + 2 > 3800) flush()
    if (!chunk) start = index + 1
    let remaining = part
    while (remaining.length > 3800) {
      const end = /[\uD800-\uDBFF]/.test(remaining[3799]) ? 3799 : 3800
      chunk = remaining.slice(0, end)
      flush()
      remaining = remaining.slice(end)
    }
    chunk += (chunk ? '\n\n' : '') + remaining
  }
  flush()
  return sections
}

export interface Selection {
  id: string
  category: string
  front: string
  back: string
}
export interface Draft extends Selection {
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
