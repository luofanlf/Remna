"""Append-only migrations, indexed by the prior SQLite user_version."""

MIGRATIONS = (
    """CREATE TABLE decks (
     id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, created_at INTEGER NOT NULL
   );
   CREATE TABLE cards (
     id TEXT PRIMARY KEY, deck_id TEXT NOT NULL REFERENCES decks(id),
     front TEXT NOT NULL, back TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX cards_by_deck ON cards(deck_id);""",
    """CREATE TABLE memory_states (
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
  CREATE INDEX review_dates ON review_logs(card_id, reviewed_at);""",
    """CREATE TABLE practice_logs (
    attempt_id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    practiced_at INTEGER NOT NULL, card_revision INTEGER NOT NULL
  );
  CREATE INDEX practice_dates ON practice_logs(card_id, practiced_at);""",
    """ALTER TABLE review_logs ADD COLUMN grading TEXT;
   ALTER TABLE practice_logs ADD COLUMN grading TEXT;""",
    """CREATE TABLE documents (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, sections TEXT NOT NULL, created_at INTEGER NOT NULL
);""",
    """CREATE TABLE completed_sections (
    document_id TEXT NOT NULL REFERENCES documents(id), section INTEGER NOT NULL,
    PRIMARY KEY (document_id, section)
  );
  CREATE TABLE drafts (
    id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id),
    section INTEGER NOT NULL, front TEXT NOT NULL, back TEXT NOT NULL,
    category TEXT NOT NULL, quote TEXT NOT NULL, accepted_id TEXT UNIQUE,
    UNIQUE(document_id, front)
  );""",
    """CREATE TABLE learning_sessions (
    id TEXT PRIMARY KEY NOT NULL, purpose TEXT NOT NULL, service TEXT NOT NULL,
    workspace TEXT, revision INTEGER NOT NULL CHECK(revision >= 0),
    status TEXT NOT NULL CHECK(status IN ('active','paused','ended'))
  );
  CREATE TABLE session_messages (
    session_id TEXT NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK(seq > 0), id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL, run_id TEXT NOT NULL, call_id TEXT NOT NULL,
    format INTEGER NOT NULL, role TEXT NOT NULL CHECK(role IN ('user','assistant','tool')),
    payload TEXT NOT NULL, PRIMARY KEY (session_id,seq)
  );
  CREATE TABLE session_receipts (
    session_id TEXT NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
    id TEXT NOT NULL, signature TEXT NOT NULL, revision INTEGER NOT NULL,
    result_seq INTEGER, PRIMARY KEY (session_id,id),
    FOREIGN KEY (session_id,result_seq) REFERENCES session_messages(session_id,seq)
  );""",
    """CREATE TABLE interviews (
      session_id TEXT PRIMARY KEY NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL, project TEXT NOT NULL, deck_id TEXT NOT NULL,
      state TEXT NOT NULL
    );
    CREATE TABLE interview_reports (
      id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL REFERENCES interviews(session_id) ON DELETE CASCADE,
      version INTEGER NOT NULL, complete INTEGER NOT NULL, data TEXT NOT NULL, frozen_revision INTEGER NOT NULL, UNIQUE(session_id,version)
    );
    CREATE TABLE interview_batches (
      id TEXT PRIMARY KEY NOT NULL, report_id TEXT NOT NULL REFERENCES interview_reports(id) ON DELETE CASCADE,
      points TEXT NOT NULL, empty_reason TEXT
    );
    CREATE TABLE interview_drafts (
      id TEXT PRIMARY KEY NOT NULL, batch_id TEXT NOT NULL REFERENCES interview_batches(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, data TEXT NOT NULL, deck_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','rejected','accepted')), card_id TEXT UNIQUE
    );
    CREATE INDEX drafts_by_batch ON interview_drafts(batch_id);
    CREATE INDEX batches_by_report ON interview_batches(report_id);""",
)
