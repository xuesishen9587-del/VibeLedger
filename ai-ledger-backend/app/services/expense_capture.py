"""Simplified expense capture: short durable reservations, external extraction, atomic finalize."""
import hashlib
import json
import logging
import math
import time
from copy import deepcopy
import psycopg2
from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo
from fastapi import HTTPException
from app.services.gemini_diagnostics import request_context, log_failure
from app.services.gemini_transport import InferenceStopped
from app.domain.transactions import GeminiDependencyError
from app.domain.capture_images import decode_image
from app.domain.capture_edits import ReviseRequestPayload
from app.domain import expense_matching as hints
from app.domain import expense_learning as learning
from app.repositories import expense_learning as history
from app.domain.expense_content import content_fields, extracted_content
from pydantic import ValidationError
from app.domain.spending import fail, money, business_date, money_text
from app.repositories import spending as repo, simplified_schema as schema
from app.services import capture_receipts as receipts, spending_service as spending
from app.services.durable_commands import compute_command_hash
from app.services.spending_reports import prime_quote
from app.services import expense_review


def references(conn, household_id, *, uploader_user_id=None, include_income=False):
    accounts = schema.list_accounts(conn, household_id, status="active")
    aliases = repo.rows(conn, "SELECT account_id,alias_text FROM account_aliases WHERE household_id=%s AND status='active'", (household_id,))
    for account in accounts:
        account["aliases"] = [a["alias_text"] for a in aliases if a["account_id"] == account["id"]]
    if uploader_user_id is not None:
        members = schema.list_household_members(conn, household_id)
        names = {str(m["user_id"]): m["display_name"] for m in members}
        for account in accounts:
            owner = account.get("owner_user_id")
            account["owner_name"] = names.get(str(owner)) if owner else None
            account["ownership"] = ("unassigned" if not owner else
                "uploader" if str(owner) == str(uploader_user_id) else "other_member")
    return accounts, schema.list_categories(conn, household_id,
        category_type=None if include_income else "expense", status="active")


def categories_for(categories, intent):
    kind = "income" if intent == "cash_income" else "expense"
    return [c for c in categories if c.get("category_type", "expense") == kind]


def match(value, records):
    if not value:
        return None
    normalized = str(value).strip().casefold()
    matches = [r for r in records if normalized in [str(r["id"]).casefold(), r["name"].casefold(),
                                                    *(a.casefold() for a in r.get("aliases", []))]]
    return matches[0] if len(matches) == 1 else None


def match_account(value, accounts, uploader_user_id=None, candidates=None):
    """Evidence first; ownership breaks a tie only among compatible accounts."""
    normalized = str(value).strip().casefold() if value else None
    # A generic visible label can be one account's name and another's alias.
    evidence = [a for a in accounts if normalized and normalized in
                (str(a["id"]).casefold(), a["name"].casefold(),
                 *(alias.casefold() for alias in a.get("aliases", [])))]
    if not evidence:
        # Candidate names and ownership alone do not establish screenshot evidence.
        return None
    if candidates is None:
        matches = evidence
    else:
        # Gemini lists canonical names supported by the screenshot, not an owner default.
        matches = []
        for name in candidates:
            found = [a for a in accounts if str(name).strip().casefold() in
                     (str(a["id"]).casefold(), a["name"].casefold())]
            if len(found) != 1:
                return None
            if found[0] not in matches:
                matches.append(found[0])
        if len(evidence) > 1 and any(a not in matches for a in evidence):
            # A truncated candidate list cannot make a known shared label unique.
            return None
        if evidence:
            matches = [a for a in matches if a in evidence]
    if len(matches) == 1:
        return matches[0]
    if uploader_user_id is not None:
        owned = [a for a in matches if a.get("owner_user_id") is not None
                 and str(a["owner_user_id"]) == str(uploader_user_id)]
        if len(owned) == 1:
            return owned[0]
    return None


def confidence(draft, name):
    if name in draft.get("user_fields", []):
        return True
    value = draft.get("field_confidence", {}).get(name)
    return isinstance(value, (float, int)) and math.isfinite(value) and .85 <= value <= 1


