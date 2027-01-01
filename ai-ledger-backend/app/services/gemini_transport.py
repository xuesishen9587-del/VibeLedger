"""Retry the inference call only. Never replay a ledger command or parse failure."""
import os
import random
import time
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

import httpx

from app.services import gemini_diagnostics


def configured_model():
    return os.environ.get("GEMINI_MODEL", "").strip() or "gemini-3.5-flash-lite"


def _transient(exc):
    return (getattr(exc, "code", None) in (408, 429, 500, 502, 503, 504)
            or isinstance(exc, (TimeoutError, httpx.TimeoutException, httpx.NetworkError)))


def _retry_after(exc):
    response = getattr(exc, "response", None)
    value = (getattr(response, "headers", None) or {}).get("Retry-After")
    if not isinstance(value, str):
        return 0
    try:
        if value.strip().isascii() and value.strip().isdigit():
            return int(value)
        return max(0, (parsedate_to_datetime(value) - datetime.now(timezone.utc)).total_seconds())
    except (ValueError, TypeError, OverflowError):
        return 0


def generate_expense_content(api_key, operation, *, contents, config):
    from google import genai
    from google.genai import types

    model = configured_model()
    end = gemini_diagnostics.deadline()
    if end is None:
        end = time.monotonic() + 42
    for attempt in range(1, 4):
        remaining = end - time.monotonic()
        if remaining < 1:
            raise TimeoutError()
        options = types.HttpOptions(timeout=int(min(remaining, 40) * 1000),
                                    retry_options=types.HttpRetryOptions(attempts=1))
        client = genai.Client(api_key=api_key, http_options=options)
        try:
            response = client.models.generate_content(model=model, contents=contents, config=config)
        except Exception as exc:
            if attempt == 3 or not _transient(exc):
                raise
            delay = max(2 ** (attempt - 1) + random.uniform(0, .5), _retry_after(exc))
            if delay >= end - time.monotonic() - 1:
                raise
            gemini_diagnostics.log_retry(operation, attempt + 1, int(delay * 1000), exc)
        else:
            if time.monotonic() >= end:
                raise TimeoutError()
            return response
        finally:
            client.close()
        time.sleep(delay)
        if not gemini_diagnostics.retry_allowed():
            raise InferenceStopped()


class InferenceStopped(Exception):
    """The receipt was cancelled or the draft was changed during backoff."""
