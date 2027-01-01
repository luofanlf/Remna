"""Turn a trusted action into one cancellable job. No RPC, SQL or provider protocol."""
from dataclasses import dataclass, field
from typing import Callable, Optional

from agent_core import Agent, AgentRun
from agent_core.steering import Steering
from . import actions
from .config import RunConfig
from .workspace import Workspace
from .session import Sessions


@dataclass
class DraftOutput:
    # Ephemeral references only. Never expose them in progress or task events.
    target: dict
    versions: dict = field(default_factory=dict)
    batch_id: Optional[str] = None


@dataclass(frozen=True)
class Job:
    scope: str
    agent: Agent
    execute: Callable
    steering: Optional[Steering] = None
    document_id: Optional[str] = None
    on_finish: Optional[Callable] = None
    drafts: Optional[DraftOutput] = None

    def abort(self):
        self.agent.abort()


class LearningAgent:
    def __init__(self, services, history=None):
        self.services = services
        self.sessions = Sessions(history)
        self.workspace: Optional[Workspace] = None
        self.actions = {"answer.grade": self._grade, "cards.generate": self._generate}

    def bind_workspace(self, workspace: Optional[Workspace]):
        if self.workspace is not None:
            self.sessions.revoke(self.workspace)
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
        if isinstance(action, RunConfig):
            return self._session(run_id, action, options)
        return self.actions[action](run_id, options)

    def _session(self, run_id, config, value):
        # RunConfig instances come from Python. task.start only takes named actions.
        session = self.sessions.open(value.session_id)
        grant = session.grant

        def authorize():
            session.check(config, grant)
            if grant.workspace and grant.workspace is not self.workspace:
                raise PermissionError()

        authorize()
        tools = tuple(config.tools)
        if grant.workspace and config.use_workspace:
            tools += self.workspace_tools(grant.workspace.id)
        run = AgentRun(run_id, config.rounds, config.rounds)
        agent = Agent(run, self.services.model(run, authorize, version=grant.service))

        async def execute(progress=None):
            authorize()
            return await session.prompt(agent, config, value, grant, tools)

        return Job(session.head.id, agent, execute)

    def _agent(self, run, authorize):
        return Agent(run, self.services.model(run, authorize))

    def summary_agent(self, run_id, authorize, service):
        # A separate one-shot budget, under the parent task's cancellation.
        run = AgentRun(run_id, 1, 1)
        return Agent(run, self.services.model(run, authorize, version=service))

    def _grade(self, run_id, options):
        source, authorize = self.services.answer(options)
        rounds = actions.GRADE_ANSWER.rounds
        agent = self._agent(AgentRun(run_id, rounds, rounds), authorize)

        async def execute(progress, preview=None):
            def publish(value):
                # A trailing update can run from a timer after a card edit. Drop it
                # on revocation. The normal post-request guard still checks the result.
                try:
                    authorize()
                except Exception:
                    return
                preview(value)

            result = await actions.grade(agent, source, self.services.validate_feedback,
                                        publish if preview else None)
            agent.run.check()
            authorize()
            return {"feedback": result}

        return Job("answer.grade", agent, execute)

    def _generate(self, run_id, options):
        material = self.services.material(options)
        remaining = material.total - material.completed
        rounds = actions.GENERATE_CARDS.rounds
        run = AgentRun(run_id, remaining * rounds, remaining * (rounds + 1))
        agent = self._agent(run, material.authorize)
        output = DraftOutput(dict(documentId=material.key))
        directions = Steering(material.instruction, material.completed + 1 if remaining else None)

        async def execute(progress):
            while material.completed < material.total:
                run.check()
                # Freeze a new input only after the last transaction has returned.
                number = material.completed + 1
                material.instruction = directions.freeze(number, number + 1 if number < material.total else None)
                section = material.current()
                cards = await actions.generate(agent, section)
                run.check()
                completed = material.commit(section, cards, run.check, output.versions)
                progress(completed, material.total)
            return {}

        return Job("cards.generate", agent, execute, directions, material.key, drafts=output)
