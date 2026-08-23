import unittest

from app.services.evaluation.adapters.http_adapter import _DEFAULT_SSE_MAPPING, _consume
from app.services.evaluation.adapters.harness_v2_adapter import _runs_endpoint
from app.services.evaluation.types import AgentResponse
from app.core.config import Settings


class HarnessEventConsumptionTest(unittest.TestCase):
    def test_evaluation_settings_accept_deepseek_key_alias(self):
        config = Settings(_env_file=None, DEEPSEEK_API_KEY="test-only")
        self.assertEqual(config.llm_api_key, "test-only")

    def test_harness_endpoint_accepts_origin_or_exact_runs_route(self):
        self.assertEqual(
            _runs_endpoint("http://localhost:3000"),
            "http://localhost:3000/api/v2/harness/runs",
        )
        self.assertEqual(
            _runs_endpoint("http://localhost:3000/api/v2/harness/runs/"),
            "http://localhost:3000/api/v2/harness/runs",
        )
        with self.assertRaises(ValueError):
            _runs_endpoint("http://localhost:3000/api/agent/chat")

    def test_v2_terminal_event_does_not_duplicate_streamed_text(self):
        chunks = []
        tools = []
        trace = []
        response = AgentResponse()
        identity = {
            "schemaVersion": "1.0",
            "runId": "run-1",
            "attemptId": "attempt-1",
            "projectId": "project",
            "sessionId": "session-1",
        }
        _consume({**identity, "type": "model.output.delta", "payload": {"text": "done"}},
                 _DEFAULT_SSE_MAPPING, chunks, tools, trace, 0, response)
        _consume({**identity, "type": "tool.completed", "payload": {
            "tool": "read_file", "summary": "read fixture", "output": "fixture result", "success": True,
        }}, _DEFAULT_SSE_MAPPING, chunks, tools, trace, 0, response)
        _consume({**identity, "type": "run.output", "payload": {
            "result": {"text": "done"},
            "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5},
        }}, _DEFAULT_SSE_MAPPING, chunks, tools, trace, 1, response)
        _consume({**identity, "type": "run.completed", "payload": {
            "result": {"text": "done"}, "profile": "native", "configHash": "abc",
        }}, _DEFAULT_SSE_MAPPING, chunks, tools, trace, 0, response)

        self.assertEqual("".join(chunks), "done")
        self.assertEqual(tools[0].tool_name, "read_file")
        self.assertEqual(response.total_tokens, 5)
        self.assertEqual(response.output["provenance"]["profile"], "native")
        self.assertEqual(response.output["provenance"]["config_hash"], "abc")


if __name__ == "__main__":
    unittest.main()
