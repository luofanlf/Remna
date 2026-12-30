"""Architectural checks for the three packages, including a test-only learning skill."""
import ast
from pathlib import Path
import unittest
from unittest.mock import AsyncMock

from agent_core import Agent, AgentRun, Policy
from ai import ModelResponse, TextMessage
from learning_agent.agent import Job, LearningAgent


class LayerTest(unittest.IsolatedAsyncioTestCase):
    def test_dependency_direction(self):
        root = Path(__file__).parent
        rules = {
            "ai": {"agent_core", "learning_agent", "backend", "sqlite3"},
            "agent_core": {"learning_agent", "backend", "sqlite3"},
            "learning_agent": {"backend", "sqlite3"},
        }
        for package, forbidden in rules.items():
            for file in (root / package).rglob("*.py"):
                imports = []
                for node in ast.walk(ast.parse(file.read_text())):
                    if isinstance(node, ast.Import):
                        imports.extend(alias.name for alias in node.names)
                    if isinstance(node, ast.ImportFrom) and not node.level:
                        imports.extend(node.module + "." + alias.name for alias in node.names)
                for name in imports:
                    self.assertNotIn(name.split(".")[0], forbidden, file)
                    if package != "ai":
                        self.assertNotIn(name.split(".")[:2], [["ai", "openai_compatible"],
                                                             ["ai", "transport"]], file)
        for obsolete in ("core.py", "prompts.py", "provider.py"):
            self.assertFalse((root / "backend" / obsolete).exists())

    async def test_extend_one_instance_without_a_database_or_real_provider(self):
        learning = LearningAgent(None)
        model = AsyncMock(return_value=ModelResponse("hint"))

        def hint(run_id, options):
            agent = Agent(AgentRun(run_id, 1, 1), model)
            policy = Policy(1, 2, transform_context=lambda records: [records[0]["topic"]],
                            convert_to_llm=lambda topics: [TextMessage("user", topics[0])])

            async def execute(progress):
                result = await agent.prompt((options,), policy)
                return result.content

            return Job("test.hint", agent, execute)

        learning.actions["test.hint"] = hint
        job = learning.prompt("example", "test.hint", {"topic": "Redis", "private": "hidden"})
        self.assertEqual(await job.execute(None), "hint")
        self.assertEqual(model.await_args.args[0].messages, (TextMessage("user", "Redis"),))
        self.assertEqual(set(LearningAgent(None).actions), {"answer.grade", "cards.generate"})
