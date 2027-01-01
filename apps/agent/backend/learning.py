"""Application ports for learning. Model tools get only a scoped section and bounded reads."""
from learning_agent.tools import Section

from .documents import source
from .errors import check, require
from .inputs import fields, identifier, reference, size, text
from .reviews import validate_feedback


class LearningServices:
    validate_feedback = staticmethod(validate_feedback)

    def __init__(self, db, drafts, settings):
        self.db = db
        self.drafts = drafts
        self.settings = settings
        self.db.create_function("remna_lower", 1, str.lower)

    def model(self, run, authorize, *, version=None):

        async def complete(request):
            nonlocal version
            run.check()
            authorize()
            if version is None:
                version = (await self.settings.stored("text"))["version"]
            run.check()
            client = await self.settings.text_client("chat", version=version, usage_log=run.usage_log)
            run.check()
            authorize()
            reply = await client.complete(request)
            run.check()
            check(version == (await self.settings.stored("text"))["version"])
            run.check()
            authorize()
            return reply

        return complete

    def answer(self, options):
        fields(options, "card response")
        fields(options["card"], "id revision")
        ref = reference(options["card"])

        def read():
            row = self.db.execute("SELECT front,back FROM cards WHERE id=? AND revision=?", ref).fetchone()
            check(row)
            return dict(row)

        return {**read(), "response": text(options["response"], 20000)}, read

    def material(self, options):
        fields(options, "documentId preferred instruction")
        require(isinstance(options["instruction"], str) and size(options["instruction"]) <= 500)
        return Material(self.db, self.drafts, options["documentId"], options["preferred"], options["instruction"])


class Material:
    def __init__(self, db, drafts, key, deck, instruction):
        self.db, self.drafts = db, drafts
        self.key, self.deck = key, deck
        self.sections = source(db, key)["sections"]
        self.total = len(self.sections)
        self.completed = drafts.completed(key)
        check(self.completed <= self.total)
        self.preferred = self._name()
        self.instruction = instruction

    def _name(self):
        if self.deck == "":
            return ""
        row = self.db.execute("SELECT name FROM decks WHERE id=?", (identifier(self.deck),)).fetchone()
        check(row)
        return row[0]

    def authorize(self):
        check(self._name() == self.preferred)
        row = self.db.execute("""SELECT 1 FROM documents WHERE id=? AND
            NOT EXISTS(SELECT 1 FROM completed_sections WHERE document_id=? AND section=?)""",
                              (self.key, self.key, self.completed)).fetchone()
        check(row)

    def _decks(self):
        self.authorize()
        return [row[0] for row in self.db.execute("SELECT name FROM decks ORDER BY created_at,rowid LIMIT 60")]

    def _search(self, keyword):
        self.authorize()
        rows = self.db.execute("""SELECT substr(front,1,200) FROM cards
            WHERE instr(remna_lower(front), ?) > 0 ORDER BY created_at,rowid LIMIT 8""", (keyword,))
        return [row[0] for row in rows]

    def current(self):
        self.authorize()
        return Section(self.sections[self.completed], self.completed, self.total, self.preferred,
                       self.instruction, self._decks, self._search, self.authorize)

    def commit(self, section, cards, guard, versions):
        def check_write():
            guard()
            self.authorize()
            check(section.index == self.completed and section.source is self.sections[self.completed])
            check(section.provided)

        self.completed = self.drafts.save(self.key, self.completed, cards, preferred=self.preferred,
                                          check_write=check_write, versions=versions)
        return self.completed