def match_account_evidence(evidence, accounts, uploader_user_id=None):
    return _payment_decision(evidence, accounts, uploader_user_id)[:2]


def _payment_decision(evidence, accounts, uploader_user_id):
    local = hints.payment_evidence(evidence, accounts)
    if local is not None:
        score = "distinctive_confidence" if evidence.get("distinctive_kind") else "label_confidence"
        return local.record, evidence.get(score) if local.record else 0, local.conflict
    account, confidence = _literal_evidence(evidence, accounts, uploader_user_id)
    return account, confidence, False


def _literal_evidence(evidence, accounts, uploader_user_id=None):
    """Resolve visible labels locally; only explicit identifying evidence can narrow them."""
    def reliable(value):
        return type(value) in (int, float) and math.isfinite(value) and .85 <= value <= 1

    def normalize(value):
        return (value or "").strip().casefold()

    label = evidence.get("visible_label")
    label_confidence = evidence.get("label_confidence")
    kind = evidence.get("distinctive_kind")
    text = evidence.get("distinctive_text")
    name = evidence.get("matched_account_name")
    distinctive_confidence = evidence.get("distinctive_confidence")
    if kind is not None or normalize(text) or normalize(name):
        # Possible distinguishing evidence must not silently fall back to the uploader
        # when it is incomplete, uncertain, contradictory or names an unknown account.
        if (kind not in ("account_name", "card_suffix", "holder_name") or not normalize(text)
                or not normalize(name) or not reliable(distinctive_confidence)):
            return None, 0
        matches = [a for a in accounts if normalize(a["name"]) == normalize(name)]
        if len(matches) != 1:
            return None, 0
        account = matches[0]
        # A generic alias masquerading as distinctive evidence must not pick one owner.
        text_matches = [a for a in accounts if normalize(text) in
                        (normalize(a["name"]), *(normalize(v) for v in a.get("aliases", [])))]
        if text_matches and (len(text_matches) != 1 or account not in text_matches):
            return None, 0
        if kind == "account_name" and not text_matches:
            return None, 0
        label_matches = [a for a in accounts if normalize(label) and normalize(label) in
                         (normalize(a["name"]), *(normalize(v) for v in a.get("aliases", [])))]
        if label_matches and account not in label_matches:
            return None, 0
        if kind == "holder_name":
            holder_matches = [a for a in accounts if normalize(a.get("owner_name")) == normalize(text)]
            if holder_matches:
                if label_matches:
                    holder_matches = [a for a in holder_matches if a in label_matches]
                if len(holder_matches) != 1 or account not in holder_matches:
                    return None, 0
        return account, distinctive_confidence
    if not reliable(label_confidence):
        return None, 0
    # All configured matches participate. AI candidate omissions or a guessed canonical
    # name cannot override the literal label or hide a second uploader-owned account.
    return match_account(label, accounts, uploader_user_id), label_confidence


