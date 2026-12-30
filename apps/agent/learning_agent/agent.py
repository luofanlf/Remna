"""Turn a trusted action into one cancellable job. No RPC, SQL or provider protocol."""
from dataclasses import dataclass
from typing import Callable, Optional

from agent_core import Agent, AgentRun
from agent_core.steering import Steering
from . import skills
from .workspace import Workspace


@dataclass(frozen=True)
class Job:
    scope: str
    agent: Agent
    execute: Callable
    steering: Optional[Steering] = None
    document_id: Optional[str] = None

    def abort(self):
        self.agent.abort()


class LearningAgent:
    def __init__(self, services):
        self.services = services
        self.workspace: Optional[Workspace] = None
        self.actions = {"answer.grade": self._grade, "cards.generate": self._generate}

    def bind_workspace(self, workspace: Optional[Workspace]):
        if self.workspace is not None:
            self.workspace.revoke()
        self.workspace = workspace

    def workspace_tools(self, selection_id):
        # Only a project action can opt into this set. Never fall back to the
        # newest selection when the caller has a stale reference.
        if self.workspace is None or self.workspace.id != selection_id:
            return ()
        return self.workspace.tools()

    def prompt(self, run_id, action, options) -> Job:
        # Prepare and validate before the adapter supersedes an existing job.
        return self.actions[action](run_id, options)

    def _agent(self, run, authorize):
        return Agent(run, self.services.model(run, authorize))

    def _grade(self, run_id, options):
        source, authorize = self.services.answer(options)
        agent = self._agent(AgentRun(run_id, 1, 1), authorize)

        async def execute(progress, preview=None):
            def publish(value):
                # A trailing update can run from a timer after a card edit. Drop it
                # on revocation. The normal post-request guard still checks the result.
                try:
                    authorize()
                except Exception:
                    return
                preview(value)

            result = await skills.grade(agent, source, self.services.validate_feedback,
                                        publish if preview else None)
            agent.run.check()
            authorize()
            return {"feedback": result}

        return Job("answer.grade", agent, execute)

    def _generate(self, run_id, options):
        material = self.services.material(options)
        remaining = material.total - material.completed
        run = AgentRun(run_id, remaining * 5, remaining * 6)
        agent = self._agent(run, material.authorize)
        directions = Steering(material.instruction, material.completed + 1 if remaining else None)

        async def execute(progress):
            while material.completed < material.total:
                run.check()
                # Freeze a new input only after the last transaction has returned.
                number = material.completed + 1
                material.instruction = directions.freeze(number, number + 1 if number < material.total else None)
                section = material.current()
                cards = await skills.generate(agent, section)
                run.check()
                completed = material.commit(section, cards, run.check)
                progress(completed, material.total)
            return {}

        return Job("cards.generate", agent, execute, directions, material.key)
