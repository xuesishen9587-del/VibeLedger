"""Opt-in, non-persistent commentary on a server-computed report."""
import json
import os
from pydantic import BaseModel, ConfigDict, Field

from app.domain.spending import fail
from app.repositories import simplified_schema as settings
from app.services import household_analysis, gemini_transport


# Never copy free-form category text to a prompt. Only these built-in meanings
# may leave the service. All remaining categories use request-local labels.
LABELS = {
    "grocery": "买菜和日用品", "dine": "餐饮", "child": "育儿",
    "home & utilities": "家居水电", "digital & gadgets": "数码产品", "clothing": "服装",
    "beauty": "个护", "transportation": "交通", "health": "健康", "education": "教育",
    "gift & socials": "人情往来", "parents": "父母", "fun & games": "娱乐",
    "trips & occasions": "旅行与特殊活动", "trip & occasions": "旅行与特殊活动", "other": "其他",
}


class Insight(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    observation: str = Field(min_length=2, max_length=240)
    check: str = Field(min_length=2, max_length=200)
    suggestion: str = Field(min_length=2, max_length=240)


def aggregates(month, currency, categories):
    labels = {str(c["id"]): LABELS.get(c["name"].strip().lower()) for c in categories}
    values = {c["id"]: c["net"] for c in month["categories"]}
    changes = {c["id"]: c for c in month["changes"]}
    keys = list(dict.fromkeys([*list(values)[:6], *list(changes)[:3]]))
    return {
        "currency": currency, "partial_month": month["partial"],
        "net_spending": month["net_spending"], "refunds": month["refunds"],
        "income": month["income"], "surplus": month["surplus"],
        "previous_net": month["previous_net"], "previous_three_mean": month["average"],
        "selected_categories": [
            {"group": labels.get(key) or "自定义分类", "net": values.get(key, "0"),
             "change": changes.get(key, {}).get("delta", "0" if month["delta"] is not None else None)}
            for key in keys],
    }


def generate(payload):
    from google import genai
    from google.genai import types

    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not key:
        fail("ANALYSIS_UNAVAILABLE", "Analysis unavailable.", 503)
    instruction = (
        "用简体中文给家庭做已记录收支复盘。只依据输入的汇总，不推测成员身份或未记录的原因。"
        "净支出已扣除退款，变化相对上月，未完月份只与此前各月同期比较。分类仅节选，null 表示未知。"
        "observation 写一句最有依据的结构或趋势观察，check 写一个值得核对的问题，"
        "suggestion 给出一个下月可以执行的具体行动，三句避免重复。"
        "不假定账本完整，不把支出下降解释为节省，不给投资建议，不虚构原因或预测。"
        "金额由页面展示，不输出数字、比例、链接或 Markdown。"
    )
    try:
        with genai.Client(api_key=key, http_options=types.HttpOptions(
                timeout=20000, retry_options=types.HttpRetryOptions(attempts=1))) as client:
            response = client.models.generate_content(
                model=gemini_transport.configured_model(), contents=json.dumps(payload, ensure_ascii=False),
                config=types.GenerateContentConfig(system_instruction=instruction, temperature=0.2,
                    automatic_function_calling=types.AutomaticFunctionCallingConfig(disable=True),
                    response_mime_type="application/json", response_json_schema=Insight.model_json_schema()))
            result = Insight.model_validate_json(response.text)
            for message in result.model_dump().values():
                if any(char.isdigit() for char in message) or "://" in message:
                    raise ValueError
            return result
    except Exception:
        # Never expose SDK exceptions, prompts or invalid model output.
        fail("ANALYSIS_UNAVAILABLE", "Analysis unavailable.", 503)


def analyze(conn, household_id, month, snapshot):
    report = household_analysis.report(conn, household_id, month, 1)
    item = report["months"][0]
    if item["snapshot"] != snapshot:
        fail("ANALYSIS_CHANGED", "Reload the report before generating advice.", 409)
    if item["net_spending"] is None or report["schedules_current_through"] < item["through"]:
        fail("ANALYSIS_INCOMPLETE", "No comparable spending available.")
    categories = settings.list_categories(conn, household_id, "expense", status=None)
    payload = aggregates(item, report["reporting_currency"], categories)
    conn.close()
    return generate(payload)