def initial_draft(result, captured_at, household, accounts, categories, uploader_user_id=None, *, note=None):
    data = result.model_dump(mode="json", exclude={"raw_response"})
    categories = categories_for(categories, data["intent"])
    field_confidence = dict(data.get("field_confidence") or {})
    conflicts = set()
    if data.get("account_evidence") is not None:
        account, field_confidence["account"], conflict = _payment_decision(
            data["account_evidence"], accounts, uploader_user_id)
        if conflict:
            conflicts.add("account")
    else:
        account = match_account(data.get("from_account"), accounts, uploader_user_id, data.get("account_candidates"))
    category = match(data.get("category"), categories)
    content = extracted_content(data, note=note)
    payment = hints.payment(note, accounts)
    resolve = hints.income_purpose if data["intent"] == "cash_income" else hints.purpose
    purpose = resolve(note, categories, content=content["expense_content"], merchant=data.get("merchant"))
    if hints.direction_conflict(data["intent"], note, content["expense_content"], data.get("merchant")):
        conflicts.add("intent")
    if (payment.conflict or hints.contradicts_payment(payment.record, data.get("account_evidence"))
            or (payment.record and account and account != payment.record and field_confidence.get("account", 0) >= .85)):
        conflicts.add("account")
    if payment.record:
        account, field_confidence["account"] = payment.record, 1
    if purpose.conflict:
        conflicts.add("category")
    elif purpose.record:
        category, field_confidence["category"] = purpose.record, 1
    observed_date = data.get("occurred_on")
    date_source = "receipt"
    if not observed_date and data.get("date_evidence") == "current_payment":
        observed_date = captured_at.astimezone(ZoneInfo(household["timezone"])).date().isoformat()
        date_source = "capture_date"
    conflicts.update(hints.financial_conflicts(note, {**data, "occurred_on": observed_date}))
    return {**content, **({"capture_conflicts": sorted(conflicts)} if conflicts else {}),
        "occurred_on": observed_date, "merchant": (data.get("merchant") or "")[:240] or None,
        "original_amount": data.get("original_amount"), "original_currency": data.get("original_currency"),
        "from_account": {"id": str(account["id"]), "name": account["name"]} if account else None,
        "category": {"id": str(category["id"]), "name": category["name"]} if category else None,
        "payment_mode": data.get("payment_mode"), "total_periods": data.get("total_periods"),
        "remarks": (note or "").strip() or None, "intent": data.get("intent", "unknown"), "date_source": date_source,
        "date_evidence": data.get("date_evidence", "uncertain"), "field_confidence": {
            k: v for k, v in field_confidence.items()
            if k in ("amount", "currency", "date", "account", "category", "intent", "total_periods")
            and isinstance(v, (float, int)) and math.isfinite(v) and 0 <= v <= 1},
        "user_fields": [], "duplicate_ids": [], "action": None}


