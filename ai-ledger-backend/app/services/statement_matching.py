"""Statement-only suggestions. One vote per edited transaction, never from notes."""

from collections import defaultdict
import re
import unicodedata
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from app.domain.spending import fail
from app.repositories import simplified_schema as schema, spending as repo
from app.services import capture_receipts as receipts, spending_service as spending
from app.services.durable_commands import execute_durable_command
from app.services.mari_statement import CASHBACK_NAMES


def normalize(value):
    text = unicodedata.normalize("NFKC", value or "").upper()
    return " ".join(re.sub(r"^REFUND\s*-\s*", "", text).split())


def merchant_key(value, content=None):
    name = normalize(value)
    if re.match(r"^GRAB(?:\s*\*|FOOD\b|TAXI\b|CAR\b|\b)", name):
        hint = f"{name} {normalize(content)}"
        food = re.search(r"GRABFOOD|\bFOOD\b|外卖|餐饮", hint)
        ride = re.search(r"GRABCAR|GRABTAXI|\b(?:TAXI|RIDE|TRANSPORT)\b|打车|出租车", hint)
        if bool(food) == bool(ride):
            return "Grab · 待区分"
        return "Grab · 外卖" if food else "Grab · 打车"
    return name


def category_rule(key):
    if key == "Grab · 打车" or re.search(r"\b(?:MRT|BUS/MRT|TRANSITLINK|SIMPLYGO|TAXI)\b", key):
        return "transportation"
    if re.search(r"\b(?:SUPERMARKET|GROCER(?:Y|IES)|MEDI-YA|FAIRPRICE|COLD STORAGE|SHENG SIONG)\b", key):
        return "grocery"
    if key == "Grab · 外卖" or re.search(
        r"\b(?:BAKERY|RESTAURANT|CAFE|COFFEE|NOODLES?|VERMICELL[I]?|FOOD ?PANDA|FOOD COURT|BISTRO|KITCHEN|PIZZA)\b",
        key,
    ):
        return "dine"
    return None


def expense_categories(categories):
    return {
        c["name"].strip().casefold(): str(c["id"])
        for c in categories
        if c.get("category_type", "expense") == "expense"
        and c.get("status", "active") == "active"
        and not c.get("is_fallback")
    }


def cashback_category(categories):
    options = [value for name, value in expense_categories(categories).items() if name in CASHBACK_NAMES]
    return options[0] if len(options) == 1 else None


def add_example(examples, row):
    key = merchant_key(row.get("merchant"), row.get("expense_content"))
    if not key or key == "Grab · 待区分":
        return
    category = str(row["category_id"])
    sample = examples[(str(row["account_id"]), key)][category]
    if row.get("expense_content_source") == "manual" and row.get("expense_content"):
        sample.add(row["expense_content"])


def history(conn, household_id, account_id=None):
    examples = defaultdict(lambda: defaultdict(set))
    rows = repo.rows(
        conn,
        """
        SELECT t.account_id,t.category_id,t.merchant,t.expense_content,t.expense_content_source
        FROM transactions t JOIN categories c ON c.household_id=t.household_id AND c.id=t.category_id
        WHERE t.household_id=%s AND t.status='committed' AND t.source='statement'
          AND t.transaction_type='expense' AND t.account_id IS NOT NULL AND NOT t.category_uncertain
          AND (%s::uuid IS NULL OR t.account_id=%s)
          AND c.status='active' AND NOT c.is_fallback AND c.category_type='expense'
          AND (EXISTS (
              SELECT 1 FROM audit_events a WHERE a.household_id=t.household_id AND a.entity_id=t.id
              AND a.entity_type='transaction' AND a.action='update' AND a.actor_type='user'
              AND (a.before_data->>'category_id' IS DISTINCT FROM a.after_data->>'category_id'
                   OR a.before_data->>'category_uncertain'='true' AND a.after_data->>'category_uncertain'='false')
          ) OR EXISTS (
              SELECT 1 FROM ingestion_requests r CROSS JOIN LATERAL jsonb_array_elements(r.draft_payload->'lines') l
              WHERE r.household_id=t.household_id AND r.id=t.source_request_id AND r.status='committed'
                AND r.request_kind='statement' AND l->>'row_id'=t.source_item_key
                AND l->>'category_confirmed'='true'
          ) OR EXISTS (
              SELECT 1 FROM statement_lines sl JOIN ingestion_requests r
                ON r.household_id=sl.household_id AND r.id=sl.request_id
              WHERE sl.household_id=t.household_id AND sl.applied_transaction_id=t.id
                AND sl.request_id=t.source_request_id AND sl.final_action='create'
                AND r.parser_version IN ('simplified-statement-v4-dbs','simplified-statement-v3-content')
                AND sl.extracted_payload->>'kind'='expense'
                AND (NULLIF(sl.extracted_payload->>'category','') IS NULL OR
                  lower(sl.extracted_payload->>'category') NOT IN (lower(c.name),c.id::text)
                  OR (sl.extracted_payload->'confidence'->>'category')::numeric<0.85)
          ))
        """,
        (household_id, account_id, account_id),
    )
    for row in rows:
        add_example(examples, row)
    return examples


