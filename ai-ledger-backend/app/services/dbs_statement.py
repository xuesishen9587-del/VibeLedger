"""Read only DBS Multiplier's SGD transaction table. No raw page or account numbers retained."""
import calendar
import re
from collections import defaultdict
from datetime import datetime
from decimal import Decimal

from app.domain.spending import fail


_AMOUNT = r"(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}"
_HEADER = re.compile(r"DBS Multiplier Account Account No\.\s+([\d-]+)", re.I)
_MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()


def page_rows(page):
    # PDF runs can combine the description, amount and balance. Group by baseline first.
    rows = defaultdict(list)

    def visit(text, cm, tm, *_):
        if not text.strip():
            return
        x = cm[0] * tm[4] + cm[2] * tm[5] + cm[4]
        y = cm[1] * tm[4] + cm[3] * tm[5] + cm[5]
        if 30 <= x < 600:
            rows[round(y, 1)].append((round(x), " ".join(text.split())))

    page.extract_text(visitor_text=visit)
    return [sorted(parts) for _, parts in sorted(rows.items(), reverse=True)]


def number(value):
    return Decimal(value.replace(",", ""))


def require(condition):
    if not condition:
        fail("DBS_STATEMENT_MISMATCH", "Check DBS statement pages, dates, currency and balance totals.")


def classify(row):
    title = row.pop("title")
    notes = row.pop("notes")
    incoming = row["direction"] == "in"
    text = " ".join(notes).upper()
    party = next((s.split(":", 1)[1].strip() for s in notes
                  if s.upper().startswith("FROM:" if incoming else "TO:")), None)
    kind, merchant, category = "unknown", title, None
    if title == "Interest Earned" and incoming:
        kind, category = "income", "Interest"
    elif title == "GIRO Salary" and incoming:
        kind, category = "income", "Salary"
    elif title == "Advice Funds Transfer" and "PAYLAH" in text and not incoming:
        kind, merchant = "transfer", "PayLah!"
    elif "FAST Payment" in title:
        merchant = party or title
        # Only the bank's labelled counterparty can become an AA preference.
        # Never interpret arbitrary reference/description text as a contact.
        reserved = re.search(r"\b(?:PTE|LTD|LLP|UEN|MERCHANT|TOP[ -]?UP|PAYLAH|INVESTMENT|REPAYMENT|OWN ACCOUNT)\b", text)
        if (party and not reserved and len(party.upper()) <= 120 and
                re.fullmatch(r"[^\d_]+", party) and any(ch.isalpha() and ch.upper() != "X" for ch in party)):
            row["aa_contact"] = " ".join(party.upper().split())
    elif not incoming and ("Point-Of-Sale" in title or title == "Debit Card Transaction"):
        kind = "expense"
        merchant = party or (re.sub(r"\s+\d{2}[A-Z]{3}$", "", notes[0]) if notes else title)
        if re.search(r"FOOD|RESTAURANT|CAFE|DINING", merchant.upper()):
            category = "Dine"
    merchant = re.sub(r"\b(?:\d[ -]?){8,}\b", "", merchant).strip() or title
    row.update(kind=kind, merchant=merchant[:240], category=category,
               confidence=dict(amount=1, date=1, currency=1, intent=1 if kind != "unknown" else 0,
                               category=1 if category else 0))
    return row


def parse_multiplier(pages):
    lines = []
    as_of = account = previous = closing = None
    debits = credits = Decimal(0)
    active = matched = False
    for page in pages:
        header = None
        for parts in page:
            text = " ".join(t for _, t in parts)
            date_match = re.search(r"as at (\d{1,2}) ([A-Z][a-z]{2}) (\d{4})\b", text)
            if date_match and closing is None and not matched:
                day, month, year = date_match.groups()
                if month in _MONTHS:
                    as_of = datetime(int(year), _MONTHS.index(month) + 1, int(day)).date()
            match = _HEADER.search(text)
            if match:
                header = match[1]
            if matched and closing is not None and header and header != account:
                require(False)  # A second account must not be silently merged with the first.
            if text.startswith("Balance Brought Forward SGD"):
                require(header and not active and closing is None and (account is None or account == header))
                account = header
                active = matched = True
                amount = re.fullmatch(r"Balance Brought Forward SGD (" + _AMOUNT + ")", text)
                require(amount)
                opening = number(amount[1])
                require(previous is None or previous == opening)
                previous = opening
                continue
            if not active:
                continue
            if text.startswith("Balance Carried Forward SGD"):
                require(number(text.split()[-1]) == previous)
                active = False
                continue
            if text.startswith("Total Balance Carried Forward in SGD:"):
                totals = re.findall(_AMOUNT, text)
                require(len(totals) == 3 and list(map(number, totals)) == [debits, credits, previous])
                closing = previous
                active = False
                continue
            if re.match(r"\d{1,2}/", text):
                m = re.fullmatch(r"(\d{2}/\d{2}/\d{4}) (.+?) (" + _AMOUNT + ") (" + _AMOUNT + ")", text)
                require(m and as_of)
                date = datetime.strptime(m[1], "%d/%m/%Y").date()
                require(as_of.replace(day=1) <= date <= as_of)
                amount, balance = number(m[3]), number(m[4])
                diff = balance - previous
                require(abs(diff) == amount and amount > 0)
                # A single PDF run can omit column positions. The balance delta is exact.
                if len(parts) > 1 and re.match(_AMOUNT, parts[1][1]) and parts[1][0] >= 320:
                    require((parts[1][0] >= 400) == (diff > 0))
                if diff > 0:
                    credits += amount
                else:
                    debits += amount
                require(len(lines)<1000)
                lines.append(dict(title=m[2], notes=[], amount=str(amount), currency="SGD",
                                  occurred_on=date.isoformat(), direction="in" if diff > 0 else "out"))
                previous = balance
            elif lines and 105 <= parts[0][0] <= 120:
                lines[-1]["notes"].append(text)
            elif parts[0][0] < 80 and re.search(_AMOUNT, text):
                require(False)
        require(not active)
    require(matched and closing is not None and as_of and lines)
    require(as_of.day == calendar.monthrange(as_of.year, as_of.month)[1])
    return dict(account_hint="DBS Multiplier Account", account_currency="SGD", account_confidence=0,
                period_start=as_of.replace(day=1).isoformat(), period_end=as_of.isoformat(),
                lines=[classify(line) for line in lines], expected_line_count=len(lines),
                complete=True, actual_page_count=len(pages), processed_pages=list(range(1, len(pages)+1)),
                closing_balance=dict(row_id="dbs-sgd", label="DBS Multiplier · SGD", amount=str(closing),
                                     currency="SGD", meaning="asset", as_of=as_of.isoformat(),
                                     overlap_uncertain=False, confidence=dict(amount=1, currency=1, date=1, scope=1)))


def extract_multiplier(reader, account):
    if account.get("currency") != "SGD":
        return None
    pages = [page_rows(p) for p in reader.pages]
    if not any(_HEADER.search(" ".join(s for _, s in parts)) for page in pages for parts in page):
        return None
    return parse_multiplier(pages)