def validate_draft(conn, actor, draft, request_row, *, confirming=False):
    draft = json.loads(json.dumps(draft, default=str))
    draft.pop("review_in_web", None)  # Presentation state is recomputed from current references.
    accounts, categories = references(conn, actor.household_id, include_income=True)
    intent = draft.get("intent")
    income = intent == "cash_income"
    incoming = income or intent == "refund"
    categories = categories_for(categories, intent)
    if incoming:
        # A correction can change direction. Never carry installment bindings,
        # spending predictions or their feedback across to incoming money.
        for key in ("action", "total_periods", "schedule_id", "period_no", "expected_schedule_version",
                    "learned", "learning_hints", "_payment_key"):
            draft.pop(key, None)
        draft["payment_mode"] = None
    fallback = next((c for c in categories if c["is_fallback"]), None)
    if not fallback and not income:
        fail("CATEGORY_CONFIGURATION", "An active Other category is required.", 409)
    warnings, blocked, confirmation_blocked = [], False, False
    def warning(code, message, blocking=True, *, confirmation_blocking=True):
        nonlocal blocked, confirmation_blocked
        warnings.append({"code": code, "message": message})
        blocked |= blocking
        confirmation_blocked |= confirmation_blocking
    if "intent" in draft.get("capture_conflicts", []):
        warning("CAPTURE_CONFLICT_INTENT", "Review the direction and source of the payment.")
    if not confirming:
        for field in draft.get("capture_conflicts", []):
            if field == "intent":
                continue
            warning("CAPTURE_CONFLICT_" + field.upper(), "Check conflicting capture details.",
                    confirmation_blocking=False)
    if intent not in ("expense", "cash_income", "refund"):
        warning("EXPENSE_INTENT_UNCERTAIN", "Confirm that this is an expense by correcting its intent.")
    elif not confirming and not confidence(draft, "intent"):
        warning("EXPENSE_INTENT_UNCERTAIN", "Review whether this is an expense.", confirmation_blocking=False)
    household = schema.get_household(conn, actor.household_id)
    for name, key, validator in (("amount", "original_amount", lambda: money(draft.get("original_amount"), draft.get("original_currency"))),
                                  ("date", "occurred_on", lambda: business_date(draft.get("occurred_on"), household))):
        try:
            validator()
        except HTTPException:
            warning("INVALID_" + name.upper(), "Correct the expense " + name + ".")
        else:
            if not confirming and not confidence(draft, name):
                warning("UNCERTAIN_" + name.upper(), "Review the expense " + name + ".", confirmation_blocking=False)
    if not confirming and not confidence(draft, "currency"):
        warning("UNCERTAIN_CURRENCY", "Review the original currency.", confirmation_blocking=False)
    account = match((draft.get("from_account") or {}).get("id"), accounts)
    if not confidence(draft, "account"):
        account = None
    category = match((draft.get("category") or {}).get("id"), categories)
    uncertain = not category or not confidence(draft, "category")
    if uncertain:
        category = fallback
        if not category:
            warning("INCOME_CATEGORY_REQUIRED", "Choose an active income category.")
        else:
            warning("CATEGORY_UNCERTAIN", "Saved under Other; correct the category later.", False, confirmation_blocking=False)
    if not account:
        warning("MISSING_ACCOUNT", "Payment account unknown; correct it later.", False, confirmation_blocking=False)
    draft["from_account"] = {"id": str(account["id"]), "name": account["name"]} if account else None
    draft["category"] = {"id": str(category["id"]), "name": category["name"]} if category else None
    draft["category_uncertain"] = uncertain
    if not account:
        draft.get("learned", {}).pop("account", None)
    if uncertain:
        draft.get("learned", {}).pop("category", None)
    if intent == "refund" and not (draft.get("remarks") or "").strip():
        warning("REFUND_NOTE_REQUIRED", "Describe the original purchase before recording a refund.")
    if not incoming and draft.get("payment_mode") not in ("one_off", "installment"):
        warning("PAYMENT_MODE_REQUIRED", "Choose one-off or installment spending.")
    if draft.get("payment_mode") == "installment" and draft.get("action") not in ("record_full_purchase", "use_schedule_period"):
        warning("INSTALLMENT_ACTION_REQUIRED", "Create a schedule in Dashboard, select a due period, or explicitly record the full purchase.")
    fields = {"transaction_type": intent if incoming else "expense", "occurred_on": draft.get("occurred_on"),
        "original_amount": draft.get("original_amount"), "original_currency": draft.get("original_currency"),
        "category_id": str(category["id"]) if category else None, "account_id": str(account["id"]) if account else None,
        "expense_content": draft.get("expense_content"), "expense_content_source": draft.get("expense_content_source"),
        "merchant": draft.get("merchant"), "merchant_normalized": " ".join(draft["merchant"].casefold().split()) if draft.get("merchant") else None,
        "remarks": draft.get("remarks"), "payment_mode": draft.get("payment_mode")}
    # Only valid facts can participate in a duplicate lookup.
    try:
        money(fields["original_amount"], fields["original_currency"])
        business_date(fields["occurred_on"], household)
        candidates = repo.duplicate_candidates(conn, actor.household_id, fields)
    except HTTPException:
        candidates = []
    if request_row.get("image_sha256"):
        candidates += repo.rows(conn, "SELECT t.id FROM transactions t JOIN ingestion_requests r "
            "ON r.id=t.source_request_id AND r.household_id=t.household_id WHERE t.household_id=%s "
            "AND t.status='committed' AND r.image_sha256=%s", (actor.household_id, request_row["image_sha256"]))
    ids = sorted({str(c["id"]) for c in candidates})
    if ids:
        warning("POSSIBLE_DUPLICATE", "Review matching expenses. Confirming records a separate purchase.",
                not confirming or bool(set(ids) - set(draft.get("duplicate_ids", []))), confirmation_blocking=False)
    draft["duplicate_ids"], draft["warnings"] = ids, warnings
    draft["confirmation_ready"] = not confirmation_blocked
    if draft["confirmation_ready"] and draft.get("action") == "use_schedule_period":
        from app.services.spending_schedules import validate_capture_period
        try:
            validate_capture_period(conn, actor, draft, fields)
        except HTTPException:
            draft["confirmation_ready"] = False
            draft["review_in_web"] = True
    return draft, fields, blocked


