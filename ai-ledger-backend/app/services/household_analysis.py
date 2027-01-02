"""Read-only calendar series. Never infer a quiet month from missing postings."""
from calendar import monthrange
from collections import defaultdict
from datetime import date
from decimal import Decimal
from hashlib import sha256
import json

from app.domain.spending import fail, local_today, money_text
from app.repositories import simplified_schema as settings, spending as repo
from app.services.spending_schedules import freshness
from app.services import income_months


def shift(day, amount):
    year, m = divmod(day.year * 12 + day.month - 1 + amount, 12)
    return date(year, m + 1, 1)


def _sum(rows, kind, field="reporting_amount"):
    values = [r[field] for r in rows if r["transaction_type"] == kind]
    return None if None in values else sum(values, Decimal(0))


def _net(rows):
    gross, refunded = _sum(rows, "expense"), _sum(rows, "refund")
    return None if gross is None or refunded is None else gross - refunded


def _buckets(rows, field):
    result = defaultdict(list)
    for row in rows:
        result[str(row[field])].append(row)
    return result


def _native(currency, rows):
    def amount(kind):
        return _sum(rows, kind, "original_amount")
    spend = any(r["transaction_type"] != "cash_income" for r in rows)
    return {"currency": currency,
            "income": money_text(amount("cash_income"), currency)
            if any(r["transaction_type"] == "cash_income" for r in rows) else None,
            "expenses": money_text(amount("expense"), currency) if spend else None,
            "refunds": money_text(amount("refund"), currency) if spend else None,
            "net_spending": money_text(amount("expense") - amount("refund"), currency) if spend else None}


def _spending(rows):
    return [r for r in rows if r["transaction_type"] != "cash_income"]


def summarize(household, first, today, records, declaration, history):
    currency = household["reporting_currency"]
    def fmt(value):
        return money_text(value, currency) if value is not None else None

    last = first.replace(day=monthrange(first.year, first.month)[1])
    through = min(today, last)
    partial = through != last
    result = income_months.summary(household, records, declaration)
    spending = _spending(records)
    if not spending:
        result.update(net_spending=None, surplus=None)

    # Compare month-to-date to the same days, never to a whole previous month.
    previous = shift(first, -1)
    end = monthrange(previous.year, previous.month)[1]
    cutoff = previous.replace(day=min(through.day, end) if partial else end)
    prior = [_spending([r for r in rows if not partial or r["occurred_on"].day <= through.day])
             for rows in history]
    prior_totals = [_net(rows) if rows else None for rows in prior]
    baseline = prior_totals[0]
    average = sum(prior_totals, Decimal(0)) / 3 if None not in prior_totals else None
    current = _net(spending) if spending else None
    comparable = current is not None and baseline is not None

    groups = _buckets(spending, "category_id")
    nets = {key: _net(rows) for key, rows in groups.items()}
    positive = sum((n for n in nets.values() if n is not None and n > 0), Decimal(0))
    categories = []
    for key, value in nets.items():
        share = (format(100 * value / positive, ".1f")
                 if current is not None and value > 0 and positive else None)
        categories.append({"id": key, "net": fmt(value), "share": share, "count": len(groups[key])})
    categories.sort(key=lambda c: (c["net"] is None, -Decimal(c["net"] or "0"), c["id"]))

    changes = []
    if comparable:
        before = {key: _net(rows) for key, rows in _buckets(prior[0], "category_id").items()}
        for key in sorted(nets.keys() | before.keys()):
            new, old = nets.get(key, Decimal(0)), before.get(key, Decimal(0))
            if new != old:
                changes.append({"id": key, "before": fmt(old), "after": fmt(new), "delta": fmt(new - old)})
        changes.sort(key=lambda item: -Decimal(item["delta"]))

    native = _buckets(records, "original_currency")
    result.update(through=str(through), partial=partial, expenses=fmt(_sum(spending, "expense")) if spending else None,
                  refunds=fmt(_sum(spending, "refund")) if spending else None, spending_count=len(spending),
                  missing_fx=sum(r["reporting_amount"] is None for r in records),
                  categories=categories, positive_total=fmt(positive) if current is not None else None,
                  previous_through=str(cutoff), previous_net=fmt(baseline), average=fmt(average),
                  delta=fmt(current - baseline) if comparable else None, changes=changes,
                  native=[_native(c, native[c]) for c in sorted(native)])
    return result


def report(conn, household_id, month, months):
    household = settings.get_household(conn, household_id)
    today = local_today(household)
    end = date.fromisoformat(month + "-01")
    if end > today:
        fail("INVALID_DATE", "Cannot analyse a future month.")
    # Include three comparison periods outside the display window. Read declarations
    # and postings in a single statement, without projecting personal text or accounts.
    dates = [shift(end, i) for i in range(-months - 2, 1)]
    identities = [str(income_months.identity(household_id, str(d)[:7])) for d in dates]
    rows = repo.rows(conn, """
        SELECT m.first_day, a.after_data, t.occurred_on, t.transaction_type,
               t.category_id, t.reporting_amount, t.original_currency, t.original_amount
        FROM unnest(%s::date[], %s::uuid[]) AS m(first_day, declaration_id)
        LEFT JOIN LATERAL (
            SELECT after_data FROM audit_events
            WHERE household_id=%s AND entity_type='income_month' AND entity_id=m.declaration_id
            ORDER BY id DESC LIMIT 1
        ) a ON true
        LEFT JOIN transactions t ON t.household_id=%s AND t.status='committed'
          AND t.occurred_on >= m.first_day AND t.occurred_on < m.first_day + interval '1 month'
          AND t.occurred_on <= %s
    """, (dates, identities, household_id, household_id, today))
    by_month = defaultdict(list)
    declarations = {}
    for row in rows:
        first = row["first_day"]
        declarations[first] = row["after_data"] or {"month": str(first)[:7], "version": 0, "confirmed_zero": False}
        if row["occurred_on"]:
            by_month[first].append(row)
    series = []
    for first in dates[3:]:
        prior = [by_month[shift(first, -offset)] for offset in (1, 2, 3)]
        item = summarize(household, first, today, by_month[first], declarations[first], prior)
        item["snapshot"] = sha256(json.dumps(item, sort_keys=True).encode()).hexdigest()
        series.append(item)
    return {"reporting_currency": household["reporting_currency"], "through": str(today),
            "schedules_current_through": freshness(conn, household_id), "months": series}
