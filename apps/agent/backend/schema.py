"""Frozen M7 migrations, indexed by the prior SQLite user_version."""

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
)