def pending_response(conn, actor, row, *, recovery=False):
    """Refresh expense presentation on reads/replays, without editing or acknowledging it."""
    if row["status"] == "needs_confirmation" and row["request_kind"] == "expense":
        try:
            draft, _, _ = validate_draft(conn, actor, row["draft_payload"], row)
        except HTTPException:
            draft = {**row["draft_payload"], "confirmation_ready": False, "review_in_web": True}
        # New duplicates must first be persisted by confirm/revise and reviewed at that version.
        if set(draft.get("duplicate_ids", [])) - set(row["draft_payload"].get("duplicate_ids", [])):
            draft["confirmation_ready"] = False
            draft["review_in_web"] = True
        row = {**row, "draft_payload": draft}
    return receipts.response(row, recovery=recovery)


def finalize(conn, actor, row, proposed, confirming=False, *, review_only=False):
    draft, fields, blocked = validate_draft(conn, actor, proposed, row, confirming=confirming)
    if blocked or review_only or (not confirming and fields["transaction_type"] != "expense"):
        draft.setdefault("_before_review", learning.selected(draft))
        return receipts.response(receipts.draft(conn, actor, row, draft))
    if draft.get("action") == "use_schedule_period":
        from app.services.spending_schedules import bind_capture_period
        transaction = bind_capture_period(conn, actor, row["id"], draft, fields)
    else:
        transaction = spending.create_record(conn, actor, row["id"], fields, source="shortcut",
            date_source=draft["date_source"], category_uncertain=draft["category_uncertain"],
            capture_feedback=learning.feedback(draft) if fields["transaction_type"] == "expense" else None)
    saved = spending.serialize(transaction)
    # A selected schedule period can already exist. Summarize the actual record,
    # including its references/remarks, rather than the attempted draft values.
    display = {**draft, **{key: saved.get(key) for key in (
        "original_amount", "original_currency", "merchant", "expense_content", "expense_content_source", "occurred_on", "remarks", "payment_mode")}}
    for key, field, getter in (("category_id", "category", schema.get_category),
                               ("account_id", "from_account", schema.get_account)):
        identity = saved.get(key)
        if str(identity) != str((draft.get(field) or {}).get("id")):
            reference = getter(conn, actor.household_id, identity) if identity else None
            display[field] = {"name": reference["name"]} if reference else None
    message = expense_review.summary(display, saved=True)
    result = {"status": "committed", "request_id": str(row["id"]), "transaction_id": saved["id"],
        "payment_mode": transaction["payment_mode"], "display_summary": message,
        "transaction_type": transaction["transaction_type"],
        "row_version": saved["row_version"], "original_amount": saved["original_amount"],
        "original_currency": saved["original_currency"], "warnings": draft["warnings"], **expense_review.terminal_fields()}
    if saved["reporting_amount"] is None:
        result["warnings"].append({"code": "REPORTING_FX_UNAVAILABLE", "message": "Original amount saved; reporting conversion is pending."})
        result["display_summary"] += "\n原币已保存，报表汇率换算待补充。"
    return receipts.response(receipts.terminal(conn, actor, row, "committed", result))


def dependency_failure(factory, actor, identity):
    with receipts.session(factory) as conn:
        current = receipts.get(conn, actor, identity, lock=True)
        if current["status"] != "processing":
            return receipts.response(current)
        code = "CAPTURE_DEPENDENCY_UNAVAILABLE"
        # The existing V2 Shortcut branches on status. iOS can interrupt on non-2xx.
        # Only a durable terminal receipt may signal cleanup of the pending key.
        shortcut = current["client_version"] == "expense-shortcut-v2-review"
        result = {"status": "failed", "request_id": str(identity), "failure_code": code,
            "display_summary": receipts.FAILED_EXPENSE, **expense_review.terminal_fields(),
            "error": {"code": code, "message": "Recognition failed. No expense was saved.",
                      "retryable": False, "details": {"request_id": str(identity)}}}
        return receipts.response(receipts.terminal(conn, actor, current, "failed", result, 200 if shortcut else 503, code))


