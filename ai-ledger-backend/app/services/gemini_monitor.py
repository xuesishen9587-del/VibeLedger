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


class ModelReport(BaseModel):
    model: str
    checked_at: datetime
    catalog: Literal["available", "missing", "unverified", "not_configured"]
    lifecycle: Literal["no_date", "scheduled", "date_reached", "review", "unknown"]
    shutdown: date | None = None
    candidate: str | None = None
    basis: Literal["official", "same_tier", "flash"] | None = None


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


def _catalog(client, key):
    available = set()
    params = {"pageSize": 1000}
    # An incomplete listing must never be reported as a model disappearing.
    for _ in range(4):
        response = client.get(CATALOG, params=params, headers={"x-goog-api-key": key})
        response.raise_for_status()
        page = response.json()
        for item in page["models"]:
            if "generateContent" in item["supportedGenerationMethods"]:
                available.add(item["name"].removeprefix("models/"))
        token = page.get("nextPageToken")
        if not token:
            return available or None
        params["pageToken"] = token
    return None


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
        return report
    try:
        response = client.get(SCHEDULE)
        response.raise_for_status()
        entries = parse_schedule(response.text)
    except (httpx.HTTPError, ValueError):
        entries = {}
    try:
        available = _catalog(client, key)
    except (httpx.HTTPError, ValueError, TypeError, KeyError, AttributeError):
        available = None
    if available is not None and report.model != "unknown":
        report.catalog = "available" if model in available else "missing"
    state, when, replacement = entries.get(model, ("unknown", None, None))
    report.lifecycle = "date_reached" if when and when <= now.date() else state
    report.shutdown = when
    if report.catalog == "missing" or report.lifecycle in ("scheduled", "date_reached", "review"):
        report.candidate, report.basis = _candidate(model, replacement, entries, available or set())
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
