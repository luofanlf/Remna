"""Resolve trusted message references and atomically publish one verified result at a time."""
from dataclasses import replace

from learning_agent.agent import Job
from learning_agent.interview import LIMIT
from learning_agent.interview_context import next_question, review_batches, selected_cards
from learning_agent.session import Operation, PreparedInput
from .errors import check, require
from .inputs import integer, new_id
from .interview_store import entry, turns


class InterviewRun:
    def __init__(self, learning, store, session, queue, op, signature, params):
        self.learning, self.store, self.session, self.queue = learning, store, session, queue
        self.op, self.signature, self.params = op, signature, params
        self.key, self.grant = params["interviewId"], session.grant
        self.row, self.state = store.load(self.key, session.head.id)
        self.turns = turns(session, self.state)
        self.action = params["action"]
        self.published = False
        self.task_run = None
        self.frozen = None
        self.total = [t["turnId"] for t in self.turns if t["answer"] is not None]
        self.covered = 0

    def _authorize(self):
        # Every batch has its own Agent. The task's cancellation must also
        # block late replies from every later batch before they can publish.
        if self.task_run:
            self.task_run.check()
        check(self.grant is self.session.grant and self.grant.workspace is self.learning.workspace)

    def _question(self):
        check(self.state["phase"] == "next" and len(self.turns) < LIMIT)
        number = len(self.turns) + 1
        self.frozen = self.queue.state
        self.direction = self.queue.freeze(number, number + 1 if number < LIMIT else None)
        history = [self.store.question_history(self.session, r) for r in self.state["turns"]]
        return [next_question(entry(self.session, self.row["topic_seq"]), self.direction, self.turns, history, self._groups)]

    def _groups(self, refs, *, selected_only=False):
        return list(self.store.groups(self.session, refs, selected_only=selected_only).values())

    def _review(self):
        check(self.state["phase"] in ("review", "reported") and self.total)
        self.previous = self.store.report(self.key)
        partial = self.store.report(self.key, complete=False)
        self.covered = len(partial["items"]) if partial else 0
        return review_batches(self.turns, self.covered, self._groups)

    def _cards(self):
        check(self.state["phase"] == "reported")
        self.previous = report = self.store.report(self.key)
        check(report and self.params["reportId"] == report["reportId"] and
              integer(self.params["reportVersion"], 1) == report["version"])
        ids = self.params["pointIds"]
        require(isinstance(ids, list) and ids and all(isinstance(i, str) for i in ids))
        points = [p for p in report["points"] if p["pointId"] in ids]
        check(len(points) == len(ids))
        selected = {k for point in points for k in point["turnIds"]}
        items = [i for i in report["items"] if i["turnId"] in selected]
        check(all(i["verdict"] != "unverified" for i in items))
        return [selected_cards(self.turns, points, items, self._groups)]

    def _publish(self, prompt, head, row):
        # Called inside SessionHistory.commit after its compare-and-append check.
        self._authorize()
        check(self.store.load(self.key, self.session.head.id)[1] == self.state)
        result = prompt.result
        if self.action == "next":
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
            check(self.store.report(self.key)["reportId"] == self.previous["reportId"])
            self.store.save_batch(self.row["deck_id"], self.previous, self.params["pointIds"], result)
        self.store.save(self.key, self.state)
        self.published = True

    def _prepare(self, prompt, op):
        value = PreparedInput(self.session.head.id, op, self.signature, "interview." + self.action, prompt.select,
                              lambda head, row: self._publish(prompt, head, row))
        return self.learning.prompt(self.op.id, prompt.skill(self._authorize, self.session), value)

    def _finish(self, phase):
        if self.frozen is not None and self.session.grant is self.grant:
            if not self.published:
                # Expire both a failed frozen change and late pending edits without rolling back the queue clock.
                self.queue.state = replace(self.frozen, revision=self.queue.state.revision+1, pending=None)
            elif self.state["phase"] == "review":
                self.queue.close()

    def job(self):
        try:
            prompts = {"next": self._question, "review": self._review, "cards": self._cards}[self.action]()
            first = self._prepare(prompts[0], self.op)
            self.task_run = first.agent.run
        except Exception:
            self._finish("failed")
            raise

        async def execute(progress):
            for index, prompt in enumerate(prompts):
                self._authorize()
                job = first if not index else self._prepare(prompt, Operation(new_id(), self.session.head.revision))
                await job.execute()
                if self.action == "review":
                    progress(self.covered, len(self.total))
            return {}

        return Job(self.session.head.id, first.agent, execute, on_finish=self._finish)
