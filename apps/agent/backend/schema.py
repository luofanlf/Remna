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
    # Rebuild the FK chain from the leaves up. Each v8 interview keeps its
    # session UUID as its first interview ID, even on the trial copy.
    """ALTER TABLE interview_drafts RENAME TO old_drafts;
    ALTER TABLE interview_batches RENAME TO old_batches;
    ALTER TABLE interview_reports RENAME TO old_reports;
    ALTER TABLE interviews RENAME TO old_interviews;
    CREATE TABLE interviews (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
      number INTEGER NOT NULL CHECK(number > 0), topic_seq INTEGER NOT NULL,
      created_at INTEGER NOT NULL, project TEXT NOT NULL, deck_id TEXT NOT NULL,
      state TEXT NOT NULL, UNIQUE(session_id,number), UNIQUE(session_id,topic_seq),
      FOREIGN KEY(session_id,topic_seq) REFERENCES session_messages(session_id,seq) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX one_open_interview ON interviews(session_id)
      WHERE json_extract(state,'$.phase') IN ('next','answer');
    CREATE TABLE interview_reports (
      id TEXT PRIMARY KEY NOT NULL, interview_id TEXT NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, complete INTEGER NOT NULL, data TEXT NOT NULL, frozen_revision INTEGER NOT NULL,
      UNIQUE(interview_id,version)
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
    INSERT INTO interviews SELECT session_id,session_id,1,1,created_at,project,deck_id,state FROM old_interviews ORDER BY rowid;
    INSERT INTO interview_reports SELECT * FROM old_reports ORDER BY rowid;
    INSERT INTO interview_batches SELECT * FROM old_batches ORDER BY rowid;
    INSERT INTO interview_drafts SELECT * FROM old_drafts ORDER BY rowid;
    DROP TABLE old_drafts;
    DROP TABLE old_batches;
    DROP TABLE old_reports;
    DROP TABLE old_interviews;
    CREATE INDEX drafts_by_batch ON interview_drafts(batch_id);
    CREATE INDEX batches_by_report ON interview_batches(report_id);
    CREATE TABLE interview_summaries (
      interview_id TEXT PRIMARY KEY NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
      report_id TEXT NOT NULL REFERENCES interview_reports(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL, data TEXT NOT NULL
    );""",
    # Directory fingerprints, not folder names, identify legacy workspaces.
    # Use a deterministic existing UUID so the trial and real migrations match.
    # Imported transcripts have no workspace. A destination deck never implies
    # permission to use that deck as a source.
    """CREATE TABLE interview_projects (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision > 0),
      workspace TEXT, workspace_name TEXT, source_deck_id TEXT,
      CHECK((workspace IS NULL) = (workspace_name IS NULL))
    );
    CREATE TABLE interview_session_projects (
      session_id TEXT PRIMARY KEY NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES interview_projects(id),
      workspace_name TEXT, source_deck_id TEXT
    );
    CREATE INDEX sessions_by_project ON interview_session_projects(project_id);
    INSERT INTO interview_projects
      SELECT min(s.id), min(i.project), 1, s.workspace,
        CASE WHEN s.workspace IS NOT NULL THEN min(i.project) END, NULL
      FROM learning_sessions s JOIN interviews i ON s.id=i.session_id AND i.number=1
      GROUP BY s.workspace;
    INSERT INTO interview_session_projects
      SELECT i.session_id,p.id,p.workspace_name,NULL FROM interviews i
      JOIN learning_sessions s ON s.id=i.session_id
      JOIN interview_projects p ON p.workspace IS s.workspace
      WHERE i.number=1;""",
)
