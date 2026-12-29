import json
import unittest
from pathlib import Path

from agent import generate, grade, valid_input

SAMPLES = json.loads((Path(__file__).resolve().parents[2] / "tests/fixtures/agent-v1.json")
                     .read_text(encoding="utf-8"))


class AgentContract(unittest.TestCase):
    def test_limits(self):
        for method, name in [("answer.grade", "grade"), ("section.generate", "generate")]:
            sample = SAMPLES[name]
            task = sample["input"]
            self.assertTrue(valid_input(method, task))
            self.assertFalse(valid_input(method, {**task, "path": "forbidden"}))
            limit = sample["oversize"]
            oversized = limit["value"] * limit["repeat"]
            change = ({"response": oversized} if name == "grade"
                      else {"section": {**task["section"], "text": oversized}})
            self.assertFalse(valid_input(method, {**task, **change}))

    def test_replies(self):
        for name, run in [("grade", grade), ("generate", generate)]:
            sample = SAMPLES[name]
            for reply in sample["replies"]:
                job = run(sample["input"])
                method, params = next(job)
                self.assertEqual(method, "model.complete")
                self.assertEqual(set(params), {"messages"})
                with self.assertRaises(StopIteration) as result:
                    job.send({"content": json.dumps(reply)})
                expected = reply.get("cards", reply)
                if reply.get("verdict") == "uncertain":
                    expected = {**reply, "suggestedRating": None}
                self.assertEqual(result.exception.value, expected)


if __name__ == "__main__":
    unittest.main()
