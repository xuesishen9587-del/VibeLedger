"""S2 persistence proofs against the disposable PostgreSQL baseline."""
from datetime import date
from uuid import uuid4
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from fastapi.testclient import TestClient
from app.auth.context import AuthContext
from app.api.deps import get_db_connection, get_auth_context
from app.api.routes.transactions import get_fx_provider
from app.main import create_app
from app.db import get_connection
from app.repositories import simplified_schema as schema, spending as repo
from app.services import spending_service as service
from tests.support.db_helper import BaseDbTestCase


class TestS2SpendingDb(BaseDbTestCase):
    def analysis(self, month="2026-02", size=12):
        response = self.client.get("/api/v1/reports/analysis", params={"month": month, "months": size})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["months"]

    def test_analysis_calendar_gaps_zero_net_negative_native_and_isolation(self):
        self.post()
        self.income()
        self.post({"transaction_type": "refund", "original_amount": "5.31", "remarks": "private return",
                   "occurred_on": "2026-02-03"})
        self.assertEqual(self.zero(0, month="2026-02").status_code, 200)
        months = self.analysis()
        self.assertEqual(len(months), 12)
        empty, jan, feb = months[-3:]
        self.assertIsNone(empty["net_spending"])
        self.assertEqual(jan["surplus"], "410.35")
        self.assertEqual(feb["net_spending"], "-5.31")
        self.assertEqual(feb["categories"][0]["share"], None)
        self.assertEqual(feb["changes"][0]["delta"], "-105.31")
        self.assertEqual(feb["surplus"], "5.31")
        self.assertNotIn("private return", str(months))
        self.assertEqual(self.analysis(size=1)[0], feb)
        self.post({"original_currency": "SGD", "occurred_on": "2026-02-01"})
        changed = self.analysis()[-1]
        self.assertIsNone(changed["net_spending"])
        self.assertIsNone(changed["surplus"])
        self.assertEqual(changed["native"][1]["net_spending"], "100.00")
        self.assertEqual(changed["changes"], [])
        self.assertEqual(changed["income"], "0.00")
        other = uuid4()
        schema.create_household(self.conn, "Elsewhere", household_id=other)
        self.conn.commit()
        self.actor = AuthContext("browser", self.user, other, "member")
        self.assertTrue(all(not m["categories"] and m["income"] is None for m in self.analysis()))

    def test_analysis_only_sends_server_aggregates_on_explicit_current_request(self):
        url = "/api/v1/reports/analysis/insights"
        custom = schema.create_category(self.conn, self.hh, "Secret category", "expense")
        self.conn.commit()
        self.post({"remarks": "Secret notes", "merchant": "Secret shop", "category_id": str(custom["id"])})
        with patch("app.services.analysis_insights.generate") as send:
            send.return_value = {"observation": "结构集中", "check": "是否有临时消费？", "suggestion": "单独复盘"}
            jan = self.analysis()[-2]
            payload = {"month": jan["month"], "snapshot": jan["snapshot"]}
            self.assertEqual(self.client.post(url, json=dict(payload, raw="No")).status_code, 422)
            send.assert_not_called()
            self.assertEqual(self.client.post(url, json=payload).status_code, 200)
            facts = send.call_args.args[0]
            self.assertEqual(facts["net_spending"], "100.00")
            for text in ["Secret", str(self.hh), str(custom["id"]), str(self.user), "2026-01-01"]:
                self.assertNotIn(text, str(facts))
            self.post({"merchant": "Changed"})
            self.assertEqual(self.client.post(url, json=payload).status_code, 409)
            empty = self.analysis()[-1]
            self.assertEqual(self.client.post(url, json={"month": "2026-02", "snapshot": empty["snapshot"]}).status_code, 422)
            self.actor = AuthContext("device", self.user, self.hh, "owner")
            self.assertEqual(self.client.get("/api/v1/reports/analysis?month=2026-01").status_code, 403)
            self.assertEqual(self.client.post(url, json=payload).status_code, 403)
            send.assert_called_once()

    def test_analysis_partial_month_and_three_comparable_periods(self):
        for month in ("01", "02", "03", "04"):
            for day in ("01", "16"):
                self.post({"occurred_on": f"2026-{month}-{day}", "original_amount": str(int(month) * 10)})
        with patch("app.services.household_analysis.local_today", return_value=date(2026, 4, 10)):
            apr = self.analysis("2026-04", 1)[0]
            self.assertEqual((apr["average"], apr["previous_net"], apr["delta"]), ("20.00", "30.00", "10.00"))
            self.assertEqual(apr["through"], "2026-04-10")
            self.assertEqual(apr["previous_through"], "2026-03-10")
            for params in ("month=2026-05", "month=2026-04&months=25", "month=2026-13"):
                self.assertEqual(self.client.get("/api/v1/reports/analysis?" + params).status_code, 422)

    def test_content_search_manual_clear_and_duplicate_identity(self):
        first = self.post({"expense_content": "牛奶、纸巾", "merchant": "京东平台商户", "remarks": "周末采购"}).json()
        legacy = self.post({"merchant": "Another"}).json()
        self.assertEqual(first["expense_content_source"], "manual")
        self.assertIsNone(legacy["expense_content"])
        for text in ("牛奶", "京东"):
            result = self.client.get("/api/v1/transactions", params={"q": text}).json()
            self.assertEqual([r["id"] for r in result["items"]], [first["id"]])
        self.assertEqual(self.client.get("/api/v1/transactions", params={"merchant": "京东"}).json()["items"], [])
        self.assertEqual(len(self.client.get("/api/v1/transactions", params={"merchant": "京东平台商户"}).json()["items"]), 1)
        self.assertEqual([r["id"] for r in self.client.get("/api/v1/transactions?missing_content=true").json()["items"]], [legacy["id"]])
        before = repo.get(self.conn, self.hh, first["id"])
        expected = [r["id"] for r in repo.duplicate_candidates(self.conn, self.hh, before)]
        self.conn.commit()
        edited = self.change(first["id"], {"expected_version": 0, "expense_content": "办公用品"}).json()
        self.assertEqual((edited["merchant"], edited["remarks"]), (first["merchant"], first["remarks"]))
        self.assertEqual(edited["reporting_fx_locked_at"], first["reporting_fx_locked_at"])
        self.assertEqual([r["id"] for r in repo.duplicate_candidates(self.conn, self.hh, before)], expected)
        self.conn.commit()
        cleared = self.change(first["id"], {"expected_version": 1, "expense_content": None}).json()
        self.assertIsNone(cleared["expense_content_source"])
        self.assertEqual(self.change(first["id"], {"expected_version": 1, "expense_content": "过时"}).status_code, 409)
        self.assertEqual(self.post({"expense_content_source": "screenshot"}).status_code, 422)
        self.actor = AuthContext("browser", self.user, uuid4(), "owner")
        self.assertEqual(self.client.get("/api/v1/transactions?q=Another&missing_content=true").json()["items"], [])

    def test_pending_period_keeps_content_snapshot_after_plan_edit(self):
        self.post({"merchant": "Laptop shop", "original_amount": "50.00", "occurred_on": "2026-01-31"})
        plan = self.schedule(expense_content="笔记本电脑")
        pending = self.client.get(f"/api/v1/spending-schedules/{plan['id']}").json()["occurrences"][0]
        self.assertEqual(pending["status"], "needs_confirmation")
        with patch("app.services.spending_schedules.local_today", return_value=date(2026, 2, 1)):
            response = self.client.patch(f"/api/v1/spending-schedules/{plan['id']}",
                json={"expected_version": plan["row_version"], "expense_content": "电脑及配件"},
                headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(response.status_code, 200, response.text)
        result = self.client.post(f"/api/v1/schedule-occurrences/{pending['id']}/resolve",
            json={"expected_version": pending["row_version"], "action": "record_separately", "reason": "另一笔购买"},
            headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(result.status_code, 200, result.text)
        self.catch_up(date(2026, 2, 28))
        records = repo.rows(self.conn, "SELECT * FROM transactions WHERE schedule_occurrence_id IS NOT NULL ORDER BY occurred_on")
        self.assertEqual([r["expense_content"] for r in records], ["笔记本电脑", "电脑及配件"])
        self.assertEqual([r["expense_content_source"] for r in records], ["schedule", "schedule"])

    def test_converted_plan_inherits_content_when_legacy_client_omits_it(self):
        purchase = self.post({"expense_content": "手机"}).json()
        body = {"name": "手机分期", "kind": "installment", "amount_per_period": "50.00", "currency": "CNY",
                "period_count": 2, "start_month": "2026-01-01", "day_of_month": 31, "merchant": "Lunch",
                "category_id": str(self.category), "acknowledged_due_through": "2026-01-31",
                "replaces_transaction_id": purchase["id"], "expected_transaction_version": 0}
        with patch("app.services.spending_schedules.local_today", return_value=date(2026, 1, 31)):
            response = self.client.post("/api/v1/spending-schedules", json=body, headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(response.status_code, 201, response.text)
        plan = response.json()
        self.assertEqual((plan["expense_content"], plan["expense_content_source"]), ("手机", "manual"))

    def test_daily_interruption_retries_and_reads_do_not_materialize(self):
        from app.services import spending_schedules as schedules
        self.schedule(today=date(2026, 1, 1))
        real = schedules.materialize_period
        def interrupted(conn, actor, rid, schedule, number, day):
            if number == 2:
                raise RuntimeError("simulated outage between periods")
            return real(conn, actor, rid, schedule, number, day)
        with patch.object(schedules, "local_today", return_value=date(2026, 3, 31)):
            # Read-only reports expose missed-run freshness without writing.
            for path in ("/api/v1/reports/spending?from=2026-01-01&to=2026-03-31", "/api/v1/review"):
                response = self.client.get(path)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["schedules_current_through"], "2026-01-30")
            self.assertEqual(repo.rows(self.conn, "SELECT count(*) n FROM schedule_occurrences")[0]["n"], 0)
            self.conn.commit()
            with patch.object(schedules, "materialize_period", side_effect=interrupted), self.assertRaises(RuntimeError):
                schedules.run_due(lambda: get_connection(self.test_schema))
            self.assertEqual(schedules.run_due(lambda: get_connection(self.test_schema)), {"processed": 2})
            self.assertEqual(schedules.run_due(lambda: get_connection(self.test_schema)), {"processed": 0})
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) n FROM transactions")[0]["n"], 3)
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) n FROM ingestion_requests WHERE actor_scope LIKE 'system:%%'")[0]["n"], 3)

    def test_daily_uses_household_local_date_at_month_boundary(self):
        from datetime import datetime, timezone
        from app.services import spending_schedules as schedules
        from app.domain.spending import local_today
        self.schedule(today=date(2026, 1, 1), day_of_month=1, start_month="2026-02-01")
        with patch("app.domain.spending.datetime") as clock:
            clock.now.return_value = datetime(2026, 1, 31, 16, 30, tzinfo=timezone.utc)
            self.assertEqual(local_today({"timezone": "Asia/Singapore"}), date(2026, 2, 1))
            self.assertEqual(local_today({"timezone": "America/Los_Angeles"}), date(2026, 1, 31))
            with self.conn.cursor() as cur:
                cur.execute("UPDATE households SET timezone='America/Los_Angeles' WHERE id=%s", (self.hh,))
            self.conn.commit()
            self.assertEqual(schedules.run_due(lambda: get_connection(self.test_schema)), {"processed": 0})
            with self.conn.cursor() as cur:
                cur.execute("UPDATE households SET timezone='Asia/Singapore' WHERE id=%s", (self.hh,))
            self.conn.commit()
            self.assertEqual(schedules.run_due(lambda: get_connection(self.test_schema)), {"processed": 1})

    def seed_test_data(self):
        self.hh = uuid4()
        self.user = uuid4()
        schema.create_household(self.conn, "Spending", household_id=self.hh)
        schema.create_user(self.conn, auth_subject=str(self.user), email=f"{self.user}@example.test",
                           display_name="Test", user_id=self.user)
        schema.add_household_member(self.conn, self.hh, self.user, "owner")
        self.category = schema.create_category(self.conn, self.hh, "Other", "expense", is_fallback=True)["id"]
        self.actor = AuthContext("browser", self.user, self.hh, "owner")
        self.conn.commit()
        app = create_app()
        app.dependency_overrides[get_auth_context] = lambda: self.actor
        app.dependency_overrides[get_fx_provider] = lambda: None
        def db():
            conn = get_connection(self.test_schema)
            try:
                yield conn
            finally:
                conn.close()
        app.dependency_overrides[get_db_connection] = db
        self.client = TestClient(app)

    def post(self, data=None, key=None):
        payload = {"transaction_type": "expense", "occurred_on": "2026-01-01",
                   "original_amount": "100.00", "original_currency": "CNY",
                   "category_id": str(self.category), "merchant": "Lunch"}
        payload.update(data or {})
        return self.client.post("/api/v1/transactions", json=payload,
                               headers={"Idempotency-Key": key or str(uuid4())})

    def change(self, identity, data, key=None):
        return self.client.patch(f"/api/v1/transactions/{identity}", json=data,
                                headers={"Idempotency-Key": key or str(uuid4())})

    def month(self, month="2026-01"):
        r = self.client.get(f"/api/v1/reports/spending?from={month}-01&to={month}-31")
        self.assertEqual(r.status_code, 200)
        return r.json()["month_summary"]

    def zero(self, version, confirmed=True, key=None, month="2026-01"):
        return self.client.post("/api/v1/reports/income-month", json={
            "month": month, "confirmed_zero": confirmed, "expected_version": version},
            headers={"Idempotency-Key": key or str(uuid4())})

    def income(self, currency="CNY"):
        cat = schema.create_category(self.conn, self.hh, "Salary", "income")
        self.conn.commit()
        return self.post({"transaction_type": "cash_income", "category_id": str(cat["id"]),
                          "original_amount": "510.35", "original_currency": currency}).json()

    def test_month_income_refunds_zero_replay_and_invalidation(self):
        self.post()
        self.post({"transaction_type": "refund", "original_amount": "20.05", "remarks": "returned"})
        missing = self.month()
        self.assertEqual(missing["income_status"], "missing")
        self.assertIsNone(missing["income"])
        self.assertIsNone(missing["surplus"])
        key = str(uuid4())
        self.assertEqual(self.zero(0, key=key).status_code, 200)
        self.assertEqual(self.month()["surplus"], "-79.95")
        self.assertEqual(self.zero(0, False).status_code, 409)
        self.assertEqual(self.zero(1, False).status_code, 200)
        self.assertEqual(self.month()["income_status"], "missing")
        self.assertEqual(self.zero(2).status_code, 200)
        row = self.income()
        self.assertEqual(self.zero(0, key=key).json()["version"], 1)
        summary = self.month()
        self.assertEqual((summary["income"], summary["net_spending"], summary["surplus"]),
                         ("510.35", "79.95", "430.40"))
        self.assertEqual(self.zero(summary["version"]).status_code, 409)
        moved = self.change(row["id"], {"expected_version": row["row_version"],
                           "occurred_on": "2026-03-02", "reason": "move"})
        self.assertEqual(moved.status_code, 200)
        self.assertEqual(self.month()["income_status"], "missing")
        self.assertEqual(self.month("2026-03")["surplus"], "510.35")
        self.assertEqual(self.zero(0, month="9999-01").status_code, 422)
        self.assertEqual(self.zero(0, month="2026-13").status_code, 422)

    def test_month_missing_income_fx_does_not_hide_known_expenses(self):
        self.post()
        self.income("USD")
        result = self.month()
        self.assertEqual((result["income_status"], result["net_spending"]), ("recorded", "100.00"))
        self.assertIsNone(result["surplus"])
        self.assertIsNone(result["income"])
        self.assertIsNone(self.client.get("/api/v1/reports/spending?from=2026-01-02&to=2026-01-04").json()["month_summary"])

    def test_income_racing_zero_and_void_never_resurrects_zero(self):
        cat = schema.create_category(self.conn, self.hh, "Salary", "income")
        self.conn.commit()
        with ThreadPoolExecutor(2) as workers:
            declaration = workers.submit(self.zero, 0)
            posting = workers.submit(self.post, {"transaction_type": "cash_income", "category_id": str(cat["id"])})
            self.assertIn(declaration.result().status_code, (200, 409))
            self.assertEqual(posting.result().status_code, 201)
            saved = posting.result().json()
        self.assertEqual(self.month()["income_status"], "recorded")
        result = self.client.post(f"/api/v1/transactions/{saved['id']}/void", json={
            "expected_version": saved["row_version"], "delete_reason": "test"},
            headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(self.month()["income_status"], "missing")
        self.assertIsNone(self.month()["surplus"])

    def test_create_replay_and_independence(self):
        key = str(uuid4())
        response = self.post(key=key)
        self.assertEqual(response.status_code, 201, response.text)
        row = response.json()
        self.assertEqual(row["review_reasons"], ["MISSING_ACCOUNT"])
        self.assertEqual(row["original_amount"], "100.00")
        self.assertEqual(self.post(key=key).json(), row)
        self.assertEqual(self.post({"original_amount": "101.00"}, key).status_code, 409)
        for table, count in (("transactions", 1), ("audit_events", 1), ("account_snapshots", 0)):
            self.assertEqual(repo.rows(self.conn, f"SELECT count(*) AS n FROM {table}")[0]["n"], count)

    def test_flags_correct_independently_and_preserve_id(self):
        row = self.post().json()
        with self.conn.cursor() as cur:
            cur.execute("UPDATE transactions SET category_uncertain=true WHERE id=%s", (row["id"],))
        self.conn.commit()
        fixed = self.change(row["id"], {"expected_version": 0, "category_id": str(self.category)}).json()
        self.assertEqual(fixed["review_reasons"], ["MISSING_ACCOUNT"])
        key = str(uuid4())
        payload = {"expected_version": 1, "account_review_acknowledged": True}
        fixed = self.change(row["id"], payload, key).json()
        self.assertEqual(fixed["review_reasons"], [])
        self.assertEqual(self.change(row["id"], payload, key).json(), fixed)
        self.assertEqual(self.change(row["id"], payload).status_code, 409)
        self.assertEqual(len(self.client.get("/api/v1/transactions?missing_account=true").json()["items"]), 1)
        self.assertEqual(self.client.get("/api/v1/transactions?needs_metadata_review=true").json()["items"], [])

    def test_refund_limits_and_void(self):
        purchase = self.post().json()
        refund = self.post({"transaction_type": "refund", "original_amount": "30.00",
                            "refund_of_transaction_id": purchase["id"]})
        self.assertEqual(refund.status_code, 201, refund.text)
        self.assertEqual(self.post({"transaction_type": "refund", "original_amount": "71.00",
                                  "refund_of_transaction_id": purchase["id"]}).status_code, 409)
        self.assertEqual(self.change(purchase["id"], {"expected_version": 0, "original_amount": "29.00"}).status_code, 409)
        path = f"/api/v1/transactions/{purchase['id']}/void"
        self.assertEqual(self.client.post(path, json={"expected_version": 0, "delete_reason": "Mistake"},
                                         headers={"Idempotency-Key": str(uuid4())}).status_code, 409)
        self.assertEqual(self.post({"transaction_type": "refund", "remarks": "Old purchase", "original_amount": "5.00"}).status_code, 201)

    def test_money_references_and_presence(self):
        for amount, curr in (("1.01", "JPY"), ("NaN", "CNY"), ("Infinity", "CNY"),
                             ("0", "CNY"), ("100000000000000", "CNY"), (1.1, "CNY")):
            self.assertEqual(self.post({"original_amount": amount, "original_currency": curr}).status_code, 422)
        self.assertEqual(self.post({"category_id": str(uuid4())}).status_code, 404)
        self.assertEqual(self.post({"transaction_type": "refund"}).status_code, 422)
        row = self.post().json()
        self.assertEqual(self.change(row["id"], {"expected_version": 0, "category_id": None}).status_code, 422)
        self.assertEqual(self.change(row["id"], {"expected_version": 0, "category_uncertain": True}).status_code, 422)
        self.assertEqual(self.change(row["id"], {"expected_version": 0, "merchant": None}).json()["merchant"], None)

    def test_fx_missing_then_frozen_and_edit_recompute(self):
        missing = self.post({"original_currency": "USD"}).json()
        self.assertIsNone(missing["reporting_amount"])
        with self.conn.cursor() as cur:
            cur.execute("INSERT INTO fx_quotes(from_currency,to_currency,rate_as_of,rate,source) "
                        "VALUES('USD','CNY','2026-01-01',7.2,'fixture'),('USD','CNY','2026-01-02',7.3,'fixture')")
        self.conn.commit()
        row = self.post({"original_currency": "USD", "original_amount": "10.00"}).json()
        self.assertEqual(row["reporting_amount"], "72.00")
        changed = self.change(row["id"], {"expected_version": 0, "merchant": "Edited"}).json()
        self.assertEqual(changed["reporting_amount"], "72.00")
        changed = self.change(row["id"], {"expected_version": 1, "occurred_on": "2026-01-02"}).json()
        self.assertEqual(changed["reporting_amount"], "73.00")

    def test_audit_failure_rolls_back_everything(self):
        with patch.object(service.audit, "insert_audit_event", side_effect=RuntimeError("injected")):
            with self.assertRaises(RuntimeError):
                self.post()
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) AS n FROM transactions")[0]["n"], 0)
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) AS n FROM ingestion_requests")[0]["n"], 0)

    def test_pagination_void_and_cross_household(self):
        identities = [self.post().json()["id"] for _ in range(3)]
        page = self.client.get("/api/v1/transactions?limit=2").json()
        tail = self.client.get("/api/v1/transactions", params={"limit": 2, "cursor": page["next_cursor"]}).json()
        self.assertEqual(len({r["id"] for r in page["items"] + tail["items"]}), 3)
        self.assertEqual(self.client.get("/api/v1/transactions?cursor=bad").status_code, 422)
        self.assertEqual(self.client.get("/api/v1/transactions?from=2026-02-01&to=2026-01-01").status_code, 422)
        self.actor = AuthContext("browser", self.user, uuid4(), "owner")
        self.assertEqual(self.client.get(f"/api/v1/transactions/{identities[0]}").status_code, 404)
        self.assertEqual(self.client.get("/api/v1/transactions").json()["items"], [])

    def test_concurrent_refunds_cannot_exceed_purchase(self):
        purchase = self.post().json()
        def refund(_):
            return self.post({"transaction_type": "refund", "original_amount": "60.00",
                              "refund_of_transaction_id": purchase["id"]}).status_code
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(refund, range(2)))
        self.assertEqual(sorted(results), [201, 409])
        self.assertEqual(repo.refund_total(self.conn, self.hh, purchase["id"]), Decimal("60"))

    def test_review_and_reports_expose_partial_totals(self):
        self.post()
        self.post({"transaction_type": "refund", "original_amount": "30.00", "remarks": "Pre-start purchase"})
        self.post({"original_amount": "10.00", "original_currency": "USD"})
        response = self.client.get("/api/v1/reports/spending?from=2026-01-01&to=2026-01-31")
        self.assertEqual(response.status_code, 200, response.text)
        report = response.json()
        self.assertIsNone(report["net_spending"])
        self.assertEqual(Decimal(report["known_net_spending"]), Decimal("70"))
        self.assertEqual(report["missing_conversion_count"], 1)
        review = self.client.get("/api/v1/review").json()
        self.assertEqual(review["counts"]["transactions"], 3)
        self.assertEqual(len(review["items"]), 3)

    def test_refresh_fills_once_with_audit_and_replay(self):
        row = self.post({"original_currency": "USD", "original_amount": "10.00"}).json()
        with self.conn.cursor() as cur:
            cur.execute("INSERT INTO fx_quotes(from_currency,to_currency,rate_as_of,rate,source) "
                        "VALUES('USD','CNY','2026-01-01',7.2,'fixture')")
        self.conn.commit()
        key = str(uuid4())
        result = self.client.post("/api/v1/reports/refresh-fx", json={}, headers={"Idempotency-Key": key})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json(), {"filled": 1, "pending": 0})
        self.assertEqual(self.client.post("/api/v1/reports/refresh-fx", json={}, headers={"Idempotency-Key": key}).json(), result.json())
        saved = self.client.get(f"/api/v1/transactions/{row['id']}").json()
        self.assertEqual(saved["reporting_amount"], "72.00")
        self.assertEqual(saved["row_version"], 1)
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) AS n FROM audit_events WHERE action='fill_reporting_fx'")[0]["n"], 1)

    def schedule(self, today=date(2026, 1, 31), **overrides):
        body = {"name": "Laptop", "kind": "installment", "amount_per_period": "50.00",
                "currency": "CNY", "period_count": 3, "start_month": "2026-01-01",
                "day_of_month": 31, "merchant": "Laptop shop", "category_id": str(self.category)}
        body.update(overrides)
        with patch("app.services.spending_schedules.local_today", return_value=today):
            preview = self.client.post("/api/v1/spending-schedules/preview", json=body)
            self.assertEqual(preview.status_code, 200, preview.text)
            body["acknowledged_due_through"] = preview.json()["acknowledged_due_through"]
            response = self.client.post("/api/v1/spending-schedules", json=body, headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()

    def catch_up(self, today):
        with patch("app.services.spending_schedules.local_today", return_value=today):
            result = self.client.post("/api/v1/spending-schedules/materialize", headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(result.status_code, 200, result.text)
        return result.json()

    def test_schedule_clamp_due_only_catch_up_and_complete(self):
        schedule = self.schedule()
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) AS n FROM transactions")[0]["n"], 1)
        for _ in range(2):
            self.catch_up(date(2026, 3, 31))
        detail = self.client.get(f"/api/v1/spending-schedules/{schedule['id']}").json()
        self.assertEqual([o["due_on"] for o in detail["occurrences"]], ["2026-01-31", "2026-02-28", "2026-03-31"])
        self.assertEqual(detail["status"], "completed")
        self.assertEqual(repo.rows(self.conn, "SELECT sum(original_amount) AS n FROM transactions")[0]["n"], Decimal("150"))
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) AS n FROM account_snapshots")[0]["n"], 0)

    def test_schedule_pause_skips_missed_dates_and_resume_does_not_backcharge(self):
        schedule = self.schedule(period_count=4)
        identity = schedule["id"]
        def action(name, version, today):
            with patch("app.services.spending_schedules.local_today", return_value=today):
                result = self.client.post(f"/api/v1/spending-schedules/{identity}/{name}",
                    json={"expected_version": version}, headers={"Idempotency-Key": str(uuid4())})
            self.assertEqual(result.status_code, 200, result.text)
            return result.json()
        paused = action("pause", 0, date(2026, 1, 31))
        action("resume", paused["row_version"], date(2026, 3, 1))
        self.catch_up(date(2026, 3, 31))
        detail = self.client.get(f"/api/v1/spending-schedules/{identity}").json()
        self.assertEqual([o["status"] for o in detail["occurrences"]], ["recorded", "skipped", "recorded"])
        cancelled = action("cancel", detail["row_version"], date(2026, 4, 1))
        self.assertEqual(cancelled["status"], "cancelled")
        self.catch_up(date(2026, 5, 1))
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) AS n FROM transactions")[0]["n"], 2)

    def test_schedule_duplicate_link_and_void_never_regenerate(self):
        purchase = self.post({"occurred_on": "2026-01-31", "original_amount": "50.00", "merchant": "Laptop shop"}).json()
        schedule = self.schedule(period_count=1)
        occurrence = self.client.get(f"/api/v1/spending-schedules/{schedule['id']}").json()["occurrences"][0]
        self.assertEqual(occurrence["status"], "needs_confirmation")
        result = self.client.post(f"/api/v1/schedule-occurrences/{occurrence['id']}/resolve",
            json={"expected_version": occurrence["row_version"], "action": "link_existing",
                  "transaction_id": purchase["id"], "expected_transaction_version": 0}, headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) AS n FROM transactions")[0]["n"], 1)
        self.client.post(f"/api/v1/transactions/{purchase['id']}/void",
            json={"expected_version": 1, "delete_reason": "Skipped"}, headers={"Idempotency-Key": str(uuid4())})
        self.catch_up(date(2026, 2, 28))
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) AS n FROM transactions WHERE status='committed'")[0]["n"], 0)

    def test_schedule_concurrent_materialize_once(self):
        self.schedule(today=date(2026, 1, 1))
        with patch("app.services.spending_schedules.local_today", return_value=date(2026, 3, 31)):
            def run(_):
                return self.client.post("/api/v1/spending-schedules/materialize", headers={"Idempotency-Key": str(uuid4())}).status_code
            with ThreadPoolExecutor(2) as pool:
                self.assertEqual(list(pool.map(run, range(2))), [200, 200])
        self.assertEqual(repo.rows(self.conn, "SELECT count(*) AS n FROM transactions")[0]["n"], 3)

    def test_schedule_upfront_conversion_is_atomic(self):
        purchase = self.post().json()
        body = {"name": "Laptop", "kind": "installment", "amount_per_period": "50.00", "currency": "CNY",
                "period_count": 2, "start_month": "2026-01-01", "day_of_month": 31, "merchant": "Laptop shop",
                "category_id": str(self.category), "acknowledged_due_through": "2026-01-31",
                "replaces_transaction_id": purchase["id"], "expected_transaction_version": 0}
        with patch("app.services.spending_schedules.local_today", return_value=date(2026, 1, 31)):
            response = self.client.post("/api/v1/spending-schedules", json=body, headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(response.status_code, 201, response.text)
        self.assertEqual(self.client.get(f"/api/v1/transactions/{purchase['id']}").json()["status"], "voided")
        self.assertEqual(repo.rows(self.conn, "SELECT sum(original_amount) AS n FROM transactions WHERE status='committed'")[0]["n"], Decimal("50"))
