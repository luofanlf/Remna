import { createHash } from 'node:crypto'
import { z } from 'zod'
import type Database from 'better-sqlite3'
import type { Source } from '../shared/document'

export const documentSchema = `CREATE TABLE documents (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, sections TEXT NOT NULL, created_at INTEGER NOT NULL
);`

const sourceInput = z.object({
  title: z.string().trim().min(1).max(512),
  sections: z.array(z.object({
    location: z.string().max(100), text: z.string().trim().min(1).max(3800)
  })).min(1).max(2000)
})

export function documents(db: Database.Database) {
  function get(id: string): Source {
    const row = db.prepare('SELECT * FROM documents WHERE id=?').get(id) as
      { title: string; sections: string } | undefined
    if (!row) throw new Error('资料不存在')
    return { id, title: row.title, sections: JSON.parse(row.sections) }
  }
  function add(input: unknown) {
    const parsed = sourceInput.safeParse(input)
    if (!parsed.success) throw new Error('资料为空或超出长度限制')
    const { title, sections } = parsed.data
    const data = JSON.stringify(sections)
    const id = createHash('sha256').update(data).digest('hex')
    const result = db.prepare('INSERT OR IGNORE INTO documents VALUES(?,?,?,?)').run(id, title, data, Date.now())
    return { source: get(id), existing: !result.changes }
  }
  function list() {
    return db.prepare('SELECT id,title FROM documents ORDER BY created_at DESC').all() as Pick<Source,'id'|'title'>[]
  }
  return { add, get, list }
}
