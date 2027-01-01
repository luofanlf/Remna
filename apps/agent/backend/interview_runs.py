"""Resolve trusted message references and atomically publish one verified result at a time."""
from dataclasses import replace

from learning_agent.agent import DraftOutput, Job
from learning_agent.interview import LIMIT
from learning_agent.interview_context import review_batches, selected_cards
from learning_agent.compaction import covered_all
from learning_agent.session import Operation, PreparedInput
from .errors import check, require
from .inputs import integer, new_id
from .interview_projects import check_question_source
from .interview_store import turns
from .interview_memory import definitions, prepare, question, save_summaries


class InterviewRun:
    def __init__(self, learning, store, session, queue, op, signature, params):
        self.learning, self.store, self.session, self.queue = learning, store, session, queue
        self.op, self.signature, self.params = op, signature, params
        self.key, self.grant = params["interviewId"], session.grant
        self.row, self.state = store.load(self.key, session.head.id)
        self.turns = turns(session, self.state)
        self.action = params["action"]
        self.tools = store.card_tools(self.row) if self.action != "cards" else ()
        self.output = None
        if self.action == "cards":
            self.output = DraftOutput({k: params[k] for k in ("sessionId", "interviewId", "grantId")})
        self.published = False
        self.task_run = None
        self.frozen = None
        self.plan = None
        self.labels = []
        self.total = [t["turnId"] for t in self.turns if t["answer"] is not None]
        self.covered = 0

    def _authorize(self):
        # Every batch has its own Agent. The task's cancellation must also
        # block late replies from every later batch before they can publish.
        if self.task_run:
            self.task_run.check()
        check(self.grant is self.session.grant and self.grant.workspace is self.learning.workspace)
        deck = self.row["source_deck_id"]
        if deck:
            self.store.deck(deck)
        if self.grant.workspace:
            check(self.grant.workspace.fingerprint() == self.session.head.workspace)
        else:
            check(self.session.head.workspace is None)
            check(deck or ("importSeq" in self.state and self.action != "next"))

    def _question(self):
        check(self.state["phase"] == "next" and len(self.turns) < LIMIT)
        check_question_source(self.store.db, self.session.head.workspace, self.row["source_deck_id"])
        if "history" in self.params:
            self.plan = self._plan()
            consent = self.params["history"]
            check(self.plan.sources and self.plan.fingerprint == consent["fingerprint"])
            check(not consent["summarize"] or self.plan.request)
        # Build the bounded view now. Direction is finalized after any optional
        # summary, immediately before the first question request.
        self.direction = self.queue.state.active
        return [question(self.store, self.session, self.row, self.state, self.direction)]

    def _plan(self):
        return prepare(self.learning, self.store, self.session, self.row, self.state,
                       self.queue, self.params["grantId"])

    async def _finalize(self, prompt, progress):
        if self.plan:
            progress(0, 1)
            self.labels = self.plan.labels
            if self.params["history"]["summarize"]:
                agent = self.learning.summary_agent(self.op.id, self._authorize, self.grant.service)
                self.labels = await self.plan.compress(agent)
            self._authorize()
            check(self._plan().fingerprint == self.plan.fingerprint)
            prompt.previous_topics = self.labels
            progress(1, 1)
        check(self.session.head.revision == self.op.expected_revision)
        check(self.store.load(self.key, self.session.head.id)[1] == self.state)
        number = len(self.turns) + 1
        state = self.queue.state
        prompt.payload["direction"] = state.active if state.pending is None else state.pending
        # The request may now have a longer direction than the original preview.
        # Check it before consuming the steering boundary.
        prompt.preflight(definitions(self.learning, self.session, self.tools))
        self.frozen = state
        self.direction = self.queue.freeze(number, number + 1 if number < LIMIT else None)

    def _groups(self, refs, *, selected_only=False):
        return list(self.store.groups(self.session, refs, selected_only=selected_only).values())

    def _review(self):
        check(self.state["phase"] in ("review", "reported") and self.total)
        self.previous = self.store.report(self.key, frozen=self.state["frozen"])
        partial = self.store.report(self.key, complete=False, frozen=self.state["frozen"])
        self.covered = len(partial["items"]) if partial else 0
        if partial:
            check(covered_all(partial, self.total[:self.covered]) and self.covered < len(self.total))
        tools = definitions(self.learning, self.session, self.tools)
        return review_batches(self.turns, self.covered, self._groups, tools,
                              imported="importSeq" in self.state)

    def _cards(self):
        check(self.state["phase"] == "reported")
        self.previous = report = self.store.report(self.key, frozen=self.state["frozen"])
        check(covered_all(report, self.total) and self.params["reportId"] == report["reportId"] and
              integer(self.params["reportVersion"], 1) == report["version"])
        ids = self.params["pointIds"]
        require(isinstance(ids, list) and ids and all(isinstance(i, str) for i in ids))
        points = [p for p in report["points"] if p["pointId"] in ids]
        check(len(points) == len(ids))
        selected = {k for point in points for k in point["turnIds"]}
        items = [i for i in report["items"] if i["turnId"] in selected]
        check(selected and selected == {i["turnId"] for i in items})
        check(all(i["verdict"] != "unverified" for i in items))
        return [selected_cards(self.turns, points, items, self._groups, imported="importSeq" in self.state)]

    def _publish(self, prompt, head, row):
        # Called inside SessionHistory.commit after its compare-and-append check.
        self._authorize()
        check(self.store.load(self.key, self.session.head.id)[1] == self.state)
        result = prompt.result
        if self.action == "next":
            if self.plan:
                save_summaries(self.store.db, self.plan, self.labels)
            self.state.update(start=self.session.context_start, truncated=self.session.truncated)
            if "reason" in result:
                self.state.update(phase="review", reason=result["reason"], frozen=head.revision,
                                  unused=self.frozen.pending is not None or self.queue.state.pending is not None)
            else:
                self.state["turns"].append(dict(question=row.seq, direction=self.direction,
                    directionVersion=self.frozen.revision + 1,
                    skipped=False))
                self.state.update(phase="answer")
        elif self.action == "review":
            complete = self.store.save_review(self.key, self.previous, result, self.total, self.state["frozen"])
            self.covered += len(result["items"])
            if complete:
                self.state.update(phase="reported")
        else:
            check(self.store.report(self.key, frozen=self.state["frozen"]) == self.previous)
            self.store.save_batch(self.row["deck_id"], self.previous, self.params["pointIds"], result, self.output)
        self.store.save(self.key, self.state)
        self.published = True

    def _prepare(self, prompt, op):
        value = PreparedInput(self.session.head.id, op, self.signature, "interview." + self.action, prompt.select,
                              lambda head, row: self._publish(prompt, head, row))
        return self.learning.prompt(self.op.id, prompt.config(self._authorize, self.session, self.tools), value)

    def _finish(self, phase):
        if self.action != "next" or self.session.grant is not self.grant:
            return
        if not self.published:
            # Cancellation can precede freeze (e.g. during compaction). Keep
            # the last committed direction and step, expire any unsent edits.
            current = self.queue.state
            if self.frozen is not None or current.pending is not None:
                self.queue.state = replace(self.frozen or current, revision=current.revision + 1, pending=None)
        elif self.state["phase"] == "review":
            self.queue.close()

    def job(self):
        # Rejected starts must leave steering untouched. Only accepted jobs
        # can freeze a direction or expire edits in their finish callback.
        prompts = {"next": self._question, "review": self._review, "cards": self._cards}[self.action]()
        first = self._prepare(prompts[0], self.op)
        self.task_run = first.agent.run

        async def execute(progress):
            self._authorize()
            if self.action == "next":
                await self._finalize(prompts[0], progress)
            for index, prompt in enumerate(prompts):
                self._authorize()
                job = first if not index else self._prepare(prompt, Operation(new_id(), self.session.head.revision))
                await job.execute()
                if self.action == "review":
                    progress(self.covered, len(self.total))
            return {}

        return Job(self.session.head.id, first.agent, execute, on_finish=self._finish, drafts=self.output)
