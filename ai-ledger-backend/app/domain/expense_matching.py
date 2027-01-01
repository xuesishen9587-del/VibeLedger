"""Resolve payment and purpose hints against active references for this request only."""
from dataclasses import dataclass
from decimal import Decimal
import re
import unicodedata


def normalize(value):
    return unicodedata.normalize("NFKC", value or "").casefold().strip()


def key(value):
    return re.sub(r"[\s\-_.&/]+", "", normalize(value))


def phrase(text, value):
    # Permit punctuation differences inside names, but never match e.g. trip in Stripe.
    words = re.split(r"[\s\-_.&/]+", normalize(value))
    return bool(words[0]) and bool(re.search(
        r"(?<![a-z0-9])" + r"[\s\-_.&/]*".join(map(re.escape, words)) + r"(?![a-z0-9])", text))


_BANKS = {
    "abc": r"中国农业银行|农业银行|农行|agricultural bank of china",
    "icbc": r"中国工商银行|工商银行|工行|industrial and commercial bank of china",
    "ccb": r"中国建设银行|建设银行|建行|china construction bank",
    "bob": r"北京银行|bank of beijing",
    "boc": r"中国银行|中行|bank of china",
    "dbs": r"星展银行|星展",
}
_TYPES = {"cash": r"借记卡|储蓄卡|(?<![a-z])debit(?:\s*card)?(?![a-z])",
          "credit": r"信用卡|贷记卡|(?<![a-z])credit(?:\s*card)?(?![a-z])"}
_CURRENCIES = {"sgd": "新币|新元|新加坡元", "usd": "美元|美金", "cny": "人民币"}
_SUFFIX = re.compile(r"(?:尾号|尾数|末四位|ending(?: in)?|\*{2,}|\()\s*[:：]?\s*(\d{4})(?!\d)")
_NEGATED = re.compile(r"(?:不是|不记|不要|别用|不用|并非|不算|非旅行|不属于|不确定|[?]|(?<![a-z])(?:not|or)(?![a-z]))")


def banks(text):
    # Resolve longer English names first so 'Bank of China' isn't a second match.
    found = set()
    for code, pattern in _BANKS.items():
        if re.search(pattern, text) or phrase(text, code):
            found.add(code)
            text = re.sub(pattern, " ", text)
    return found


def suffixes(text):
    return set(_SUFFIX.findall(text))


def compatible_type(account, label):
    return all(account.get("account_type") == kind for kind, pattern in _TYPES.items()
               if re.search(pattern, normalize(label)))


def account_suffixes(account):
    numbers = set()
    for raw in [account["name"], *account.get("aliases", [])]:
        alias = normalize(raw)
        numbers.update(suffixes(alias))
        if re.fullmatch(r"\d{4}", alias):
            numbers.add(alias)
        elif banks(alias):
            numbers.update(re.findall(r"(?<!\d)\d{4}(?!\d)", alias))
    return numbers


@dataclass(frozen=True)
class Choice:
    record: dict | None = None
    conflict: bool = False


def _one(records):
    return Choice(records[0]) if len(records) == 1 else Choice(conflict=len(records) > 1)


def payment(text, accounts, *, screenshot=False, suffix=None):
    """Distinguish full labels, configured card endings, and unambiguous bank products."""
    text = normalize(text)
    if not text and not suffix:
        return Choice()
    institutions = banks(text)
    kinds = {kind for kind, pattern in _TYPES.items() if re.search(pattern, text)}
    numbers = suffixes(text) if screenshot or institutions or "尾号" in text else set()
    if suffix:
        numbers.add(suffix)
    # A four-digit price, year or order number in a note is not a card ending.
    if institutions and not numbers:
        numbers.update(re.findall(r"(?:卡|行|card|abc|icbc|boc|ccb|dbs|bob)\s*[*-]?\s*(\d{4})(?![\d.年月元])", text))
    if len(institutions) > 1 or len(kinds) > 1 or len(numbers) > 1:
        return Choice(conflict=True)

    explicit, products, endings = [], [], []
    for account in accounts:
        labels = [account["name"], *account.get("aliases", [])]
        name = normalize(account["name"])
        base = re.split(r"[-_\s]", name)[0]
        if screenshot:
            literal = any(key(label) and key(label) == key(text) for label in labels)
        else:
            literal = any(len(key(label)) >= 2 and not key(label).isdigit() and phrase(text, label)
                          for label in labels)
        if literal or (base == "huabei" and ("花呗" in text or phrase(text, "hua bei"))):
            explicit.append(account)
        if numbers and numbers & account_suffixes(account):
            endings.append(account)
        if base in institutions:
            if kinds and account.get("account_type") in kinds:
                products.append(account)
            elif base == "dbs" and not kinds:
                currency = normalize(account.get("currency"))
                # Only a denomination attached to the account name can select a DBS wallet.
                if currency in _CURRENCIES and re.search(
                        r"(?:dbs|星展(?:银行)?)[\s(_-]*(?:" + currency + "|" + _CURRENCIES[currency] + r")(?![a-z])", text):
                    products.append(account)

    if numbers:
        compatible = [a for a in endings if
                      (not institutions or any(banks(normalize(v)) & institutions
                                               for v in [a["name"], *a.get("aliases", [])]))
                      and (not kinds or a.get("account_type") in kinds)]
        if explicit and compatible and (not any(a in compatible for a in explicit)
                                        or (not screenshot and any(a not in compatible for a in explicit))):
            return Choice(conflict=True)
        if not screenshot and explicit and not compatible:
            return Choice(conflict=True)
        if endings and not compatible:
            return Choice(conflict=True)
        selected = _one(compatible)
    elif explicit:
        if products and not any(a in products for a in explicit):
            return Choice(conflict=True)
        selected = _one(explicit)
    else:
        selected = _one(products) if len(products) == 1 else Choice()
    if selected.record and not screenshot and _NEGATED.search(text):
        return Choice(conflict=True)
    return selected