def suggest(examples, account, key, categories):
    choices = examples.get((str(account), key), {})
    if key == "Grab · 待区分":
        return None, None, "mixed"
    if len(choices) > 1:
        return None, None, "conflict"
    if choices:
        category, contents = next(iter(choices.items()))
        return category, next(iter(contents)) if len(contents) == 1 else None, "confirmed"
    category = categories.get(category_rule(key))
    return category, None, "merchant" if category else "unknown"


def prefill(conn, household, account, lines, categories):
    pending = [
        r
        for r in lines
        if r["action"] == "create"
        and r["transaction_type"] == "expense"
        and r["category_uncertain"]
        and r.get("merchant")
        and not r.get("aa")
    ]
    if not pending:
        return
    examples = history(conn, household, account)
    names = expense_categories(categories)
    for line in pending:
        key = merchant_key(line["merchant"], line.get("expense_content"))
        category, _, reason = suggest(examples, account, key, names)
        if category:
            line.update(category_id=category, category_uncertain=False, match_reason=reason)


def refund_key(merchant):
    # The order reference is a hint for classification only, never a transaction ID.
    name = normalize(merchant)
    ref = re.fullmatch(r"GRAB\s*\*\s*(A-\s*[A-Z0-9 ]{6,})", name)
    if ref:
        return ("order", ref[1].replace(" ", ""))
    if (
        not name
        or merchant_key(name).startswith("Grab ·")
        or name in {"OTHERS", "UNKNOWN", "CARD PAYMENT", "REFUND"}
    ):
        return None
    return ("merchant", name)


def match_refunds(lines):
    purchases = defaultdict(list)
    for row in lines:
        if row.get("transaction_type") == "expense" and row.get("action") == "create" and not row.get("aa"):
            key = refund_key(row.get("merchant"))
            if key:
                purchases[key].append(row)
    for row in lines:
        if (
            row.get("transaction_type") != "refund"
            or row.get("action") != "create"
            or row.get("category_confirmed")
            or row.get("cashback")
            or row.get("aa")
            or (not row.get("category_uncertain") and not row.get("matched_purchase"))
        ):
            continue
        key = refund_key(row.get("merchant"))
        candidates = [
            p
            for p in purchases.get(key, [])
            if p["original_currency"] == row["original_currency"]
            and p["original_amount"] == row["original_amount"]
            and p["occurred_on"]
            and row["occurred_on"]
            and p["occurred_on"] <= row["occurred_on"]
        ]
        if len(candidates) == 1 and (key[0] == "order" or not candidates[0]["category_uncertain"]):
            source = candidates[0]
            row.update(
                category_id=source["category_id"],
                category_uncertain=source["category_uncertain"],
                matched_purchase=source["row_no"],
            )
        elif row.pop("matched_purchase", None):
            row.update(category_id=None, category_uncertain=True)


