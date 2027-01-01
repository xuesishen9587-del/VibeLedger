"""Local, field-specific suggestions from confirmed human corrections."""
from collections import defaultdict
import hashlib
import re

from app.domain import expense_matching as hints


# Very common annotations and general marketplaces do not identify a purchase.
_GENERIC = frozenset("""
    微信 微信支付 支付宝 支付 微信转账 付款 交易 订单 商品 消费 购物 日常 生活 日用品
    其他 其它 个人 家庭 自用 中国 北京 新加坡 线上 线下 收款码 平台商户 商户
    淘宝 天猫 京东 拼多多 美团 饿了么 抖音 闲鱼 亚马逊
    wechat wechatpay alipay taobao jd amazon shopee other unknown payment purchase
    trip trips home parents grocery 旅行 旅游 交通 餐饮 吃饭 早餐 午餐 晚餐 打车 外卖
    花呗 huabei 余额 零钱 微信钱包 信用卡付款 现金 付款成功 cny sgd usd
    debitcard creditcard bankcard 银行卡 借记卡 信用卡 储蓄卡
""".split())
_DATES = re.compile(r"(?<!\d)(?:20\d{2}年(?:\d{1,2}月)?|\d{1,2}月)(?:\d{1,2}[日号])?"
                    r"|(?<!\d)20\d{2}[-./]\d{1,2}(?:[-./]\d{1,2})?(?!\d)")
_ORDER = re.compile(r"(?:订单[号码]*|流水号|单号|order\s*(?:id|no)?)\s*[:#-]?\s*[a-z0-9-]*\d[a-z0-9-]*"
                    r"|(?<!\d)\d{8,}(?!\d)")


def clue(text):
    """Conservative similarity: varying dates, order IDs, spacing and punctuation."""
    value = hints.normalize(text)
    value = re.sub(r"[^\w]|_", "", _ORDER.sub("", _DATES.sub("", value)))
    value = re.sub(r"^(?:缴纳|交纳|支付|补交|补缴)", "", value)
    if value in ("交党费", "交纳党费", "党员党费"):
        value = "党费"
    if len(value) < 2 or value in _GENERIC or not any(c.isalpha() for c in value):
        return ""
    return value


def payment_key(household_id, evidence):
    """Retain only a scoped fingerprint of a reliable, identifying payment label."""
    if not evidence:
        return None
    label = hints.normalize(evidence.visible_label)
    if (evidence.label_confidence or 0) < .85 or not label or re.search(r"\d{5,}", label):
        return None
    if evidence.distinctive_kind:
        if evidence.distinctive_kind == "holder_name" or (evidence.distinctive_confidence or 0) < .85:
            return None
    banks = hints.banks(label)
    endings = hints.suffixes(label)
    if evidence.distinctive_kind == "card_suffix":
        tail = re.fullmatch(r"(?:尾号|尾数|末四位|ending(?: in)?|\**|\()?\s*:?\s*(\d{4})\)?",
                            hints.normalize(evidence.distinctive_text))
        if not tail:
            return None
        endings.add(tail[1])
    if endings:
        if len(endings) != 1 or len(banks) != 1:
            return None
        value = next(iter(banks)) + "/" + next(iter(endings))
    else:
        value = clue(label)
        if not value or banks or len(value) < 4 or value in ("微信钱包", "零钱余额", "支付宝余额"):
            return None
    return hashlib.sha256(f"{household_id}/payment/v1/{value}".encode()).hexdigest()


def selected(draft):
    return {field: (draft.get(key) or {}).get("id")
            for field, key in (("account", "from_account"), ("category", "category"))}


def feedback(draft):
    """A browser may resend the entire form. Only count differences that survived confirmation."""
    data = {}
    if draft.get("_payment_key"):
        data["payment"] = draft["_payment_key"]
    baseline = draft.get("_before_review", {})
    changed = [field for field, value in selected(draft).items()
               if value and field in baseline and field in draft.get("user_fields", [])
               and baseline[field] != value]
    if changed:
        data["changed"] = changed
    return data


def public_draft(draft):
    return {k: v for k, v in draft.items() if k not in ("_payment_key", "_before_review")}


def model_draft(draft):
    return {k: v for k, v in public_draft(draft).items() if k not in ("learned", "learning_hints")}


