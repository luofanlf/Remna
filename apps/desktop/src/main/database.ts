import { exportLibrary, restoreLibrary } from './backup'
import { drafts, draftSchema } from './drafts'
import { documentSchema, documents } from './documents'
import { reviews, reviewSchema } from './reviews'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { and, asc, eq, sql } from 'drizzle-orm'
import type { Library, LibraryAction, Reference } from '../shared/library'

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

const memory = sqliteTable('memory_states', {
  cardId: text('card_id').primaryKey(),
  dueAt: integer('due_at').notNull()
})

export const migrations = [
  `CREATE TABLE decks (
     id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, created_at INTEGER NOT NULL
   );
   CREATE TABLE cards (
     id TEXT PRIMARY KEY, deck_id TEXT NOT NULL REFERENCES decks(id),
     front TEXT NOT NULL, back TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX cards_by_deck ON cards(deck_id);`,
  reviewSchema,
  `CREATE TABLE practice_logs (
    attempt_id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    practiced_at INTEGER NOT NULL, card_revision INTEGER NOT NULL
  );
  CREATE INDEX practice_dates ON practice_logs(card_id, practiced_at);`,
  `ALTER TABLE review_logs ADD COLUMN grading TEXT;
   ALTER TABLE practice_logs ADD COLUMN grading TEXT;`,
  documentSchema,
  draftSchema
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
  const review = reviews(sqlite)
  const draftStore = drafts(sqlite)
  function snapshot(): Library {
    return {
      decks: db.select().from(decks).orderBy(asc(decks.createdAt)).all(),
      cards: db.select({
        id: cards.id, front: cards.front, deckId: cards.deckId, revision: cards.revision, dueAt: memory.dueAt,
        lastStudied: sql<number>`max(
          coalesce((SELECT max(practiced_at) FROM practice_logs WHERE card_id = cards.id), 0),
          coalesce((SELECT max(reviewed_at) FROM review_logs WHERE card_id = cards.id), 0)
        )`
      }).from(cards).leftJoin(memory, eq(cards.id, memory.cardId)).orderBy(asc(cards.createdAt)).all()
    }
  }

  function match(card: Reference) {
    return and(eq(cards.id, card.id), eq(cards.revision, card.revision))
  }
  const conflict = '卡片已更改或删除，请重新打开'
  function content(card: Reference) {
    const record = db.select({ front: cards.front, back: cards.back }).from(cards).where(match(card)).get()
    if (!record) throw new Error(conflict)
    return record
  }

  function apply(action: LibraryAction) {
    switch (action.op) {
      case 'accept':
        draftStore.accept(action.documentId, action.cards)
        break
      case 'practice':
        content(action)
        sqlite.prepare(`INSERT INTO practice_logs(attempt_id,card_id,practiced_at,card_revision,grading)
          VALUES (?,?,?,?,?) ON CONFLICT(attempt_id) DO NOTHING`)
          .run(action.attempt, action.id, Date.now(), action.revision, JSON.stringify({ ...action.result, grade: action.grade }))
        break
      case 'rate':
        review.confirm(action.attempt, action.grade, action.result)
        break
      case 'addCard': {
        const { deckId, front, back } = action
        db.insert(cards).values({ id: crypto.randomUUID(), deckId, front, back, createdAt: Date.now() }).run()
        break
      }
      case 'editCard': {
        const { deckId, front, back, revision } = action
        const result = db.update(cards).set({ deckId, front, back, revision: revision + 1 }).where(match(action)).run()
        if (!result.changes) throw new Error(conflict)
        break
      }
      case 'deleteCard':
        if (!db.delete(cards).where(match(action)).run().changes) throw new Error(conflict)
        break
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
          db.update(cards).set({ deckId: target, revision: sql`revision + 1` }).where(eq(cards.deckId, action.id)).run()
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
    exportTo: (path: string) => exportLibrary(sqlite, path),
    restoreFrom: (path: string, recovery: string) => {
      const count = restoreLibrary(sqlite, path, recovery)
      review.clear()
      return count
    },
    documents: documents(sqlite),
    drafts: draftStore,
    content,
    preview: review.preview,
    write: sqlite.transaction(apply).immediate,
    close: () => sqlite.close()
  }
}
