"""Mari Credit Card monthly SGD statement. Only trust fully reconciled tables."""

import re
from datetime import date, timedelta
from decimal import Decimal

from app.domain.spending import fail

MONTHS = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split()
DAY = r"\d{1,2} [A-Z]{3}"
AMOUNT = r"(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}"
PERIOD = re.compile(rf"STATEMENT PERIOD:\s*({DAY} \d{{4}}) TO ({DAY} \d{{4}})", re.I)
ROW = re.compile(rf"^({DAY}) ({DAY})(?: (.*))?$")
DETAIL = re.compile(rf"(.+?) (Card Payment Refund|Card Payment|Repayment|Cashback) ([+-])({AMOUNT})$", re.I)
HEADER = "POSTED DATE TRANSACTION DATE DESCRIPTION AMOUNT (SGD)"
CASHBACK_NAMES = {
    "信用卡返现",
    "信用卡返利",
    "cashback",
    "credit card cashback",
    "card cashback",
    "credit card rebates",
}


def check(valid):
    if not valid:
        fail("MARI_STATEMENT_MISMATCH", "Check statement pages, posting dates and SGD totals.")


def money(value):
    return Decimal(value.replace(",", ""))


def full_date(text):
    day, month, year = text.upper().split()
    check(month in MONTHS)
    return date(int(year), MONTHS.index(month) + 1, int(day))


def within(text, start, end):
    choices = []
    for year in range(start.year, end.year + 1):
        try:
            candidate = full_date(f"{text} {year}")
        except ValueError:
            continue
        if start <= candidate <= end:
            choices.append(candidate)
    check(len(choices) == 1)
    return choices[0]


def parse_pages(pages):
    summary = " ".join(pages[0])
    period = PERIOD.search(summary)
    check(period and "STATEMENT SUMMARY" in summary)
    start, end = map(full_date, period.groups())
    check(0 < (end - start).days <= 45)
    grid = [line for line in pages[0] if re.fullmatch(rf"{AMOUNT}(?: {AMOUNT}){{8}}", line)]
    check(len(grid) == 1)
    totals = [money(v) for v in grid[0].split()]
    # Never omit unimplemented loan, charge, split-bill or other activity.
    check(not any(totals[i] for i in (4, 6, 7, 8)))
    sums = [Decimal(0)] * 9
    result = []
    pending = None
    for page_no, page in enumerate(pages, 1):
        check(
            any(
                s.lower() in (f"page of {page_no} {len(pages)}", f"page {page_no} of {len(pages)}")
                for s in page
            )
        )
        if HEADER not in page:
            continue
        for text in page[page.index(HEADER) + 1 :]:
            if text == "General":
                break
            row = ROW.fullmatch(text)
            if row:
                check(pending is None)
                posted = within(row[1], start, end)
                actual = within(row[2], posted - timedelta(days=180), posted)
                pending = row[3] or ""
            elif pending is not None:
                pending += ("" if pending.endswith("-") else " ") + text
                pending = pending.strip()
            else:
                check(text in ("Repayment/Conversion", "Waiver / Refund", "Purchase", "Cashback"))
                continue
            if not re.search(rf"[+-]{AMOUNT}$", pending):
                continue
            match = DETAIL.fullmatch(pending)
            check(match and len(result) < 1000)
            merchant, label, sign, raw = match.groups()
            kind, index = {
                "card payment": ("expense", 3),
                "repayment": ("repayment", 1),
                "card payment refund": ("refund", 2),
                "cashback": ("refund", 5),
            }[label.lower()]
            amount = money(raw)
            check(amount > 0 and (sign == "-") == (kind == "expense"))
            sums[index] += amount
            merchant = re.sub(r"^Refund\s*-\s*", "", merchant, flags=re.I)
            check(0 < len(merchant) <= 240)
            result.append(
                dict(
                    occurred_on=actual.isoformat(),
                    posted_on=posted.isoformat(),
                    amount=str(amount),
                    currency="SGD",
                    kind=kind,
                    merchant=merchant,
                    cashback=index == 5,
                    direction="out" if sign == "-" else "in",
                    confidence=dict(date=1, currency=1, amount=1, intent=1, category=0),
                )
            )
            pending = None
    check(result and pending is None and sums[1:] == totals[1:])
    return dict(
        period_start=start.isoformat(),
        period_end=end.isoformat(),
        account_currency="SGD",
        account_hint="Mari Credit Card",
        account_confidence=0,
        actual_page_count=len(pages),
        processed_pages=list(range(1, len(pages) + 1)),
        expected_line_count=len(result),
        complete=True,
        lines=result,
    )


def extract_mari(reader, account):
    if account.get("currency") != "SGD" or account.get("account_type") != "credit":
        return None
    first = reader.pages[0].extract_text()
    if "MARI CREDIT CARD STATEMENT" not in first.upper():
        return None
    pages = [
        [" ".join(s.split()) for s in text.splitlines() if s.strip()]
        for text in [first, *(p.extract_text() for p in reader.pages[1:])]
    ]
    return parse_pages(pages)
