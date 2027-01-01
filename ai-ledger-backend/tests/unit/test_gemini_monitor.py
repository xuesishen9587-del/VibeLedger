from datetime import datetime, timezone
import os
from unittest import TestCase
from unittest.mock import MagicMock, patch
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

from app.api.deps import get_auth_context, get_db_connection
from app.auth.context import AuthContext
from app.main import create_app
from app.services import gemini_monitor as monitor


CURRENT = "gemini-3.1-flash-lite"
NEXT = "gemini-3.5-flash-lite"
ANOTHER = "gemini-3.8-flash"
NOW = datetime(2026, 12, 19, tzinfo=timezone.utc)


def entry(model, shutdown="No shutdown date announced", replacement=""):
    return f"<tr><td>\n`{model}`\n</td><td>May 7, 2026</td><td>{shutdown}</td><td>{replacement}</td></tr>"


def item(model, method="generateContent"):
    return {"name": "models/" + model, "supportedGenerationMethods": [method]}


def check(page, catalog, *, key="NO_LOG", now=NOW):
    def send(req):
        assert req.method == "GET" and not req.content
        if str(req.url) == monitor.SCHEDULE:
            assert "x-goog-api-key" not in req.headers
            return httpx.Response(200, text=page)
        assert str(req.url).split("?")[0] == monitor.CATALOG
        assert req.headers["x-goog-api-key"] == key
        if isinstance(catalog, int):
            return httpx.Response(catalog, text="NO_LOG")
        return httpx.Response(200, json=catalog[req.url.params.get("pageToken", "start")])
    with httpx.Client(transport=httpx.MockTransport(send)) as client:
        result = monitor.inspect_model(CURRENT, key, client, now)
    assert "NO_LOG" not in result.model_dump_json()
    return result


