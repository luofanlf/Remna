import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, expect } from 'vitest'
import { exportLibrary, restoreLibrary } from './backup'
import { migrations } from './database'

test('备份跨库恢复、校验损坏与事务回滚', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remna-backup-'))
  const archive = join(dir, 'library.remna')
  const recovery = join(dir, 'undo.remna')
  const from = new DatabaseSync(':memory:')
  const to = new DatabaseSync(':memory:')
  try {
    for (const db of [from, to]) {
      db.exec('PRAGMA foreign_keys=ON')
      for (const sql of migrations) db.exec(sql)
    }
    from.exec(`
      INSERT INTO decks VALUES('d','Redis',1);
      INSERT INTO cards VALUES('c','d','front','back',1,1);
      INSERT INTO documents VALUES('doc','note','[{"location":"P1","text":"original"}]',1);
      INSERT INTO completed_sections VALUES('doc',0);
      INSERT INTO drafts VALUES('draft','doc',0,'front','back','Redis','original','c');
      INSERT INTO memory_states VALUES('c','{"due":"2026-12-16T00:00:00Z"}',1,1,'model');
      INSERT INTO review_logs VALUES('a','c',1,'front','back',1,3,NULL,'{}','model',NULL);
      INSERT INTO practice_logs VALUES('b','c',1,1,NULL);
    `)
    const source = from as unknown as Parameters<typeof exportLibrary>[0]
    const target = to as unknown as Parameters<typeof exportLibrary>[0]
    exportLibrary(source, archive)
    expect(restoreLibrary(target, archive, recovery)).toBe(1)
    for (const row of from.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()) {
      const sql = 'SELECT * FROM ' + row.name
      expect(to.prepare(sql).all()).toEqual(from.prepare(sql).all())
    }
    to.exec("UPDATE cards SET back='changed'")
    expect(() => restoreLibrary(target, archive, join(dir, 'missing', 'error.remna'))).toThrow()
    expect(to.prepare('SELECT back FROM cards').get()?.back).toBe('changed')
    writeFileSync(archive, 'corrupted')
    expect(() => restoreLibrary(target, archive, recovery)).toThrow()
    expect(to.prepare('SELECT back FROM cards').get()?.back).toBe('changed')
    expect(restoreLibrary(target, recovery, archive)).toBe(0)
  } finally {
    from.close()
    to.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