def _retry_guard(factory, actor, original):
    # Recheck after the delay, then release the connection before any network I/O.
    def allowed():
        with receipts.session(factory) as conn:
            receipts.authorize(conn, actor)
            current = receipts.get(conn, actor, original["id"])
            return (current["status"] == original["status"]
                    and current["row_version"] == original["row_version"])
    return allowed


def _learned_proposal(conn, actor, proposed, accounts, categories, digest, evidence):
    # Optional history lookup only. Keep authorization, validation and all writes
    # outside this recovery boundary. A failed query must not poison the transaction.
    with conn.cursor() as cur:
        cur.execute("SAVEPOINT expense_feedback")
        try:
            candidate = deepcopy(proposed)
            payment = learning.payment_key(actor.household_id, evidence)
            if payment:
                candidate["_payment_key"] = payment
            learning.apply(candidate, history.corrections(conn, actor.household_id),
                           accounts, categories, actor.user_id, digest, evidence)
        except (psycopg2.Error, KeyError, ValueError, TypeError, AttributeError) as exc:
            cur.execute("ROLLBACK TO SAVEPOINT expense_feedback")
            logging.getLogger("app.expense_learning").warning("history_unavailable type=%s", type(exc).__name__)
            candidate = proposed
        cur.execute("RELEASE SAVEPOINT expense_feedback")
    return candidate


def process(factory, actor, payload, model, fx_provider=None, *, review_only=False):
    started = time.monotonic()
    raw, mime = decode_image(payload["image"])
    captured_at = payload["captured_at"]
    if captured_at > datetime.now(timezone.utc):
        fail("INVALID_CAPTURE_DATE", "Capture timestamp cannot be in the future.")
    digest = hashlib.sha256(raw).hexdigest()
    operation = "POST /api/v1/expenses/preview" if review_only else "POST /api/v1/expenses"
    request_hash = compute_command_hash(operation, {"image_sha256": digest, "mime_type": mime,
        "captured_at": captured_at.astimezone(timezone.utc).isoformat(), "client_version": payload.get("client_version"), "note": payload.get("note")})
    with receipts.session(factory) as conn:
        row, inserted = receipts.reserve(conn, actor, payload["idempotency_key"], request_hash, digest,
                                         captured_at, payload.get("client_version"), operation=operation)
        if not inserted:
            return pending_response(conn, actor, row)
        accounts, categories = references(conn, actor.household_id, uploader_user_id=actor.user_id,
                                          include_income=True)
        household = schema.get_household(conn, actor.household_id)
    try:
        # No database connection during inference/backoff. Reserve time for FX and finalization.
        with request_context(row["id"], deadline=started + 42, retry_guard=_retry_guard(factory, actor, row)):
            result = model.extract_expense(raw, mime, payload.get("note"), accounts, categories, captured_at=captured_at)
        proposed = initial_draft(result, captured_at, household, accounts, categories, actor.user_id, note=payload.get("note"))
        # A library upload can be months old. Neither upload time nor file modification
        # time is evidence of the purchase date, even for a "just paid" screen.
        if (review_only or proposed["intent"] in ("cash_income", "refund")) and proposed["date_evidence"] != "visible":
            proposed.update(occurred_on=None, date_source="receipt", date_evidence="uncertain")
        if time.monotonic() - started >= 45:
            with request_context(row["id"]):
                log_failure("expense_extract", "capture_deadline", TimeoutError())
            return dependency_failure(factory, actor, row["id"])
    except InferenceStopped:
        with receipts.session(factory) as conn:
            return receipts.response(receipts.get(conn, actor, row["id"]))
    except Exception as exc:
        if not isinstance(exc, GeminiDependencyError):
            with request_context(row["id"]):
                log_failure("expense_extract", "domain_validation", exc)
        return dependency_failure(factory, actor, row["id"])
    finally:
        raw = None
    if fx_provider and proposed.get("original_currency") and proposed.get("original_amount"):
        with receipts.session(factory) as conn:
            prime_quote(conn, actor.household_id, proposed, fx_provider)
    if time.monotonic() - started >= 45:
        with request_context(row["id"]):
            log_failure("expense_extract", "capture_deadline", TimeoutError())
        return dependency_failure(factory, actor, row["id"])
    with receipts.session(factory) as conn:
        current = receipts.get(conn, actor, row["id"], lock=True)
        if current["status"] != "processing":
            return receipts.response(current)
        schema.acquire_household_finance_lock(conn, actor.household_id)
        receipts.authorize(conn, actor)
        if proposed["intent"] in ("transfer", "repayment", "failed") and confidence(proposed, "intent"):
            return receipts.response(receipts.rejected(conn, actor, current, "已识别为转账、还款或失败交易，本次未入账。"))
        if proposed["intent"] == "refund" and not review_only and confidence(proposed, "intent"):
            return receipts.response(receipts.rejected(conn, actor, current, "已识别为退款，本次未入账。请在网页记录退款，抵减原消费。"))
        if proposed["intent"] == "expense":
            proposed = _learned_proposal(conn, actor, proposed, accounts, categories_for(categories, "expense"), digest, result.account_evidence)
        return finalize(conn, actor, current, proposed, review_only=review_only)


