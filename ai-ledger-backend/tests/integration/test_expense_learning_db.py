"""Exercise real capture, correction, confirmation and replay through isolated PostgreSQL."""
from datetime import date
from decimal import Decimal
from unittest.mock import patch
from uuid import uuid4

from app.auth.context import AuthContext
from app.repositories import expense_learning as history, spending as repo
from tests.integration import test_s2_capture_db as capture
from tests.integration import test_s2_spending_db as spending
from tests.support.db_helper import BaseDbTestCase


class TestExpenseLearning(BaseDbTestCase):
    result = capture.TestS2CaptureDb.result
    capture = capture.TestS2CaptureDb.capture
    change = spending.TestS2SpendingDb.change

    def seed_test_data(self):
        self.enterContext(patch.object(history, "SINCE", date(2020, 1, 1)))
        self._image = capture.TestS2CaptureDb._image
        capture.TestS2CaptureDb.seed_test_data(self)
        self.bank, self.wallet, self.trips = capture.TestS2CaptureDb._create_matching_refs(self)

    def submit(self, number, *, note="季票", key=None, **kwargs):
        self.actor = self.device
        self.image = self._image(number)
        self.model.set_next_result(self.result(original_amount=Decimal(number), **kwargs))
        response = self.capture(key, note=note)
        self.assertEqual(response.status_code, 200)
        return response.json()

    def update(self, receipt, version=0, **fields):
        self.actor = self.browser
        result = self.change(receipt["transaction_id"], {"expected_version": version, **fields})
        self.assertEqual(result.status_code, 200)
        return result.json()

    def summary(self):
        self.actor = self.browser
        result = self.client.get("/api/v1/expenses/learning")
        self.assertEqual(result.status_code, 200)
        self.assertIn("no-store", result.headers["cache-control"])
        self.assertEqual(set(result.json()), {"since", "corrected", "account", "category"})
        return result.json()

    def test_historical_edits_count_once_and_captures_never_teach_themselves(self):
        first = self.submit(1, note="2026年1月季票")
        self.update(first, account_id=str(self.bank["id"]), category_id=str(self.trips["id"]))
        self.update(first, version=1, merchant="Cafe")
        second = self.submit(2, note="2月季票")
        self.assertIn("仅供参考", second["display_summary"])
        self.assertIsNone(repo.get(self.conn, self.hh, second["transaction_id"])["account_id"])
        self.conn.commit()
        self.update(second, account_id=str(self.bank["id"]), category_id=str(self.trips["id"]))
        key = str(uuid4())
        learned = self.submit(3, key=key)
        self.assertEqual(learned["status"], "committed")
        self.assertIn("支付账户（2笔）", learned["display_summary"])
        self.assertIn("分类（2笔）", learned["display_summary"])
        row = repo.get(self.conn, self.hh, learned["transaction_id"])
        self.assertEqual((row["account_id"], row["category_id"]), (self.bank["id"], self.trips["id"]))
        self.assertEqual(row["original_amount"], Decimal(3))
        self.conn.commit()
        self.assertEqual(self.client.get("/api/v1/expenses/learning").status_code, 403)
        self.assertEqual(self.summary(), {"since": "2020-01-01", "corrected": 2, "account": 2, "category": 2})
        self.update(second, version=1, account_id=str(self.wallet["id"]))
        conflict = self.submit(4)
        self.assertEqual(conflict["status"], "needs_confirmation")
        self.assertIn("CAPTURE_CONFLICT_ACCOUNT", [w["code"] for w in conflict["warnings"]])
        self.image = self._image(3)
        self.assertEqual(self.capture(key, note="季票").json(), learned)
        self.assertEqual(self.model.call_count, 4)
        self.actor = self.browser
        response = self.client.post("/api/v1/transactions/" + second["transaction_id"] + "/void",
            json={"expected_version": 2, "delete_reason": "Correction"}, headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.summary()["corrected"], 1)
        self.assertNotIn("参考以往纠正", self.submit(5)["display_summary"])
        self.assertEqual(history.corrections(self.conn, uuid4()), [])
        with patch.object(history, "SINCE", date(2100, 1, 1)):
            self.assertEqual(self.summary()["corrected"], 0)

    def test_draft_only_changes_need_confirmation_and_original_fields_are_private(self):
        evidence = {"visible_label": "Local Blue Pass", "label_confidence": .98}
        for number in (1, 2):
            pending = self.submit(number, payment_mode=None, account_evidence=evidence, category="Trips & Occasions")
            self.assertEqual(pending["status"], "needs_confirmation")
            self.assertNotIn("_payment_key", pending["draft"])
            self.assertNotIn("_before_review", pending["draft"])
            path = "/api/v1/ingestion-requests/" + pending["request_id"]
            edited = self.client.patch(path + "/draft", json={"expected_version": pending["row_version"],
                "from_account_id": str(self.wallet["id"]), "category_id": str(self.trips["id"]),
                "payment_mode": "one_off"}).json()
            self.assertEqual(self.summary()["corrected"], number - 1)
            self.actor = self.device
            self.assertEqual(self.client.post(path + "/confirm",
                json={"expected_version": edited["row_version"]}).json()["status"], "committed")
        self.assertEqual(self.summary(), {"since": "2020-01-01", "corrected": 2, "account": 2, "category": 0})
        learned = self.submit(3, note="different", merchant="Another shop", account_evidence=evidence)
        self.assertIn("支付账户（2笔）", learned["display_summary"])
        self.assertNotIn("Local Blue Pass", learned["display_summary"])
        other = self.submit(4, account_evidence={"visible_label": "Local Red Pass", "label_confidence": .98})
        self.assertNotIn("参考以往纠正", other["display_summary"])
        self.assertFalse(repo.rows(self.conn, "SELECT id FROM audit_events WHERE after_data::text LIKE %s",
                                   ("%Local Blue Pass%",)))

    def test_clear_fields_and_unknown_acknowledgement_are_not_positive_votes(self):
        item = self.submit(1)
        self.update(item, account_id=str(self.bank["id"]))
        self.update(item, version=1, account_id=None, account_review_acknowledged=True)
        self.assertEqual(self.summary()["corrected"], 0)
        self.actor = AuthContext("browser", self.user, uuid4(), "owner")
        self.assertEqual(self.client.get("/api/v1/expenses/learning").json()["corrected"], 0)

    def test_lookup_failure_preserves_normal_validation_and_atomic_save(self):
        def broken_query(conn, _household):
            with conn.cursor() as cur:
                cur.execute("SELECT 1/0")
        with patch.object(history, "corrections", side_effect=broken_query), self.assertLogs(
                "app.expense_learning", level="WARNING") as logs:
            receipt = self.submit(1, note="PRIVATE NOTE")
            pending = self.submit(2, payment_mode=None)
        self.assertEqual(receipt["status"], "committed")
        self.assertEqual(pending["status"], "needs_confirmation")
        self.assertNotIn("PRIVATE NOTE", str(logs.output))
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) n FROM transactions")[0]["n"], 1)
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) n FROM audit_events WHERE entity_type='transaction'")[0]["n"], 1)