def original_categories(conn, hh, rows):
    """A previously imported refund can follow a confirmed purchase on the same statement."""
    requests = {
        str(r["source_request_id"])
        for r in rows
        if r["transaction_type"] == "refund" and r.get("source_request_id") and refund_key(r["merchant"])
    }
    found = defaultdict(list)
    if requests:
        for r in repo.rows(
            conn,
            """
            SELECT t.source_request_id,t.account_id,t.merchant,t.original_currency,t.original_amount,
                   t.occurred_on,t.category_id,t.category_uncertain,c.status,c.is_fallback
            FROM transactions t JOIN categories c ON c.household_id=t.household_id AND c.id=t.category_id
            WHERE t.household_id=%s AND t.source_request_id=ANY(%s::uuid[]) AND t.status='committed'
              AND t.source='statement' AND t.transaction_type='expense'
            """,
            (hh, sorted(requests)),
        ):
            found[
                (
                    r["source_request_id"],
                    r["account_id"],
                    refund_key(r["merchant"]),
                    r["original_currency"],
                    r["original_amount"],
                )
            ].append(r)
    matched = {}
    for row in rows:
        key = refund_key(row["merchant"])
        if row["transaction_type"] != "refund" or not key:
            continue
        candidates = found.get(
            (
                row.get("source_request_id"),
                row["account_id"],
                key,
                row.get("original_currency"),
                row.get("original_amount"),
            ),
            [],
        )
        if len(candidates) == 1:
            source = candidates[0]
            if (
                not source["category_uncertain"]
                and not source["is_fallback"]
                and source["status"] == "active"
                and source["occurred_on"] <= row["occurred_on"]
            ):
                matched[row["id"]] = str(source["category_id"])
    return matched


class DraftItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    row_id: UUID
    category_id: UUID | None = None
    confirmed: bool = False
    merchant: str | None = Field(None, max_length=240)
    expense_content: str | None = Field(None, max_length=160)
    transaction_type: str | None = None
    action: str


class Preview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID | None = None
    expected_version: int | None = Field(None, ge=0)
    lines: list[DraftItem] = Field(default_factory=list, max_length=1000)


class Correction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    expected_version: int = Field(ge=0)
    category_id: UUID
    expense_content: str | None = Field(None, min_length=1, max_length=160)


class Batch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: list[Correction] = Field(min_length=1, max_length=1000)