def confirm(factory, actor, identity, expected_version=None, fx_provider=None):
    with receipts.session(factory) as conn:
        row = receipts.get(conn, actor, identity)
        if row["status"] in receipts.TERMINAL:
            return receipts.response(row)
        receipts.version(row, actor, expected_version)
        if row["status"] != "needs_confirmation" or row["request_kind"] != "expense":
            fail("INVALID_REQUEST_STATE", "An expense draft is required.", 409)
        observed_version = row["row_version"]
        if fx_provider:
            prime_quote(conn, actor.household_id, row["draft_payload"], fx_provider)
    with receipts.session(factory) as conn:
        row = receipts.get(conn, actor, identity, lock=True)
        if row["status"] in receipts.TERMINAL:
            return receipts.response(row)
        receipts.version(row, actor, observed_version)
        schema.acquire_household_finance_lock(conn, actor.household_id)
        receipts.authorize(conn, actor)
        return finalize(conn, actor, row, row["draft_payload"], confirming=True)


def revise(factory, actor, identity, changes, model=None):
    expected = changes.get("expected_version")
    note = changes.get("correction_note")
    with receipts.session(factory) as conn:
        row = receipts.get(conn, actor, identity)
        if row["status"] != "needs_confirmation" or row["request_kind"] != "expense":
            fail("INVALID_REQUEST_STATE", "An expense draft is required.", 409)
        if actor.is_browser or expected is not None:
            receipts.version(row, actor, expected)
        observed_version = row["row_version"]
        accounts, categories = references(conn, actor.household_id, include_income=True)
    patch = {k: v for k, v in changes.items() if k not in ("expected_version", "correction_note")}
    revised_conflicts = set()
    if note:
        if patch:
            fail("INVALID_REQUEST", "Use structured edits or a correction note, not both.")
        try:
            with request_context(row["id"], retry_guard=_retry_guard(factory, actor, row)):
                result = model.revise_expense_draft(learning.model_draft(row["draft_payload"]), note, accounts, categories)
            patch = result.model_dump(mode="json", exclude_none=True, exclude={"raw_response"})
        except InferenceStopped:
            fail("DRAFT_CHANGED", "The draft changed. Reload it.", 409)
        except Exception as exc:
            if not isinstance(exc, GeminiDependencyError):
                with request_context(row["id"]):
                    log_failure("expense_revise", "domain_validation", exc)
            fail("CAPTURE_DEPENDENCY_UNAVAILABLE", "Draft revision unavailable; the saved draft is unchanged.", 503)
        evidence = patch.pop("expense_content_evidence", None)
        if "expense_content" in patch:
            content = extracted_content({"expense_content": patch.pop("expense_content"),
                "expense_content_source": "user_note", "expense_content_evidence": evidence,
                "expense_content_confidence": 1}, note=note)
            if content["expense_content"]:
                patch["expense_content"] = content["expense_content"]
        direction = patch.get("intent", row["draft_payload"]["intent"])
        categories = categories_for(categories, direction)
        purpose = (hints.income_purpose(note, categories) if direction == "cash_income"
                   else hints.purpose(note, categories, revision=True))
        for source, target, refs, choice in (
                ("from_account", "from_account_id", accounts, hints.payment(note, accounts)),
                ("category", "category_id", categories, purpose)):
            if choice.conflict:
                patch.pop(source, None)
                revised_conflicts.add("account" if source == "from_account" else "category")
            elif choice.record:
                patch.pop(source, None)
                patch[target] = str(choice.record["id"])
            elif source in patch:
                selected = match(patch.pop(source), refs)
                if selected:
                    patch[target] = str(selected["id"])
        try:
            # Model output crosses the same bounds as structured user edits.
            patch = ReviseRequestPayload.model_validate(patch).model_dump(mode="json", exclude_unset=True)
        except ValidationError as exc:
            with request_context(row["id"]):
                log_failure("expense_revise", "domain_validation", exc)
            fail("CAPTURE_DEPENDENCY_UNAVAILABLE", "Draft revision was invalid; the saved draft is unchanged.", 503)
    with receipts.session(factory) as conn:
        current = receipts.get(conn, actor, identity, lock=True)
        receipts.version(current, actor, observed_version)
        if current["status"] != "needs_confirmation":
            fail("INVALID_REQUEST_STATE", "The draft is no longer pending.", 409)
        schema.acquire_household_finance_lock(conn, actor.household_id)
        receipts.authorize(conn, actor)
        draft = dict(current["draft_payload"])
        draft.setdefault("_before_review", learning.selected(draft))
        user_fields = set(draft.get("user_fields", []))
        conflicts = set(draft.get("capture_conflicts", [])) | revised_conflicts
        direction = patch.get("intent", draft["intent"])
        if direction != draft["intent"]:
            draft["duplicate_ids"] = []
            if "from_account_id" not in patch:
                draft["from_account"] = None
            if "category_id" not in patch:
                draft["category"] = None
        for key, value in patch.items():
            if key in ("from_account_id", "category_id"):
                getter = schema.get_account if key == "from_account_id" else schema.get_category
                reference = getter(conn, actor.household_id, value) if value else None
                if value and (not reference or reference["status"] != "active"):
                    fail("RESOURCE_NOT_FOUND", "Active reference not found.", 404)
                if key == "category_id" and reference and not categories_for([reference], direction):
                    fail("CATEGORY_MISMATCH", "Select a category matching this transaction.")
                draft["from_account" if key == "from_account_id" else "category"] = {"id": str(reference["id"]), "name": reference["name"]} if reference else None
                field = "account" if key == "from_account_id" else "category"
            else:
                draft[key] = value
                field = {"original_amount": "amount", "original_currency": "currency", "occurred_on": "date"}.get(key, key)
            user_fields.add(field)
            draft.get("learned", {}).pop(field, None)
            draft.get("learning_hints", {}).pop(field, None)
            conflicts.discard(field)
            if key == "occurred_on":
                draft["date_source"] = "manual"
        if "expense_content" in patch:
            draft.update(content_fields(patch["expense_content"], "user_note" if note else "manual"))
        draft["user_fields"] = sorted(user_fields)
        if conflicts:
            draft["capture_conflicts"] = sorted(conflicts)
        else:
            draft.pop("capture_conflicts", None)
        draft, _, _ = validate_draft(conn, actor, draft, current)
        return receipts.response(receipts.draft(conn, actor, current, draft))


def cancel(factory, actor, *, key=None, identity=None, expected_version=None):
    with receipts.session(factory) as conn:
        if key:
            row, _ = receipts.reserve(conn, actor, key, cancel=True)
        else:
            row = receipts.get(conn, actor, identity, lock=True)
        if row["status"] in receipts.TERMINAL:
            return receipts.response(row)
        if not key:
            receipts.version(row, actor, expected_version)
        return receipts.response(receipts.rejected(conn, actor, row))
