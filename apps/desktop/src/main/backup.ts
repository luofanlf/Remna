import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { gzipSync, gunzipSync } from 'node:zlib'
import { z } from 'zod'
import type { Database } from 'better-sqlite3'

// Parent rows precede children on insert. Names are application constants only.
const tables = [
  'decks', 'cards', 'memory_states', 'review_logs', 'practice_logs',
  'documents', 'completed_sections', 'drafts'
] as const

const limit = 256 * 1024 * 1024
const digest = (data: string) => createHash('sha256').update(data).digest('hex')
const records = z.array(z.record(z.string(), z.union([z.number(), z.string(), z.null()])))
type Rows = z.infer<typeof records>
type Snapshot = Record<typeof tables[number], Rows>
type Connection = Pick<Database, 'prepare' | 'exec'>

function capture(db: Connection) {
  const data = {} as Snapshot
  for (const table of tables) data[table] = db.prepare('SELECT * FROM ' + table).all() as Rows
  return data
}

function atomicWrite(path: string, data: Buffer) {
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, data, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* Creation may have failed. */ }
    throw error
  }
}

function encode(snapshot: Snapshot) {
  const body = JSON.stringify(snapshot)
  if (Buffer.byteLength(body) > limit) throw new Error('备份内容超过 256 MB')
  return gzipSync('Remna/1\n' + digest(body) + '\n' + body)
}

export function exportLibrary(db: Connection, path: string) {
  db.exec('BEGIN')
  let snapshot: Snapshot
  try {
    snapshot = capture(db)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  atomicWrite(path, encode(snapshot))
}

function decode(path: string) {
  if (statSync(path).size > limit + 1024 * 1024) throw new Error('备份文件过大')
  const raw = gunzipSync(readFileSync(path), { maxOutputLength: limit + 128 }).toString('utf8')
  const [version, checksum, body] = raw.split('\n')
  if (version !== 'Remna/1' || !body || digest(body) !== checksum) throw new Error('备份校验失败')
  const data = JSON.parse(body)
  const result = {} as Snapshot
  for (const table of tables) result[table] = records.parse(data[table])
  return result
}

function replace(db: Connection, data: Snapshot) {
  for (const table of [...tables].reverse()) db.exec('DELETE FROM ' + table)
  for (const table of tables) {
    const columns = db.prepare('PRAGMA table_info(' + table + ')').all() as { name: string }[]
    const insert = db.prepare('INSERT INTO ' + table + ' VALUES (' + columns.map(() => '?').join(',') + ')')
    for (const row of data[table]) {
      if (Object.keys(row).length !== columns.length || columns.some(({ name }) => !Object.hasOwn(row, name)))
        throw new Error('备份字段与当前版本不匹配')
      insert.run(...columns.map(({ name }) => row[name]))
    }
  }
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('关联数据不完整')
  if (db.prepare(`SELECT id FROM documents WHERE NOT json_valid(sections)
    OR json_type(sections) <> 'array' OR json_array_length(sections)=0`).get()) throw new Error('原文损坏')
  if (db.prepare(`SELECT card_id FROM memory_states WHERE NOT json_valid(state)
    OR json_extract(state,'$.due') IS NULL`).get()) throw new Error('调度数据损坏')
}

export function restoreLibrary(db: Connection, path: string, recovery: string) {
  const data = decode(path)
  db.exec('BEGIN IMMEDIATE')
  try {
    const before = capture(db)
    replace(db, data)
    atomicWrite(recovery, encode(before))
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return data.cards.length
}
