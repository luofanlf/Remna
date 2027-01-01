"""Interview navigation and source bindings. No path or grant is stored here."""
from .errors import check, require
from .inputs import fields, integer, new_id, text, uuid_value
from .store import transaction


def check_question_source(db, workspace, deck):
    # A deck can outlive its last card. Check the session binding, not today's project defaults.
    check(workspace or db.execute("SELECT 1 FROM cards WHERE deck_id=?", (deck,)).fetchone())


def project_info(row):
    return dict(id=row["id"], name=row["name"], revision=row["revision"],
                workspaceName=row["workspace_name"], sourceDeckId=row["source_deck_id"],
                sessionCount=row["sessions"])


class InterviewProjects:
    def __init__(self, learning):
        self.learning = learning
        self.db = learning.services.db

    def methods(self):
        return {"interview.projects": self.list, "interview.saveProject": self.save,
                "interview.deleteProject": self.delete}

    def list(self, p):
        fields(p)
        return [project_info(row) for row in self.db.execute("""
            SELECT p.*, count(s.session_id) sessions FROM interview_projects p
            LEFT JOIN interview_session_projects s ON s.project_id=p.id
            GROUP BY p.rowid ORDER BY p.rowid DESC""")]

    def load(self, key, revision=None):
        row = self.db.execute("""SELECT p.*, (SELECT count(*) FROM interview_session_projects
            WHERE project_id=p.id) sessions FROM interview_projects p WHERE p.id=?""",
            (uuid_value(key),)).fetchone()
        check(row and (revision is None or row["revision"] == integer(revision, 1)))
        return row

    def save(self, p):
        fields(p, "name sourceDeckId", "id expectedRevision workspaceId")
        require(("id" in p) == ("expectedRevision" in p))
        name = text(p["name"], 80)
        deck = p["sourceDeckId"]
        if deck is not None:
            check(self.db.execute("SELECT 1 FROM decks WHERE id=?", (uuid_value(deck),)).fetchone())
        workspace = label = None
        if p.get("workspaceId") is not None:
            current = self.learning.workspace
            check(current and current.id == uuid_value(p["workspaceId"]))
            workspace, label = current.fingerprint(), current.cwd.name or "/"
        with transaction(self.db):
            if "id" in p:
                key = p["id"]
                previous = self.load(key, integer(p["expectedRevision"], 1))
                if "workspaceId" not in p:
                    workspace, label = previous["workspace"], previous["workspace_name"]
                self.db.execute("""UPDATE interview_projects SET name=?, revision=revision+1,
                    workspace=?, workspace_name=?, source_deck_id=? WHERE id=?""",
                    (name, workspace, label, deck, key))
            else:
                key = new_id()
                self.db.execute("INSERT INTO interview_projects VALUES (?,?,1,?,?,?)",
                                (key, name, workspace, label, deck))
            return project_info(self.load(key))

    def delete(self, p):
        fields(p, "id expectedRevision")
        with transaction(self.db):
            row = self.load(p["id"], integer(p["expectedRevision"], 1))
            check(not row["sessions"])
            self.db.execute("DELETE FROM interview_projects WHERE id=?", (row["id"],))

    def bind(self, head, p, imported):
        # Inside the initial session transaction, after the asynchronous service
        # lookup. Verify the exact project version the user saw before consent.
        project = self.load(p["projectId"], integer(p["projectRevision"], 1))
        label = deck = None
        if not imported:
            check(project["workspace"] == head.workspace)
            label, deck = project["workspace_name"], project["source_deck_id"]
            if deck is not None:
                check(self.db.execute("SELECT 1 FROM decks WHERE id=?", (deck,)).fetchone())
            check_question_source(self.db, head.workspace, deck)
        self.db.execute("INSERT INTO interview_session_projects VALUES (?,?,?,?)",
                        (head.id, project["id"], label, deck))
        return project["name"]
