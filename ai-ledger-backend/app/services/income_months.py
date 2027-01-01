"""Household declarations for months with no cash income.

The latest immutable declaration event is the state. No placeholder transaction,
balance observation, or inferred income is needed. Callers hold the finance lock
for mutations, including invalidation by a real income posting.
"""
from calendar import monthrange
from datetime import date
from decimal import Decimal
from uuid import UUID, uuid5

from app.domain.spending import fail, local_today, money_text
from app.repositories import audit, simplified_schema as settings, spending as repo
from app.services.durable_commands import execute_durable_command, get_audit_actor_info


def identity(household_id, month):
    return uuid5(UUID(str(household_id)), "income-month/" + month)


def state(conn, household_id, month):
    events = repo.rows(conn, "SELECT after_data FROM audit_events WHERE household_id=%s "
        "AND entity_type='income_month' AND entity_id=%s ORDER BY id DESC LIMIT 1",
        (household_id, identity(household_id, month)))
    return events[0]["after_data"] if events else {"month": month, "confirmed_zero": False, "version": 0}


def write(conn, actor, rid, before, confirmed):
    after = {**before, "confirmed_zero": confirmed, "version": before["version"] + 1}
    kind, user, device = get_audit_actor_info(actor)
    audit.insert_audit_event(conn, actor.household_id, kind, "income_month",
        identity(actor.household_id, before["month"]), "update" if before["version"] else "create",
        actor_user_id=user, actor_device_id=device, source_request_id=rid,
        before_data=before if before["version"] else None, after_data=after)
    return after


def income_changed(conn, actor, rid, row, before):
    # A previous zero declaration must never reappear after voiding or moving income.
    if row["transaction_type"] != "cash_income":
        return
    for month in sorted({r["occurred_on"].isoformat()[:7] for r in (row, before) if r}):
        write(conn, actor, rid, state(conn, actor.household_id, month), False)


def declare(conn, actor, key, data):
    def mutate(c, rid):
        month = data["month"]
        day = date.fromisoformat(month + "-01")
        if day > local_today(settings.get_household(c, actor.household_id)):
            fail("INVALID_DATE", "Cannot confirm a future month.")
        current = state(c, actor.household_id, month)
        if current["version"] != data["expected_version"]:
            fail("ROW_VERSION_CONFLICT", "Reload the income month.", 409)
        last = day.replace(day=monthrange(day.year, day.month)[1])
        if repo.rows(c, "SELECT 1 FROM transactions WHERE household_id=%s AND status='committed' "
                     "AND transaction_type='cash_income' AND occurred_on BETWEEN %s AND %s LIMIT 1",
                     (actor.household_id, day, last)):
            fail("INCOME_ALREADY_RECORDED", "This month has recorded income.", 409)
        return write(c, actor, rid, current, data["confirmed_zero"]), 200
    return execute_durable_command(conn, actor, key, "POST /api/v1/reports/income-month", data, mutate)


def summary(household, records, declaration):
    """Only for a calendar month or the current month through household today."""
    income = [r for r in records if r["transaction_type"] == "cash_income"]
    expenses = [r for r in records if r["transaction_type"] != "cash_income"]
    status = "recorded" if income else "zero" if declaration["confirmed_zero"] else "missing"
    currency = household["reporting_currency"]

    def total(rows):
        if any(r["reporting_amount"] is None for r in rows):
            return None
        return sum((-r["reporting_amount"] if r["transaction_type"] == "refund" else r["reporting_amount"]
                    for r in rows), Decimal(0))

    received = total(income) if status != "missing" else None
    spent = total(expenses)
    return {"month": declaration["month"], "version": declaration["version"], "income_status": status,
            "income_count": len(income), "income": money_text(received, currency) if received is not None else None,
            "net_spending": money_text(spent, currency) if spent is not None else None,
            "surplus": money_text(received - spent, currency) if received is not None and spent is not None else None}
