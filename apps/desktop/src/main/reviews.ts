import type { Grading } from '../shared/ai'
import type Database from 'better-sqlite3'
import type { Reference, Preview } from '../shared/library'
import { candidates, model } from './scheduler'

export const reviewSchema = `
  CREATE TABLE memory_states (
    card_id TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
    state TEXT NOT NULL, due_at INTEGER NOT NULL, revision INTEGER NOT NULL, model TEXT NOT NULL
  );
  CREATE INDEX memory_due ON memory_states(due_at);
  CREATE TABLE review_logs (
    attempt_id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    card_revision INTEGER NOT NULL, front TEXT NOT NULL, back TEXT NOT NULL,
    reviewed_at INTEGER NOT NULL, grade INTEGER NOT NULL CHECK(grade BETWEEN 1 AND 4),
    before_state TEXT, after_state TEXT NOT NULL, model TEXT NOT NULL
  );
  CREATE INDEX review_dates ON review_logs(card_id, reviewed_at);`

type Review = {
  card: Reference
  at: number
  stateVersion: number
  options: ReturnType<typeof candidates>
}

export function reviews(sqlite: Database.Database) {
  const pending = new Map<string, Review>()
  const read = sqlite.prepare(`
    SELECT c.front, c.back, m.state, m.due_at, coalesce(m.revision, 0) AS version
    FROM cards c LEFT JOIN memory_states m ON m.card_id = c.id
    WHERE c.id = ? AND c.revision = ?`)
  const expired = '复习预览已过期，请重新翻面'
  function load(card: Reference, at: number) {
    const row = read.get(card.id, card.revision) as {
      front: string; back: string; state: string | null; due_at: number | null; version: number
    } | undefined
    if (!row || (row.due_at !== null && row.due_at > at)) throw new Error(expired)
    return row
  }

  function preview(card: Reference): Preview {
    const at = Date.now()
    const row = load(card, at)
    const options = candidates(row.state, at)
    const attempt = crypto.randomUUID()
    for (const [key, value] of pending) {
      if (at - value.at > 300_000) pending.delete(key)
    }
    pending.set(attempt, { card, at, stateVersion: row.version, options })
    return { attempt, at, back: row.back, choices: options.map(({ grade, dueAt }) => ({ grade, dueAt })) }
  }

  // The caller holds an immediate transaction across the version check and both writes.
  function confirm(attempt: string, grade: number, grading?: Grading) {
    if (sqlite.prepare('SELECT 1 FROM review_logs WHERE attempt_id = ?').get(attempt)) return
    const review = pending.get(attempt)
    const next = review?.options.find(option => option.grade === grade)
    const now = Date.now()
    if (!review || !next || now < review.at || now - review.at > 300_000 || now >= next.dueAt) {
      throw new Error(expired)
    }
    const { card, at, stateVersion } = review
    const row = load(card, now)
    if (row.version !== stateVersion) throw new Error(expired)
    sqlite.prepare(`INSERT INTO memory_states(card_id,state,due_at,revision,model)
      VALUES(?,?,?,?,?) ON CONFLICT(card_id) DO UPDATE SET
      state=excluded.state,due_at=excluded.due_at,revision=excluded.revision,model=excluded.model`)
      .run(card.id, next.state, next.dueAt, stateVersion + 1, model)
    sqlite.prepare(`INSERT INTO review_logs
      (attempt_id,card_id,card_revision,front,back,reviewed_at,grade,before_state,after_state,model,grading)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(attempt, card.id, card.revision, row.front, row.back, at, grade, row.state, next.state, model, JSON.stringify(grading ?? null))
  }
  return { preview, confirm, clear: () => pending.clear() }
}
