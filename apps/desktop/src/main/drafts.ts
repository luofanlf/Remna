import type Database from 'better-sqlite3'
import type { Generated } from './sidecar/contract'
import type { Batch, Draft, Selection } from '../shared/document'

export const draftSchema = `
  CREATE TABLE completed_sections (
    document_id TEXT NOT NULL REFERENCES documents(id), section INTEGER NOT NULL,
    PRIMARY KEY (document_id, section)
  );
  CREATE TABLE drafts (
    id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id),
    section INTEGER NOT NULL, front TEXT NOT NULL, back TEXT NOT NULL,
    category TEXT NOT NULL, quote TEXT NOT NULL, accepted_id TEXT UNIQUE,
    UNIQUE(document_id, front)
  );`

export function drafts(db: Database.Database) {
  function batch(id: string): Batch {
    const completed = db.prepare('SELECT count(*) AS n FROM completed_sections WHERE document_id=?')
      .get(id) as { n: number }
    const cards = db.prepare(`SELECT id, section, front, back, category, quote,
      EXISTS(SELECT 1 FROM cards WHERE cards.front=drafts.front COLLATE NOCASE) AS duplicate
      FROM drafts WHERE document_id=? AND accepted_id IS NULL ORDER BY category, section`).all(id) as Draft[]
    return { completed: completed.n, cards }
  }

  const save = db.transaction((id: string, section: number, cards: Generated[]) => {
    const expected = db.prepare('SELECT count(*) AS n FROM completed_sections WHERE document_id=?')
      .get(id) as { n: number }
    if (expected.n !== section) return
    const insert = db.prepare(`INSERT INTO drafts(id,document_id,section,front,back,category,quote)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(document_id,front) DO NOTHING`)
    for (const card of cards) {
      insert.run(crypto.randomUUID(), id, section, card.front, card.back, card.category, card.quote)
    }
    db.prepare('INSERT INTO completed_sections VALUES(?,?)').run(id, section)
  }).immediate

  function accept(documentId: string, selection: Selection[]) {
    const find = db.prepare('SELECT accepted_id FROM drafts WHERE document_id=? AND id=?')
    const deck = db.prepare('SELECT id FROM decks WHERE name=?')
    const addDeck = db.prepare('INSERT INTO decks(id,name,created_at) VALUES(?,?,?)')
    const insert = db.prepare('INSERT INTO cards(id,deck_id,front,back,created_at) VALUES(?,?,?,?,?)')
    const mark = db.prepare('UPDATE drafts SET accepted_id=? WHERE id=?')
    for (const item of selection) {
      const row = find.get(documentId, item.id) as { accepted_id: string | null } | undefined
      if (!row) throw new Error('找不到该资料的草稿')
      if (row.accepted_id) continue
      const existing = deck.get(item.category) as { id: string } | undefined
      const category = existing?.id ?? crypto.randomUUID()
      if (!existing) addDeck.run(category, item.category, Date.now())
      const id = crypto.randomUUID()
      insert.run(id, category, item.front, item.back, Date.now())
      mark.run(id, item.id)
    }
  }

  function citation(cardId: string) {
    const row = db.prepare(`SELECT d.title, a.quote,
      json_extract(d.sections, '$[' || a.section || '].location') AS location
      FROM drafts a JOIN documents d ON d.id=a.document_id WHERE a.accepted_id=?`).get(cardId)
    return row ?? null
  }
  return { batch, save, accept, citation }
}