def payment_evidence(evidence, accounts):
    """Return None to use the existing exact-label/holder logic; Choice() means stop."""
    label = normalize(evidence.get("visible_label"))
    kind = evidence.get("distinctive_kind")
    text = normalize(evidence.get("distinctive_text"))
    named = normalize(evidence.get("matched_account_name"))
    confident_label = (evidence.get("label_confidence") or 0) >= .85
    if kind == "account_name" and text and (evidence.get("distinctive_confidence") or 0) >= .85:
        # A formatted full name can be matched even when the model did not select a candidate.
        listed = [a for a in accounts if key(text) in {key(a["name"]), *(key(v) for v in a.get("aliases", []))}]
        if len(listed) == 1:
            account = listed[0]
            visible = [a for a in accounts if label and any(key(label) == key(v)
                       for v in [a["name"], *a.get("aliases", [])])]
            if ((named and key(named) != key(account["name"])) or (visible and account not in visible)
                    or contradicts_payment(account, evidence)):
                return Choice(conflict=True)
            return Choice(account)
        if listed:
            return Choice()
    if kind == "card_suffix":
        tail = re.fullmatch(r"(?:尾号|尾数|末四位|ending(?: in)?|\**|\()?\s*[:：]?\s*(\d{4})\)?", text)
        if not tail:
            return Choice()
        if (evidence.get("distinctive_confidence") or 0) < .85 or (label and not confident_label):
            return Choice()
        local = payment(label, accounts, screenshot=True, suffix=tail[1])
        if local.record:
            if named and key(local.record["name"]) != key(named):
                return Choice(conflict=True)
            return local
        if (local.conflict or banks(label) or banks(named)
                or any(account_suffixes(a) and key(named) == key(a["name"]) for a in accounts)):
            return local
        return None
    if kind or text or named or not confident_label:
        return None
    if any(label == normalize(v) for a in accounts for v in [a["name"], *a.get("aliases", [])]):
        return None  # preserve the existing shared-wallet owner tie-breaker
    choice = payment(label, accounts, screenshot=True)
    if not choice.record and not choice.conflict and re.fullmatch(r"\d{4}", label):
        return payment("", accounts, screenshot=True, suffix=label)
    return choice


def contradicts_payment(account, evidence):
    """An unmapped, clearly visible bank or suffix may still contradict the note."""
    if not account or not evidence:
        return False
    label = normalize(evidence.get("visible_label"))
    identifiers = set()
    if (evidence.get("label_confidence") or 0) >= .85:
        known = set().union(*(banks(normalize(v)) for v in [account["name"], *account.get("aliases", [])]))
        if banks(label) and not banks(label) & known:
            return True
        identifiers.update(suffixes(label))
    if evidence.get("distinctive_kind") == "card_suffix" and (evidence.get("distinctive_confidence") or 0) >= .85:
        identifiers.update(re.findall(r"(?<!\d)\d{4}(?!\d)", normalize(evidence.get("distinctive_text"))))
    return bool(identifiers and not identifiers.issubset(account_suffixes(account)))


_CATEGORY_NAMES = {
    "tripsoccasions": ("trip", "trips", "trip & occasions", "旅行", "旅游", "旅途", "出游"),
    "homeutilities": ("home", "home & utility", "家居", "居家"),
    "parents": ("父母", "爸妈", "给爸爸", "给妈妈"),
    "grocery": ("生鲜",),
    "transportation": ("交通",),
}


_INCOME_TERMS = {
    "salary": r"工资|薪资|薪水|奖金|津贴|薪酬|\b(?:salary|payroll|bonus|wages?)\b",
    "giftincome": r"红包|礼金|赠与|压岁钱|\b(?:gift|red packet)\b",
    "interest": r"利息|结息|股息|分红|\b(?:interest|dividends?)\b",
    "otherincome": r"其他收入|其它收入|\bother income\b",
}


