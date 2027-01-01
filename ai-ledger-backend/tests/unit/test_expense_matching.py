from datetime import datetime, timezone
from unittest import TestCase
from uuid import uuid4

from app.auth.context import AuthContext  # initialize auth before service imports
from app.services.expense_capture import initial_draft, match_account_evidence
from app.services.gemini_service import ExpenseExtractionResult


class ExpenseMatchingTests(TestCase):
    def setUp(self):
        def account(name, kind, *aliases, currency="CNY"):
            return dict(id=uuid4(), name=name, account_type=kind, aliases=list(aliases), currency=currency)
        self.accounts = [
            account("ABC-Credit-A", "credit", "农业银行尾号 1234"),
            account("ICBC-Cash-A", "cash", "工行借记卡尾号 0567"),
            account("ICBC-Credit-A", "credit"),
            account("ICBC-VISA-A", "credit"),
            account("Huabei-A", "credit", "花呗"),
            *[account(f"DBS-{currency}-B", "savings", currency=currency) for currency in ("SGD", "USD", "CNY")],
        ]
        self.categories = [dict(id=uuid4(), name=n) for n in (
            "Home & Utilities", "Trips & Occasions", "Grocery", "Parents", "Transportation", "Other")]

    def draft(self, label=None, note=None, *, suffix=None, conf=.98, named=None,
              content=None, merchant=None, category="Other", score=.99):
        evidence = {"visible_label": label, "label_confidence": conf}
        if suffix:
            evidence.update(distinctive_kind="card_suffix", distinctive_text=suffix,
                            distinctive_confidence=conf, matched_account_name=named)
        result = ExpenseExtractionResult(account_evidence=evidence, category=category, merchant=merchant,
            expense_content=content, expense_content_evidence=content, expense_content_source="screenshot",
            expense_content_confidence=score, occurred_on="2026-01-07", original_amount="12.50",
            original_currency="CNY", field_confidence={"category": .99, "amount": .65})
        return initial_draft(result, datetime.now(timezone.utc), {"timezone": "Asia/Singapore"},
                             self.accounts, self.categories, note=note)

    def test_bank_localization_with_confirmed_aliases_and_split_suffix(self):
        for label, suffix, expected in [
                ("农业银行（１２３４）", None, "ABC-Credit-A"),
                ("农行", "1234", "ABC-Credit-A"),
                ("ABC", "尾号1234", "ABC-Credit-A"),
                ("ICBC DEBIT CARD(0567)", None, "ICBC-Cash-A"),
                ("工行储蓄卡", "0567", "ICBC-Cash-A"),
                ("工行借记卡尾号 0567", None, "ICBC-Cash-A"),
                ("支付宝 花呗", None, "Huabei-A"),
                ("HuaBei", None, "Huabei-A"),
                ("DBS SGD", None, "DBS-SGD-B"),
                ("星展银行美元", None, "DBS-USD-B")]:
            with self.subTest(label=label):
                draft = self.draft(label, suffix=suffix)
                self.assertEqual((draft["from_account"] or {}).get("name"), expected)
                self.assertNotIn("capture_conflicts", draft)
                self.assertNotIn("account_evidence", draft)

    def test_formatted_full_name_requires_compatible_visible_evidence(self):
        evidence = dict(visible_label="农行", label_confidence=.95, distinctive_kind="account_name",
                        distinctive_text="abc credit A", distinctive_confidence=.96)
        self.assertEqual(match_account_evidence(evidence, self.accounts), (self.accounts[0], .96))
        for overrides in ({"visible_label": "工行"}, {"distinctive_confidence": .84},
                          {"matched_account_name": "Huabei-A"}):
            self.assertIsNone(match_account_evidence({**evidence, **overrides}, self.accounts)[0])

    def test_no_guess_from_order_number_generic_bank_outside_tail_or_uncertain_text(self):
        for values in [dict(note="订单号 1234"), dict(note="stripe"), dict(label="工行信用卡"),
                       dict(label="农业银行（9876）"), dict(label="DBS"), dict(label="工行（1234）"),
                       dict(note="DBS 付款，消费12.50 SGD"),
                       dict(label="支付宝"), dict(label="ICBC DEBIT CARD(0567)", conf=.84),
                       dict(label="ABC", suffix="1234", conf=.84),
                       dict(label="ABC", suffix="1234", named="ICBC-Credit-A"),
                       dict(label="ABC", suffix="9999", named="ABC-Credit-A")]:
            with self.subTest(values=values):
                self.assertIsNone(self.draft(**values)["from_account"])
        self.accounts[2]["aliases"].append("工行尾号 0567")
        self.assertIsNone(self.draft("工行（0567）")["from_account"])
        self.accounts[0]["aliases"].clear()
        self.assertIsNone(self.draft("农行（1234）")["from_account"])

    def test_multiple_note_fields_override_inferred_category_only(self):
        result = self.draft(note="用 abc credit A 支付，trip，机场打车", category="Transportation")
        self.assertEqual(result["from_account"]["name"], "ABC-Credit-A")
        self.assertEqual(result["category"]["name"], "Trips & Occasions")
        self.assertEqual(result["field_confidence"]["amount"], .65)
        self.assertNotIn("capture_conflicts", result)
        result = self.draft(note="花呗付款，给父母买家电", content="晾衣架")
        self.assertEqual(result["category"]["name"], "Parents")
        self.assertEqual(result["from_account"]["name"], "Huabei-A")

    def test_category_uses_only_available_categories_and_evidenced_content(self):
        for values, expected in [
                (dict(note="党费"), "Home & Utilities"),
                (dict(content="年度党费"), "Home & Utilities"),
                (dict(content="自动晾衣架"), "Home & Utilities"),
                (dict(merchant="京东家政", note="huabei付款"), "Home & Utilities"),
                (dict(content="旅行保险"), "Trips & Occasions"),
                (dict(merchant="叮咚买菜（配送）"), "Grocery"),
                (dict(note="trip", merchant="叮咚买菜"), "Trips & Occasions"),
                (dict(note="去旅行期间打车"), "Trips & Occasions"),
                (dict(note="给父母现金"), "Other"),
                (dict(content="晾衣架", score=.2), "Other"),
                (dict(note="Stripe"), "Other")]:
            with self.subTest(values=values):
                self.assertEqual(self.draft(**values)["category"]["name"], expected)
        self.categories.pop(0)
        self.assertEqual(self.draft(note="党费")["category"]["name"], "Other")

    def test_conflicting_notes_and_bank_labels_are_flagged_without_changing_facts(self):
        for values, field in [
                (dict(label="农业银行（1234）", note="花呗"), "account"),
                (dict(label="工行（9999）", note="abc credit a"), "account"),
                (dict(note="abc credit a 还是 花呗"), "account"),
                (dict(note="不是花呗"), "account"),
                (dict(note="trip 或 grocery"), "category"),
                (dict(note="金额 99元"), "amount"),
                (dict(note="币种美元"), "currency"),
                (dict(note="SGD 12.50"), "currency"),
                (dict(note="日期2026年1月8日"), "date")]:
            with self.subTest(values=values):
                draft = self.draft(**values)
                self.assertIn(field, draft["capture_conflicts"])
                self.assertEqual((draft["original_amount"], draft["original_currency"], draft["occurred_on"]),
                                 ("12.50", "CNY", "2026-01-07"))