def preview(conn, actor, payload):
    hh = actor.household_id
    categories = expense_categories(
        schema.list_categories(conn, hh, category_type="expense", status="active")
    )
    if payload.request_id:
        receipt = receipts.get(conn, actor, payload.request_id)
        receipts.version(receipt, actor, payload.expected_version)
        if receipt["request_kind"] != "statement" or receipt["status"] != "needs_confirmation":
            fail("INVALID_REQUEST_STATE", "Open a pending statement.", 409)
        account = receipt["statement_account_id"]
        examples = history(conn, hh, account)
        original = {r["row_id"]: r for r in receipt["draft_payload"]["lines"]}
        if len(payload.lines) != len(original) or {str(r.row_id) for r in payload.lines} != set(original):
            fail("INVALID_STATEMENT_ROWS", "Check the statement rows.")
        rows = []
        for edit in payload.lines:
            row = original[str(edit.row_id)]
            if (
                edit.action != "create"
                or edit.transaction_type not in ("expense", "refund")
                or row.get("aa")
                or row.get("cashback")
            ):
                continue
            current = dict(
                id=str(edit.row_id),
                account_id=account,
                category_id=edit.category_id,
                merchant=edit.merchant,
                expense_content=edit.expense_content,
                expense_content_source="manual"
                if edit.expense_content != row.get("expense_content")
                else row.get("expense_content_source"),
                transaction_type=edit.transaction_type,
                row_no=row["row_no"],
            )
            if edit.confirmed or row.get("category_confirmed"):
                if edit.transaction_type == "expense" and str(edit.category_id) in categories.values():
                    add_example(examples, current)
            elif row.get("category_uncertain") or not edit.category_id:
                rows.append(current)
    else:
        examples = history(conn, hh)
        rows = repo.rows(
            conn,
            """
            SELECT t.id,t.account_id,t.merchant,t.expense_content,t.occurred_on,t.original_amount,
                   t.original_currency,t.transaction_type,t.row_version,t.source_request_id,
                   sl.extracted_payload->>'posted_on' AS posted_on
            FROM transactions t LEFT JOIN statement_lines sl
              ON sl.household_id=t.household_id AND sl.request_id=t.source_request_id
              AND sl.id::text=t.source_item_key AND sl.applied_transaction_id=t.id
            WHERE t.household_id=%s AND t.source='statement'
              AND t.status='committed' AND t.category_uncertain AND t.refund_of_transaction_id IS NULL
              AND t.transaction_type IN ('expense','refund') AND t.account_id IS NOT NULL
            ORDER BY t.occurred_on DESC, t.id
            """,
            (hh,),
        )
    originals = original_categories(conn, hh, rows)
    groups = {}
    for row in rows:
        key = merchant_key(row["merchant"], row.get("expense_content"))
        account = str(row["account_id"])
        original = originals.get(row["id"])
        group_key = (account, key or str(row["id"]), original)
        if group_key not in groups:
            category, content, reason = suggest(examples, account, key, categories)
            if original:
                category, content, reason = original, None, "purchase"
            groups[group_key] = dict(
                merchant=key or "商户未填写",
                account_id=account,
                category_id=category,
                content=content,
                reason=reason,
                items=[],
            )
        groups[group_key]["items"].append(
            dict(
                id=str(row["id"]),
                version=row.get("row_version"),
                merchant=row.get("merchant"),
                row_no=row.get("row_no"),
                occurred_on=row.get("occurred_on"),
                posted_on=row.get("posted_on"),
                original_amount=str(row.get("original_amount", "")),
                original_currency=row.get("original_currency"),
                transaction_type=row["transaction_type"],
                has_content=bool(row.get("expense_content")),
            )
        )
    return {"groups": sorted(groups.values(), key=lambda g: -len(g["items"]))}


def apply(conn, actor, key, payload):
    def mutate(c, rid):
        items = sorted(payload.items, key=lambda item: item.id)
        if len({i.id for i in items}) != len(items):
            fail("INVALID_STATEMENT_ROWS", "Duplicate selection.")
        # Durable receipt and household locks are already held. Check every version
        # before writing anything, including rows on different review pages.
        rows = repo.rows(
            c,
            """SELECT id,row_version,status,source,transaction_type,category_uncertain,
                            expense_content,refund_of_transaction_id FROM transactions
                            WHERE household_id=%s AND id=ANY(%s::uuid[]) ORDER BY id FOR UPDATE""",
            (actor.household_id, [str(i.id) for i in items]),
        )
        if len(rows) != len(items):
            fail("TRANSACTION_NOT_FOUND", "Transaction not found.", 404)
        for item, row in zip(items, rows):
            if (
                row["row_version"] != item.expected_version
                or row["status"] != "committed"
                or row["source"] != "statement"
                or not row["category_uncertain"]
                or row["transaction_type"] not in ("expense", "refund")
                or row["refund_of_transaction_id"]
                or (item.expense_content and row["expense_content"])
            ):
                fail("ROW_VERSION_CONFLICT", "Review the latest suggestions.", 409)
        for item in items:
            change = {
                "expected_version": item.expected_version,
                "category_id": item.category_id,
                "reason": "账单商户分组确认",
            }
            if item.expense_content:
                change["expense_content"] = item.expense_content
            spending.patch_record(c, actor, rid, item.id, change)
        return {"updated": len(items)}, 200

    return execute_durable_command(
        conn,
        actor,
        key,
        "POST /api/v1/transactions/statement-matches/apply",
        payload.model_dump(mode="json"),
        mutate,
    )