def _signals(row):
    merchant = clue(row.get("merchant"))
    # An account name alone is not a purpose. In particular, a payment note must
    # not propagate a category to an unrelated purchase with the same card.
    note = hints.normalize(row.get("remarks"))
    purposes = {clue(row.get("expense_content"))}
    if not hints.banks(note) and not hints.suffixes(note):
        purposes.add(clue(note))
    purposes.discard("")
    purposes.discard(merchant)
    return merchant, purposes


def _strength(field, current, payment, past):
    merchant, purposes = current
    old_merchant, old_purposes = _signals(past)
    same_merchant = bool(merchant and merchant == old_merchant)
    same_purpose = bool(purposes & old_purposes)
    if field == "account" and payment:
        return 4 if payment == past.get("payment") else 0
    if same_merchant and same_purpose:
        return 3
    if same_purpose:
        return 2
    return 0


def _decision(field, examples, draft, uploader, image, payment):
    """Count distinct screenshots at the strongest matching level only."""
    current = _signals(draft)
    best = 0
    votes = defaultdict(set)
    for past in examples:
        target = past.get(field + "_id")
        if not target or past["image"] == image:
            continue
        if field == "account" and (past["uploader"] != uploader or not draft.get("original_currency")
                or past["original_currency"] != draft["original_currency"]):
            continue
        level = _strength(field, current, payment, past)
        if not level or level < best:
            continue
        if level > best:
            best = level
            votes.clear()
        votes[str(target)].add(past["image"])
    if len(votes) > 1:
        return None, 0, "conflict"
    if votes:
        target, samples = next(iter(votes.items()))
        # Without a matching merchant, require more support for a payment habit.
        required = 3 if field == "account" and best == 2 else 2
        return target, len(samples), "hint" if len(samples) < required else "apply"
    return None, 0, None


def apply(draft, examples, accounts, categories, uploader, image, evidence):
    """Amend the new proposal only. Never change intent, amount, date, currency or receipt state."""
    conflicts = set(draft.get("capture_conflicts", []))
    payment = draft.get("_payment_key")
    note = draft.get("remarks")
    for field, key, refs in (("account", "from_account", accounts), ("category", "category", categories)):
        if field in conflicts:
            continue
        if field == "account":
            # An unreadable or ambiguous payment method is not permission to infer one from the shop.
            if draft.get(key) or hints.banks(hints.normalize(note)) or hints.suffixes(hints.normalize(note)):
                continue
            if evidence and not payment and any((
                    evidence.visible_label, evidence.distinctive_kind, evidence.distinctive_text,
                    evidence.matched_account_name)):
                continue
        elif hints.purpose(note, categories, revision=True).record:
            continue
        target, support, action = _decision(field, examples, draft, uploader, image, payment)
        if action == "conflict":
            conflicts.add(field)
            continue
        if not target:
            continue
        ref = next((r for r in refs if str(r["id"]) == target), None)
        if not ref or ref.get("is_fallback") or ref.get("status", "active") != "active":
            continue
        if field == "account" and evidence:
            if not hints.compatible_type(ref, evidence.visible_label):
                continue
            if hints.contradicts_payment(ref, evidence.model_dump()):
                # A previously unmapped card ending can be learned from repeated corrections.
                # A different configured ending or bank is always a veto.
                if not payment or hints.account_suffixes(ref) or not (
                        hints.banks(hints.normalize(evidence.visible_label)) & hints.banks(hints.normalize(ref["name"]))):
                    continue
        if (draft.get(key) or {}).get("id") == target and draft["field_confidence"].get(field, 0) >= .85:
            continue
        if action == "hint":
            # A weak hint should not turn a clear expense into a blocking review.
            if not draft.get(key) or draft["field_confidence"].get(field, 0) < .85 or any(
                    c.get("is_fallback") and str(c["id"]) == draft[key]["id"] for c in refs):
                draft.setdefault("learning_hints", {})[field] = {"name": ref["name"], "count": support}
            continue
        draft[key] = {"id": target, "name": ref["name"]}
        draft["field_confidence"][field] = 1
        draft.setdefault("learned", {})[field] = support
    if conflicts:
        draft["capture_conflicts"] = sorted(conflicts)
