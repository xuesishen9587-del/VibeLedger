from copy import deepcopy
import unittest

from fastapi import HTTPException

from app.main import create_app  # initialize the service graph
from app.services import mari_statement as mari, statement_matching as matching


class MariStatementTests(unittest.TestCase):
    def setUp(self):
        self.pages = [
            [
                "MARI CREDIT CARD STATEMENT",
                "page of 1 2",
                "STATEMENT PERIOD: 21 DEC 2025 to 20 JAN 2026",
                "STATEMENT SUMMARY",
                "50.00 15.00 3.00 7.00 0.00 2.00 0.00 0.00 0.00",
            ],
            [
                "page of 2 2",
                mari.HEADER,
                "Repayment/Conversion",
                "04 JAN 04 JAN Others",
                "Repayment +15.00",
                "Waiver / Refund",
                "03 JAN 03 JAN",
                "Refund - Grab* A-",
                "TEST0000",
                "Card Payment Refund",
                "+3.00",
                "Purchase",
                "02 JAN 31 DEC Grab* A-TEST0000",
                "Card Payment -3.00",
                "21 DEC 20 DEC Example Bakery",
                "Card Payment -4.00",
                "Cashback",
                "01 JAN 01 JAN Cashback Credit",
                "Cashback +2.00",
                "General",
            ],
        ]

    def test_year_boundary_wrapped_rows_and_distinct_credits(self):
        parsed = mari.parse_pages(self.pages)
        self.assertTrue(parsed["complete"])
        lines = parsed["lines"]
        self.assertEqual([l["kind"] for l in lines], ["repayment", "refund", "expense", "expense", "refund"])
        self.assertEqual(lines[1]["merchant"], lines[2]["merchant"])
        self.assertEqual(lines[2]["posted_on"], "2026-01-02")
        self.assertEqual(lines[2]["occurred_on"], "2025-12-31")
        self.assertEqual(lines[3]["occurred_on"], "2025-12-20")
        self.assertEqual([l["cashback"] for l in lines], [False] * 4 + [True])

    def test_reject_missing_pages_posting_errors_inconsistent_totals_signs_and_charges(self):
        for page, index, value in [
            (1, 0, "page of 2 3"),
            (1, 14, "20 DEC 20 DEC Example Bakery"),
            (1, 15, "Card Payment -3.99"),
            (1, 15, "Card Payment +4.00"),
            (0, 4, "50.00 15.00 3.00 7.00 0.00 2.00 1.00 0.00 0.00"),
        ]:
            with self.subTest(value=value):
                pages = deepcopy(self.pages)
                pages[page][index] = value
                with self.assertRaises(HTTPException) as failure:
                    mari.parse_pages(pages)
                self.assertEqual(failure.exception.detail["error"]["code"], "MARI_STATEMENT_MISMATCH")

    def test_grab_mixed_intent_and_conflicting_feedback_are_never_guessed(self):
        key = matching.merchant_key("Grab* A-TEST0000")
        self.assertEqual(matching.suggest({("a", key): {"c": set()}}, "a", key, {}), (None, None, "mixed"))
        self.assertEqual(matching.merchant_key("Grab* A-OTHER000"), key)
        self.assertEqual(matching.category_rule(matching.merchant_key("GrabFood")), "dine")
        self.assertEqual(matching.category_rule(matching.merchant_key("Grab*", "打车")), "transportation")
        examples = {("a", "STORE"): {"c": {"Breakfast"}, "d": set()}}
        self.assertEqual(matching.suggest(examples, "a", "STORE", {})[2], "conflict")
        self.assertEqual(matching.suggest(examples, "b", "STORE", {})[2], "unknown")

    def test_same_reference_is_not_a_unique_purchase(self):
        row = dict(
            transaction_type="expense",
            merchant="Grab* A-TEST0000",
            action="create",
            occurred_on="2025-12-15",
            original_amount="5.00",
            original_currency="SGD",
            category_id="test",
            category_uncertain=False,
        )
        refund = dict(row, transaction_type="refund", category_id=None, category_uncertain=True)
        matching.match_refunds([dict(row, row_no=1), dict(row, row_no=2), refund])
        self.assertTrue(refund["category_uncertain"])
        matching.match_refunds([dict(row, row_no=1), refund])
        self.assertEqual(refund["category_id"], "test")
        self.assertEqual(refund["matched_purchase"], 1)

    def test_unambiguous_store_refund_never_overrides_existing_classification(self):
        purchase = dict(
            transaction_type="expense",
            merchant="Test Market",
            action="create",
            occurred_on="2025-12-15",
            original_amount="8.00",
            original_currency="SGD",
            category_id="food",
            category_uncertain=False,
            row_no=1,
        )
        saved = dict(purchase, transaction_type="refund", category_id="other", row_no=2)
        pending = dict(saved, category_uncertain=True, row_no=3)
        matching.match_refunds([purchase, saved, pending])
        self.assertEqual(saved["category_id"], "other")
        self.assertEqual(pending["category_id"], "food")
        self.assertIsNone(matching.refund_key("Grab*"))
