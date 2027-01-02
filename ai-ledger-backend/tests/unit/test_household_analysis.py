from datetime import date
from decimal import Decimal
import os
from unittest import TestCase
from unittest.mock import Mock, patch

from fastapi import HTTPException

from app.services import household_analysis as report, analysis_insights as insights


def record(amount, group="a", kind="expense"):
    return {"category_id": group, "original_currency": "CNY", "original_amount": Decimal(amount),
            "reporting_amount": Decimal(amount), "transaction_type": kind, "occurred_on": date(2026, 2, 1)}


def summarize(rows, history=None):
    return report.summarize({"reporting_currency": "CNY"}, date(2026, 2, 1), date(2026, 3, 1),
                            rows, {"month": "2026-02", "version": 0, "confirmed_zero": False},
                            history or [[], [], []])


class TestHouseholdAnalysis(TestCase):
    def test_positive_shares_keep_negative_net_and_real_zero(self):
        month = summarize([record("20"), record("10", "b"), record("12", "b", "refund"),
                           record("5", "c"), record("3", "d"), record("3", "d", "refund")])
        self.assertEqual(month["net_spending"], "23.00")
        self.assertEqual(month["positive_total"], "25.00")
        self.assertEqual([r["share"] for r in month["categories"]], ["80.0", "20.0", None, None])
        self.assertEqual(month["categories"][-1]["net"], "-2.00")
        self.assertIsNone(month["average"])
        self.assertIsNone(month["surplus"])
        self.assertEqual(summarize([record("1"), record("1", kind="refund")])["net_spending"], "0.00")
        self.assertIsNone(summarize([])["net_spending"])

    def test_do_not_treat_income_or_partial_fx_as_spending(self):
        missing = {**record("3", "b"), "reporting_amount": None}
        income = record("4", "pay", "cash_income")
        mixed = summarize([missing, record("2"), income])
        self.assertEqual(mixed["income"], "4.00")
        self.assertEqual(mixed["missing_fx"], 1)
        self.assertIsNone(mixed["net_spending"])
        self.assertIsNone(mixed["surplus"])
        self.assertIsNone(mixed["categories"][0]["share"])
        self.assertEqual(mixed["native"][0]["net_spending"], "5.00")
        self.assertIsNone(summarize([income])["net_spending"])
        self.assertEqual(summarize([record("2"), {**income, "reporting_amount": None}])["net_spending"], "2.00")

    def test_changed_and_absent_categories_and_noncontiguous_baseline(self):
        item = summarize([record("7")], [[record("5", "b")], [], [record("1")]])
        self.assertEqual(item["delta"], "2.00")
        self.assertEqual([c["delta"] for c in item["changes"]], ["7.00", "-5.00"])
        self.assertIsNone(item["average"])
        payload = insights.aggregates(item, "CNY", [{"id":"a","name":"Dine"}, {"id":"b","name":"Private"}])
        self.assertEqual(payload["selected_categories"][0]["group"], "餐饮")
        self.assertNotIn("Private", str(payload))

    def test_close_database_before_model_and_reject_stale_schedules(self):
        month = {**summarize([record("1")]), "snapshot": "test"}
        data = {"months": [month], "reporting_currency": "CNY", "schedules_current_through": "2026-02-01"}
        conn = Mock()
        with patch.object(report, "report", return_value=data), \
                patch.object(insights.settings, "list_categories", return_value=[]), \
                patch.object(insights, "generate") as send:
            with self.assertRaises(HTTPException):
                insights.analyze(conn, None, month["month"], "test")
            send.assert_not_called()
            data["schedules_current_through"] = month["through"]
            send.side_effect = lambda body: conn.close.assert_called_once()
            insights.analyze(conn, None, month["month"], "test")
            send.assert_called_once()

    @patch.dict(os.environ, {"GEMINI_API_KEY":"synthetic", "GEMINI_MODEL":"gemini-test"})
    @patch("google.genai.Client")
    def test_structured_advice_rejects_invalid_content_and_never_retries(self, client):
        send = client.return_value.__enter__.return_value.models.generate_content
        send.return_value.text = '{"observation":"餐饮集中","check":"有聚餐吗？","suggestion":"分开记录聚餐"}'
        self.assertEqual(insights.generate({}).observation, "餐饮集中")
        self.assertEqual(send.call_args.kwargs["model"], "gemini-test")
        for invalid in ("private raw text", '{"observation":"增加99%","check":"是否正确","suggestion":"检查支出"}'):
            send.return_value.text = invalid
            with self.assertRaises(HTTPException) as error:
                insights.generate({})
            self.assertNotIn(invalid, str(error.exception.detail))
        send.side_effect = RuntimeError("private provider details")
        with self.assertRaises(HTTPException) as error:
            insights.generate({})
        self.assertEqual(error.exception.status_code, 503)
        self.assertNotIn("private", str(error.exception.detail))
        self.assertEqual(send.call_count, 4)