def income_purpose(note, categories, *, content=None, merchant=None):
    for value in (note, content, merchant):
        text = normalize(value)
        if not text:
            continue
        found = [c for c in categories if phrase(text, c["name"]) or
                 (key(c["name"]) in _INCOME_TERMS and re.search(_INCOME_TERMS[key(c["name"])], text))]
        if found:
            return Choice(conflict=True) if _NEGATED.search(text) else _one(found)
    return Choice()


def direction_conflict(intent, note, content, merchant):
    """A note can stop automatic posting, never prove receipt of money."""
    text = normalize(" ".join(filter(None, (note, content, merchant))))
    internal = re.search(r"家庭内部|夫妻互转|自己转给自己|本人互转|本人账户转账|自有账户|信用卡还款|"
                         r"还信用卡|内部转账|own account|internal transfer|card repayment", text)
    if internal:
        return True
    if intent == "cash_income":
        return bool(re.search(r"退款|退货|退回|退费|支付成功|发出红包|发红包|扣款|refund|paid to", text))
    if intent == "expense":
        return bool(re.search(r"工资到账|工资收入|收到红包|收到礼金|奖金到账|利息入账|退款到账|"
                              r"^(工资|薪资|收入|分红|奖金|salary)(\s|$)", normalize(note)))
    return False


def purpose(note, categories, *, content=None, merchant=None, revision=False):
    text = normalize(note)
    active = {}
    for category in categories:
        canonical = key(category["name"])
        active[canonical] = None if canonical in active else category
    active = {k: c for k, c in active.items() if c}
    if "tripoccasions" in active and "tripsoccasions" not in active:
        active["tripsoccasions"] = active.pop("tripoccasions")
    explicit = [c for c in active.values() if phrase(text, c["name"])]
    if "tripsoccasions" in active and phrase(text, "trip") and active["tripsoccasions"] not in explicit:
        explicit.append(active["tripsoccasions"])
    if explicit:
        return Choice(conflict=True) if _NEGATED.search(text) else _one(explicit)
    for canonical, labels in _CATEGORY_NAMES.items():
        if canonical not in active:
            continue
        for label in labels:
            if not phrase(text, label):
                continue
            if label in ("父母", "爸妈", "给爸爸", "给妈妈") and re.search(r"红包|现金|转账|汇款", text):
                continue
            if active[canonical] not in explicit:
                explicit.append(active[canonical])
            break
    if explicit:
        return Choice(conflict=True) if _NEGATED.search(text) else _one(explicit)
    if revision and not re.search(r"分类|归为|归到|记作|记为|记成", text):
        return Choice()  # never recategorize an unrelated edit to a pending draft

    items = " ".join((text, normalize(content), normalize(merchant)))
    if re.search(r"旅行保险|旅游保险|旅行险|旅游险|境外旅行|旅行期间|旅游期间", items):
        target = "tripsoccasions"
    elif re.search(r"(?:给|为)(?:父母|爸妈|妈妈|爸爸).{0,10}(?:买|购|家电)", items):
        target = "parents"
    elif re.search(r"党费|晾衣架|晒衣架|家政|保洁服务|上门保洁|家庭保洁", items):
        target = "homeutilities"
    elif "叮咚买菜" in items or "买菜" in text:
        target = "grocery"
    else:
        return Choice()
    if _NEGATED.search(text):
        return Choice()
    return Choice(active.get(target))


def financial_conflicts(note, data):
    """Only require review. Never replace financial facts with text from a note."""
    text = normalize(note)
    conflicts = set()
    amounts = re.findall(r"(?:金额|实付|合计)\s*[:=为]?\s*(\d+(?:\.\d+)?)", text)
    amounts += re.findall(r"(?<![\d.])(\d+(?:\.\d+)?)\s*元", text)
    for currency, pattern in _CURRENCIES.items():
        unit = r"(?<![a-z])(?:" + pattern + "|" + currency + r")(?![a-z])"
        before = re.findall(r"(?<![\d.])(\d+(?:\.\d+)?)\s*" + unit, text)
        after = re.findall(unit + r"\s*(\d+(?:\.\d+)?)", text)
        amounts.extend(before + after)
        if before or after or re.search(r"币种\s*[:=为]?\s*" + unit, text):
            if data.get("original_currency") and normalize(data["original_currency"]) != currency:
                conflicts.add("currency")
    if data.get("original_amount") and any(Decimal(n) != Decimal(data["original_amount"]) for n in amounts):
        conflicts.add("amount")
    for year, month, day in re.findall(r"(?<!\d)(\d{4})[-年/.](\d{1,2})[-月/.](\d{1,2})(?!\d)", text):
        if data.get("occurred_on") and data["occurred_on"] != f"{year}-{int(month):02d}-{int(day):02d}":
            conflicts.add("date")
    return conflicts
