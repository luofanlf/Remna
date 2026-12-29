import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'


// Only the temporary test database moves through time. The UI cannot change the backend clock.
export function makeDue(root: string, advance: number) {
  const db = new DatabaseSync(join(root, 'remna.sqlite'))
  try {
    const due = Date.now() - 1
    db.prepare("UPDATE memory_states SET due_at=?,state=json_set(state,'$.due',?) WHERE due_at<=?").run(due, new Date(due).toISOString(), due + advance)
  } finally { db.close() }
}
