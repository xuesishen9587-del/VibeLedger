from unittest import TestCase
from uuid import uuid4

from app.domain import expense_learning as learn
from app.services.gemini_service import PaymentAccountEvidence


class ExpenseLearningTests(TestCase):
    def setUp(self):
        self.hh, self.user = uuid4(), uuid4()
        self.accounts = [dict(id=uuid4(), name="ABC-Credit-A", account_type="credit"),
                         dict(id=uuid4(), name="Other wallet", account_type="cash")]
        self.categories = [dict(id=uuid4(), name="Home & Utilities"), dict(id=uuid4(), name="Trips & Occasions")]

    def sample(self, index, **changes):
        return {**dict(uploader=self.user, image=str(index), remarks=None, original_currency="CNY",
                       merchant="Local society", expense_content=f"2026年{index}月党费",
                       account_id=self.accounts[0]["id"], category_id=self.categories[0]["id"]), **changes}

    def propose(self, *examples, evidence=None, **overrides):
        draft = dict(merchant="Local Society", expense_content=None, remarks="缴纳党费",
                     original_amount="12.34", original_currency="CNY", occurred_on="2026-12-03",
                     intent="expense", field_confidence={"amount": .4, "date": .2})
        draft.update(overrides)
        if evidence:
            draft["_payment_key"] = learn.payment_key(self.hh, evidence)
        learn.apply(draft, examples, self.accounts, self.categories, self.user, "new", evidence)
        self.assertEqual((draft["original_amount"], draft["occurred_on"], draft["intent"]), ("12.34", "2026-12-03", "expense"))
        self.assertEqual((draft["field_confidence"]["amount"], draft["field_confidence"]["date"]), (.4, .2))
        return draft

    def test_count_distinct_screenshots_and_exclude_current_capture(self):
        first = self.sample(1)
        weak = self.propose(first, first, self.sample(2, image="new"))
        self.assertNotIn("from_account", weak)
        self.assertNotIn("category", weak)
        self.assertEqual(weak["learning_hints"]["account"]["count"], 1)
        strong = self.propose(first, self.sample(2))
        self.assertEqual(strong["learned"], {"category": 2, "account": 2})

    def test_independent_evidence_and_cross_member_category_sharing(self):
        for changes in (dict(uploader=uuid4()), dict(original_currency="SGD"), dict(account_id=None)):
            result = self.propose(self.sample(1, **changes), self.sample(2, **changes))
            self.assertEqual(result["learned"], {"category": 2})
            self.assertNotIn("from_account", result)
            self.assertNotIn("learning_hints", result)
        examples = [self.sample(i, category_id=None) for i in range(1, 4)]
        self.assertNotIn("learned", self.propose(*examples[:2], merchant="Other shop"))
        self.assertEqual(self.propose(*examples, merchant="Other shop")["learned"], {"account": 3})

    def test_specific_purpose_not_generic_shop_or_payment_mention(self):
        rows = [self.sample(i, expense_content=None, remarks="abc credit A") for i in range(1, 5)]
        for note in (None, "abc credit A", "购物", "123456789", "午餐"):
            result = self.propose(*rows, remarks=note)
            self.assertNotIn("learned", result)
            self.assertNotIn("learning_hints", result)
        self.assertEqual(learn.clue("洗衣服务 · 订单号: 987654321"), learn.clue("洗衣服务"))
        self.assertEqual(learn.clue("２０２６年１２月党费"), "党费")

    def test_explicit_choices_conflicts_and_inactive_references(self):
        rows = [self.sample(i) for i in range(1, 4)]
        chosen = dict(id=str(self.accounts[1]["id"]), name="Other wallet")
        result = self.propose(*rows, from_account=chosen, remarks="trip", expense_content="党费")
        self.assertEqual(result["from_account"], chosen)
        self.assertNotIn("learned", result)
        result = self.propose(*rows, capture_conflicts=["account"])
        self.assertNotIn("from_account", result)
        self.assertEqual(result["capture_conflicts"], ["account"])
        rows.append(self.sample(4, category_id=self.categories[1]["id"]))
        result = self.propose(*rows)
        self.assertEqual(result["capture_conflicts"], ["category"])
        self.assertEqual(result["learned"], {"account": 4})
        self.accounts[0]["status"] = "closed"
        self.categories[0]["status"] = "inactive"
        self.assertNotIn("learned", self.propose(*rows[:3]))

    def test_payment_fingerprint_normalizes_bank_and_preserves_leading_zero(self):
        def evidence(label):
            return PaymentAccountEvidence(visible_label=label, label_confidence=.99)
        code = learn.payment_key(self.hh, evidence("农行（0123）"))
        self.assertTrue(code)
        self.assertEqual(code, learn.payment_key(self.hh, evidence("ABC 尾号0123")))
        self.assertNotEqual(code, learn.payment_key(uuid4(), evidence("ABC 尾号0123")))
        self.assertIsNone(learn.payment_key(self.hh, evidence("卡号1234567890123456")))
        self.assertIsNone(learn.payment_key(self.hh, evidence("信用卡")))
        rows = [self.sample(i, payment=code, category_id=None) for i in (1, 2)]
        result = self.propose(*rows, evidence=evidence("农业银行（0123）"), merchant="Other", remarks=None)
        self.assertEqual(result["learned"], {"account": 2})
        for label in ("工行（0123）", "农行（0124）", "农行借记卡（0123）", "借记卡", "农行"):
            self.assertNotIn("learned", self.propose(*rows, evidence=evidence(label)))
        self.accounts[0]["aliases"] = ["农业银行尾号 2345"]
        self.assertNotIn("learned", self.propose(*rows, evidence=evidence("农业银行（0123）")))

    def test_model_never_sees_private_markers_and_reverted_changes_do_not_count(self):
        draft = {"from_account": {"id": "a"}, "category": {"id": "x"},
                 "_before_review": {"account": "a", "category": "y"},
                 "user_fields": ["account", "category"], "_payment_key": "private",
                 "learning_hints": {"category": {}}, "learned": {"account": 2}}
        self.assertEqual(learn.feedback(draft), {"changed": ["category"], "payment": "private"})
        self.assertEqual(set(learn.model_draft(draft)), {"from_account", "category", "user_fields"})
        self.assertNotIn("private", str(learn.public_draft(draft)))
