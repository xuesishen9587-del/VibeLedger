from unittest import TestCase
from unittest.mock import MagicMock, patch
from uuid import uuid4

import httpx
from google.genai.errors import ClientError, ServerError

from app.domain.transactions import GeminiDependencyError
from app.services.gemini_diagnostics import request_context
from app.services.gemini_service import GeminiService
from app.services import gemini_transport as transport


class RetryTests(TestCase):
    def setUp(self):
        self.clock = 0
        self.service = GeminiService("TEST_KEY")
        self.client = MagicMock()
        self.generate = self.client.models.generate_content
        self.ok = MagicMock(text="{}")
        self.factory = self.enterContext(patch("google.genai.Client", return_value=self.client))
        self.wait = self.enterContext(patch.object(transport, "time"))
        self.wait.monotonic.side_effect = lambda: self.clock
        self.wait.sleep.side_effect = self.advance
        self.enterContext(patch.object(transport.random, "uniform", return_value=.25))

    def advance(self, seconds):
        self.clock += seconds

    def run_extract(self):
        return self.service.extract_expense(b"PRIVATE", "image/png", "TEST_NOTE", [], [])

    def test_three_attempts_share_one_budget_and_one_payload(self):
        self.generate.side_effect = [ServerError(503, {}), httpx.ReadTimeout("private"), self.ok]
        with request_context(uuid4(), deadline=12), self.assertLogs("app.gemini") as logs:
            self.run_extract()
        self.assertEqual([c.args[0] for c in self.wait.sleep.call_args_list], [1.25, 2.25])
        self.assertEqual(self.client.close.call_count, 3)
        options = [c.kwargs["http_options"] for c in self.factory.call_args_list]
        self.assertEqual([o.timeout for o in options], [12000, 10750, 8500])
        self.assertTrue(all(o.retry_options.attempts == 1 for o in options))
        self.assertEqual(self.generate.call_args_list[0], self.generate.call_args_list[-1])
        self.assertFalse(any(s in str(logs.output) for s in ("private", "PRIVATE", "TEST_")))

    def test_no_retry_for_non_transient_or_invalid_responses(self):
        for problem in [ClientError(400, {}), ClientError(401, {}), ClientError(403, {}),
                        ClientError(404, {}), RuntimeError("bad"), MagicMock(text="invalid"),
                        MagicMock(text='{"original_amount":"not-a-number"}')]:
            with self.subTest(problem=type(problem).__name__):
                self.generate.reset_mock()
                self.generate.side_effect = [problem, self.ok]
                with self.assertRaises(GeminiDependencyError), self.assertLogs("app.gemini"):
                    self.run_extract()
                self.assertEqual(self.generate.call_count, 1)
        self.wait.sleep.assert_not_called()

    def test_respects_retry_after_for_revision(self):
        self.generate.side_effect = [ClientError(429, {}, httpx.Response(429, headers={"Retry-After":"4"})), self.ok]
        with self.assertLogs("app.gemini"):
            self.service.revise_expense_draft({}, "test", [], [])
        self.wait.sleep.assert_called_once_with(4)
        self.assertEqual(self.generate.call_count, 2)

    def test_backoff_would_exceed_remaining_budget(self):
        self.generate.side_effect = ServerError(503, {}, httpx.Response(503, headers={"Retry-After":"60"}))
        with self.assertRaises(GeminiDependencyError), self.assertLogs("app.gemini"):
            self.run_extract()
        self.wait.sleep.assert_not_called()
        self.assertEqual(self.generate.call_count, 1)

    def test_late_success_and_expired_budget_are_not_accepted(self):
        def delayed(**_kwargs):
            self.advance(11)
            return self.ok
        self.generate.side_effect = delayed
        with request_context(uuid4(), deadline=10):
            for _ in range(2):
                with self.assertRaises(GeminiDependencyError), self.assertLogs("app.gemini"):
                    self.run_extract()
        self.assertEqual(self.generate.call_count, 1)