class MonitorTests(TestCase):
    def test_unrelated_models_with_omitted_methods_do_not_hide_current_model(self):
        others = [{"name": f"models/special-{n}"} for n in range(3)]
        report = check(entry(CURRENT), {"start": {"models": [*others, item(CURRENT)]}})
        self.assertEqual((report.catalog, report.lifecycle), ("available", "no_date"))
        self.assertEqual(report.access, "verified")
        self.assertIsNone(report.catalog_issue)
        self.assertIsNone(report.candidate)

    def test_unknown_methods_are_not_evidence_of_removal_or_a_replacement(self):
        page = entry(CURRENT) + entry(NEXT)
        for methods in (None, [], "generateContent", [None], {"generateContent": True}):
            with self.subTest(methods=methods):
                report = check(page, {"start": {"models": [
                    {"name": "models/" + CURRENT, "supportedGenerationMethods": methods}, item(NEXT)]}})
                self.assertEqual((report.access, report.catalog), ("verified", "unverified"))
                self.assertEqual(report.catalog_issue, "methods_unknown")
                self.assertIsNone(report.candidate)
        result = check(page, {"start": {"models": [item(CURRENT), {"name": "models/" + NEXT}]}})
        self.assertEqual(result.catalog, "available")
        result = check(page, {"start": {"models": [item(NEXT), {}, None]}})
        self.assertEqual((result.catalog, result.catalog_issue), ("unverified", "invalid_response"))

    def test_public_schedule_and_all_catalog_pages_must_agree(self):
        page = entry(CURRENT, "May 7, 2027", f"`{NEXT}`") + entry(NEXT) + entry(ANOTHER)
        catalog = {"start": {"models": [item(ANOTHER)], "nextPageToken": "more"},
                   "more": {"models": [item(CURRENT), item(NEXT)]}}
        result = check(page, catalog)
        self.assertEqual((result.catalog, result.lifecycle), ("available", "scheduled"))
        self.assertEqual((result.candidate, result.basis), (NEXT, "official"))
        self.assertEqual(str(result.shutdown), "2027-05-07")
        self.assertEqual(check(page, catalog, now=NOW.replace(year=2027)).lifecycle, "date_reached")

    def test_missing_or_incompatible_model_and_safe_alternatives(self):
        exclude = ["gemini-4-flash-preview", "gemini-4-flash-image", "gemini-4-flash-latest", "gemini-9-flash"]
        page = entry(CURRENT) + entry(NEXT) + entry(ANOTHER) + "".join(entry(m) for m in exclude[:-1])
        page += entry(exclude[-1], "May 1, 2027")
        catalog = {"start": {"models": [item(CURRENT, "embedContent"), item(NEXT), item(ANOTHER),
                                        *map(item, exclude)]}}
        result = check(page, catalog)
        self.assertEqual(result.catalog_issue, "unsupported")
        self.assertEqual((result.catalog, result.candidate, result.basis), ("missing", NEXT, "same_tier"))
        self.assertEqual(check(page, {"start": {"models": [item(ANOTHER)]}}).basis, "flash")

    def test_normal_and_unconfirmed_states_never_demand_a_switch(self):
        normal = {"start": {"models": [item(CURRENT), item(ANOTHER)]}}
        report = check(entry(CURRENT) + entry(ANOTHER), normal)
        self.assertEqual((report.lifecycle, report.candidate), ("no_date", None))
        self.assertEqual(check("unrecognized table", normal).lifecycle, "unknown")
        self.assertEqual(check(entry(CURRENT, "N/A", "redirected"), normal).lifecycle, "review")
        for catalog in [403, 429, 503, {"start": {}}, {"start": {"models": []}},
                        {"start": {"models": [item(ANOTHER)], "nextPageToken": "start"}}]:
            result = check(entry(CURRENT) + entry(ANOTHER), catalog)
            self.assertEqual((result.catalog, result.candidate), ("unverified", None))
        self.assertEqual(check("", {}, key="").catalog, "not_configured")

    def test_directory_errors_are_safe_and_do_not_mask_the_schedule(self):
        for code, reason in [(400, "rejected"), (401, "permission"), (403, "permission"),
                             (429, "rate_limited"), (503, "service")]:
            result = check(entry(CURRENT, "May 7, 2027"), code)
            self.assertEqual(result.access, "denied" if code in (401, 403) else "unknown")
            self.assertEqual((result.catalog, result.catalog_issue), ("unverified", reason))
            self.assertEqual(result.lifecycle, "scheduled")
            self.assertIsNone(result.schedule_issue)
        for page in [None, [], {}, {"models": None}, {"models": []}, {"models": [{}]}]:
            self.assertEqual(check(entry(CURRENT), {"start": page}).catalog_issue, "invalid_response")
        self.assertEqual(check("", {}, key="").access, "not_configured")

    def test_schedule_issues_and_transport_failures_are_independent(self):
        catalog = {"start": {"models": [item(CURRENT)]}}
        self.assertEqual(check("broken", catalog).schedule_issue, "invalid_response")
        self.assertEqual(check(entry(NEXT), catalog).schedule_issue, "not_listed")
        def failing(req):
            if str(req.url) == monitor.SCHEDULE:
                raise httpx.ReadTimeout("private diagnostic")
            raise httpx.ConnectError("private diagnostic")
        with httpx.Client(transport=httpx.MockTransport(failing)) as client:
            report = monitor.inspect_model(CURRENT, "private key", client, NOW)
        self.assertEqual((report.catalog_issue, report.schedule_issue), ("network", "timeout"))
        self.assertNotIn("private", report.model_dump_json())
        def denied(req):
            if str(req.url) == monitor.SCHEDULE:
                return httpx.Response(403)
            return httpx.Response(200, json=catalog["start"])
        with httpx.Client(transport=httpx.MockTransport(denied)) as client:
            report = monitor.inspect_model(CURRENT, "private key", client, NOW)
        self.assertEqual((report.access, report.catalog, report.schedule_issue),
                         ("verified", "available", "permission"))

    def test_partial_or_looping_catalog_cannot_claim_a_model_has_gone(self):
        for token in ("more", True, [], " "):
            part = {"models": [item(NEXT)], "nextPageToken": token}
            result = check(entry(CURRENT), {"start": part, "more": part})
            self.assertEqual((result.access, result.catalog, result.catalog_issue),
                             ("verified", "unverified", "incomplete"))
            self.assertIsNone(result.candidate)

    def test_unverified_report_is_rechecked_after_ten_minutes(self):
        results = [check(entry(CURRENT), 429),
                   check(entry(CURRENT), {"start": {"models": [item(CURRENT)]}})]
        with patch.object(monitor, "_cached", None), patch.object(monitor, "_expires", 0), \
                patch.object(monitor, "monotonic", side_effect=[0, 599, 600, 600]), \
                patch.dict(os.environ, GEMINI_MODEL=CURRENT, GEMINI_API_KEY="test"), \
                patch.object(monitor, "inspect_model") as inspect:
            inspect.side_effect = results
            self.assertEqual(monitor.current_report().catalog_issue, "rate_limited")
            self.assertEqual(monitor.current_report().catalog_issue, "rate_limited")
            self.assertEqual(monitor.current_report().catalog, "available")
            self.assertEqual(inspect.call_count, 2)

    def test_cache_expires_and_is_invalidated_by_model_change(self):
        result = check(entry(CURRENT), {"start": {"models": [item(CURRENT)]}})
        with patch.object(monitor, "_cached", None), patch.object(monitor, "_expires", 0), \
                patch.object(monitor, "monotonic", side_effect=[0, 1, 22000, 22000, 23000]), \
                patch.dict(os.environ, GEMINI_MODEL=CURRENT, GEMINI_API_KEY="test"), \
                patch.object(monitor, "inspect_model") as inspect:
            inspect.return_value = result
            monitor.current_report()
            monitor.current_report()
            self.assertEqual(inspect.call_count, 1)
            monitor.current_report()
            self.assertEqual(inspect.call_count, 2)
            os.environ["GEMINI_MODEL"] = NEXT
            monitor.current_report()
            self.assertEqual(inspect.call_count, 3)

    def test_browser_only_and_auth_connection_released_before_io(self):
        app = create_app()
        conn = MagicMock()
        app.dependency_overrides[get_db_connection] = lambda: conn
        client = TestClient(app)
        path = "/api/v1/gemini/status"
        with patch("app.api.routes.gemini_monitor.current_report") as read:
            self.assertEqual(client.get(path).status_code, 401)
            app.dependency_overrides[get_auth_context] = lambda: AuthContext("device", uuid4(), uuid4(), "owner")
            self.assertEqual(client.get(path).status_code, 403)
            read.assert_not_called()
            app.dependency_overrides[get_auth_context] = lambda: AuthContext("browser", uuid4(), uuid4(), "member")
            def checked():
                conn.close.assert_called_once()
                return check(entry(CURRENT), {"start": {"models": [item(CURRENT)]}})
            read.side_effect = checked
            response = client.get(path)
            self.assertEqual(response.status_code, 200)
            self.assertIn("no-store", response.headers["cache-control"])
            self.assertEqual(response.json()["model"], CURRENT)
            self.assertEqual(client.post(path, json={"model": NEXT}).status_code, 405)
