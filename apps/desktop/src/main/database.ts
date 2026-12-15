import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { asc, eq } from 'drizzle-orm'
import type { Library, LibraryAction } from '../shared/library'

const decks = sqliteTable('decks', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: integer('created_at').notNull()
})

const cards = sqliteTable('cards', {
  id: text('id').primaryKey(),
  deckId: text('deck_id').notNull().references(() => decks.id),
  front: text('front').notNull(),
  back: text('back').notNull(),
  revision: integer('revision').notNull().default(1),
  createdAt: integer('created_at').notNull()
})

const migrations = [
  `CREATE TABLE decks (
     id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, created_at INTEGER NOT NULL
   );
   CREATE TABLE cards (
     id TEXT PRIMARY KEY, deck_id TEXT NOT NULL REFERENCES decks(id),
     front TEXT NOT NULL, back TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX cards_by_deck ON cards(deck_id);`
]

export function openLibrary(path: string) {
  const sqlite = new Database(path)
  sqlite.pragma('foreign_keys = ON')
  sqlite.pragma('journal_mode = WAL')
  sqlite.transaction(() => {
    const version = Number(sqlite.pragma('user_version', { simple: true }))
    if (version > migrations.length) throw new Error('请使用新版 Remna 打开这个资料库')
    for (let i = version; i < migrations.length; i++) {
      sqlite.exec(migrations[i])
      sqlite.pragma('user_version = ' + (i + 1))
    }
  }).immediate()

  const db = drizzle(sqlite)
  function snapshot(): Library {
    return {
      decks: db.select().from(decks).orderBy(asc(decks.createdAt)).all(),
      cards: db.select({
        id: cards.id, front: cards.front, deckId: cards.deckId, revision: cards.revision
      }).from(cards).orderBy(asc(cards.createdAt)).all().map(card => ({ ...card, dueAt: null }))
    }
  }

  function apply(action: LibraryAction) {
    switch (action.op) {
      case 'createDeck':
        db.insert(decks).values({ id: crypto.randomUUID(), name: action.name, createdAt: Date.now() }).run()
        break
      case 'renameDeck':
        if (!db.update(decks).set({ name: action.name }).where(eq(decks.id, action.id)).run().changes)
          throw new Error('分类已删除')
        break
      case 'deleteDeck': {
        const target = action.moveTo
        if (target === action.id) throw new Error('请选择其他分类')
        if (target) {
          db.update(cards).set({ deckId: target }).where(eq(cards.deckId, action.id)).run()
        } else if (db.select({ id: cards.id }).from(cards).where(eq(cards.deckId, action.id)).get()) {
          throw new Error('请先选择卡片要移入的分类')
        }
        db.delete(decks).where(eq(decks.id, action.id)).run()
        break
      }
    }
    return snapshot()
  }
  return {
    read: snapshot,
    write: sqlite.transaction(apply).immediate,
    close: () => sqlite.close()
  }
}
