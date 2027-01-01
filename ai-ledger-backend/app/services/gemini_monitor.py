"""Read-only Gemini lifecycle checks. Never submit images, prompts, or account data."""
from datetime import date, datetime, timezone
from html.parser import HTMLParser
import os
import re
from threading import Lock
from time import monotonic
from typing import Literal

import httpx
from pydantic import BaseModel

from app.services.gemini_transport import configured_model

SCHEDULE = "https://aistudio.google.com/docs/deprecations.md"
CATALOG = "https://generativelanguage.googleapis.com/v1beta/models"
MODEL_ID = re.compile(r"gemini-[a-z0-9][a-z0-9.-]{0,89}")
FLASH = re.compile(r"gemini-(\d+)(?:\.(\d+))?-flash(-lite)?")
CheckIssue = Literal[
    "timeout", "network", "permission", "rejected", "rate_limited", "service",
    "invalid_response", "incomplete", "methods_unknown", "unsupported", "not_listed",
]


class ModelReport(BaseModel):
    model: str
    checked_at: datetime
    catalog: Literal["available", "missing", "unverified", "not_configured"]
    lifecycle: Literal["no_date", "scheduled", "date_reached", "review", "unknown"]
    shutdown: date | None = None
    candidate: str | None = None
    basis: Literal["official", "same_tier", "flash"] | None = None
    access: Literal["verified", "denied", "unknown", "not_configured"] = "unknown"
    catalog_issue: CheckIssue | None = None
    schedule_issue: CheckIssue | None = None


class _Tables(HTMLParser):
    """The official Markdown uses embedded HTML tables; ignore all other prose."""
    def __init__(self):
        super().__init__()
        self.rows = []
        self.row = []
        self.cell = None

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.row = []
        elif tag in ("th", "td"):
            self.cell = []

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self.cell is not None:
            self.row.append(" ".join("".join(self.cell).split()))
            self.cell = None
        elif tag == "tr" and len(self.row) == 4:
            self.rows.append(self.row)


def parse_schedule(text):
    parser = _Tables()
    parser.feed(text)
    parser.close()
    entries = {}
    for name, _, shutdown, replacement in parser.rows:
        model = name.strip("\x60 ")  # Markdown inline code
        if not MODEL_ID.fullmatch(model):
            continue
        successor = re.match(r"\x60?(gemini-[a-z0-9.-]+)(?:\x60|\s|$)", replacement)
        if shutdown == "No shutdown date announced":
            state, when = "no_date", None
        else:
            try:
                when = datetime.strptime(shutdown, "%B %d, %Y").date()
                state = "scheduled"
            except ValueError:
                state, when = "review", None
        entries[model] = (state, when, successor[1] if successor else None)
    return entries


def _issue(error: httpx.HTTPError) -> CheckIssue:
    # Keep diagnostics bounded. Never expose remote text, headers or exception details.
    if isinstance(error, httpx.TimeoutException):
        return "timeout"
    if isinstance(error, httpx.HTTPStatusError):
        code = error.response.status_code
        if code in (401, 403):
            return "permission"
        if code == 429:
            return "rate_limited"
        return "rejected" if 400 <= code < 500 else "service"
    return "network"


def _catalog(client, key, report):
    """Only a complete listing can establish absence. Methods are optional per model."""
    available, unsupported, unknown = set(), set(), set()
    unnamed = False
    seen_tokens = set()
    params = {"pageSize": 1000}
    for _ in range(4):
        response = client.get(CATALOG, params=params, headers={"x-goog-api-key": key})
        response.raise_for_status()
        page = response.json()
        if not isinstance(page, dict) or not isinstance(page.get("models"), list):
            raise ValueError
        report.access = "verified"
        for item in page["models"]:
            name = item.get("name") if isinstance(item, dict) else None
            if not isinstance(name, str) or not name.startswith("models/") or not name[7:].strip():
                unnamed = True
                continue
            model = name.removeprefix("models/")
            methods = item.get("supportedGenerationMethods")
            if (not isinstance(methods, list) or not methods
                    or not all(isinstance(m, str) and m.strip() for m in methods)):
                unknown.add(model)
            elif "generateContent" in methods:
                available.add(model)
            else:
                unsupported.add(model)
        token = page.get("nextPageToken")
        if token is None or token == "":
            break
        if not isinstance(token, str) or token in seen_tokens or not token.strip():
            report.catalog_issue = "incomplete"
            return set()
        seen_tokens.add(token)
        params["pageToken"] = token
    else:
        report.catalog_issue = "incomplete"
        return set()

    if report.model in available:
        report.catalog = "available"
    elif report.model in unknown:
        report.catalog_issue = "methods_unknown"
    elif report.model == "unknown" or unnamed or not (available or unsupported):
        report.catalog_issue = "invalid_response"
    else:
        report.catalog = "missing"
        if report.model in unsupported:
            report.catalog_issue = "unsupported"
    return available


def _candidate(current, replacement, entries, available):
    # Stay with stable, versioned Flash models. Listing is not a quality test.
    eligible = {m for m in available if m != current and FLASH.fullmatch(m)
                and m in entries and entries[m][0] == "no_date"}
    if replacement in eligible:
        return replacement, "official"
    if not eligible:
        return None, None
    def rank(name):
        major, minor, _ = FLASH.fullmatch(name).groups()
        return int(major), int(minor or "0")
    peers = {m for m in eligible if m.endswith("-lite") == current.endswith("-lite")}
    return max(peers or eligible, key=rank), "same_tier" if peers else "flash"


def inspect_model(model, key, client, now):
    report = ModelReport(model=model if MODEL_ID.fullmatch(model) else "unknown",
                         checked_at=now, lifecycle="unknown", catalog="unverified")
    if not key:
        report.catalog = "not_configured"
        report.access = "not_configured"
        return report
    entries = {}
    try:
        response = client.get(SCHEDULE)
        response.raise_for_status()
        entries = parse_schedule(response.text)
        if model not in entries:
            report.schedule_issue = "not_listed" if entries else "invalid_response"
    except httpx.HTTPError as exc:
        report.schedule_issue = _issue(exc)
    except ValueError:
        report.schedule_issue = "invalid_response"
    available = set()
    try:
        available = _catalog(client, key, report)
    except httpx.HTTPError as exc:
        report.catalog_issue = _issue(exc)
        if report.catalog_issue == "permission":
            report.access = "denied"
    except ValueError:
        report.catalog_issue = "invalid_response"
    state, when, replacement = entries.get(model, ("unknown", None, None))
    report.lifecycle = "date_reached" if when and when <= now.date() else state
    report.shutdown = when
    if report.catalog == "missing" or report.lifecycle in ("scheduled", "date_reached", "review"):
        report.candidate, report.basis = _candidate(model, replacement, entries, available)
    return report


_lock = Lock()
_cached = None
_expires = 0


def current_report():
    """Process-local single flight. No stored API credentials or model mutations."""
    global _cached, _expires
    model = configured_model().removeprefix("models/")
    with _lock:
        if _cached and _cached.model == model and monotonic() < _expires:
            return _cached
        key = os.environ.get("GEMINI_API_KEY", "").strip()
        with httpx.Client(timeout=3, follow_redirects=False) as client:
            report = inspect_model(model, key, client, datetime.now(timezone.utc))
        incomplete = report.catalog == "unverified" or report.lifecycle == "unknown"
        _cached = report
        _expires = monotonic() + (600 if incomplete else 21600)
        return report
