from copy import deepcopy
from unittest import TestCase
from fastapi import HTTPException
from app.services.dbs_statement import parse_multiplier
from app.domain.statement_import import StatementExtraction


class DBSStatementTest(TestCase):
    def setUp(self):
        header = [(45, "DBS Multiplier Account Account No. 111-222222-3")]
        self.pages = [
            [[(34, "Transaction Details"), (34, "as at 28 Feb 2026")], header,
             [(113, "Balance Brought Forward SGD 90.00")],
             [(45, "02/02/2026 Advice FAST Payment / Receipt"), (370, "10.00 80.00")],
             [(113, "TO: TEST XX")], [(113, "PAYNOW TRANSFER")],
             [(113, "Balance Carried Forward SGD 80.00")]],
            [header, [(113, "Balance Brought Forward SGD 80.00")],
             [(45, "03/02/2026 Advice FAST Payment / Receipt"), (450, "15.00 95.00")],
             [(113, "FROM: TEST PERSON")], [(113, "PAYNOW PAYMENT")],
             [(45, "05/02/2026 GIRO Salary"), (440, "2,000.00 2,095.00")],
             [(45, "06/02/2026 Advice Funds Transfer"), (369, "5.00 2,090.00")],
             [(113, "PayLah!")],
             [(45, "07/02/2026 Interest Earned 0.12 2,090.12")],
             [(113, "Total Balance Carried Forward in SGD: 15.00 2,015.12 2,090.12")]],
            [header, [(113, "Balance Brought Forward USD 10.00")],
             [(113, "Total Balance Carried Forward in USD: 0.00 0.00 10.00")]]
        ]

    def test_sgd_only_income_and_transfers(self):
        result = parse_multiplier(self.pages)
        self.assertEqual(result.pop("actual_page_count"), 3)
        data = StatementExtraction.model_validate(result)
        self.assertEqual(data.expected_line_count, 5)
        self.assertEqual(data.closing_balance.amount, "2090.12")
        self.assertEqual([r.direction for r in data.lines], ["out","in","in","out","in"])
        self.assertEqual([r.kind for r in data.lines], ["unknown","unknown","income","transfer","income"])
        self.assertEqual([r.category for r in data.lines], [None,None,"Salary",None,"Interest"])
        self.assertEqual([r.aa_contact for r in data.lines], ["TEST XX","TEST PERSON",None,None,None])
        self.assertNotIn("111-222222", str(result))

    def test_block_unbalanced_wrong_direction_missing_pages_and_wrong_period(self):
        for page, index, parts in [
            (0, 3, [(45, "02/02/2026 Advice FAST Payment / Receipt"), (450, "10.00 80.00")]),
            (1, 1, [(113, "Balance Brought Forward SGD 81.00")]),
            (1, 5, [(45, "05/02/2026 GIRO Salary 2,001.00 2,095.00")]),
            (1, 8, [(45, "07/03/2026 Interest Earned 0.12 2,090.12")]),
            (1, 9, [(113, "Total Balance Carried Forward in SGD: 16.00 2,015.12 2,090.12")]),
        ]:
            with self.subTest(index=index), self.assertRaises(HTTPException):
                pages = deepcopy(self.pages)
                pages[page][index] = parts
                parse_multiplier(pages)
        with self.assertRaises(HTTPException):
            parse_multiplier(self.pages[:1])

    def test_merchant_and_unlabelled_text_never_offer_a_personal_rule(self):
        self.pages[0][4] = [(113, "TO: TEST CAFE PTE LTD")]
        self.pages[1][3] = [(113, "TO: TEST PERSON")]
        rows = parse_multiplier(self.pages)["lines"]
        self.assertFalse(any(r.get("aa_contact") for r in rows))
