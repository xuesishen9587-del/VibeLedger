import { useState } from "react";
import { Sparkles, Lightbulb } from "lucide-react";
import { useApp } from "../lib/context";
import { money } from "../lib/format";
import { ApiError } from "../lib/errors";
import { Button } from "./ui";
import { drill, type PanelProps } from "./AnalysisBreakdown";

type Insight = { observation: string; check: string; suggestion: string };
export function AnalysisReview({
  data: m,
  name,
  currency,
  stale,
  reload,
}: PanelProps & { stale: boolean; reload: () => void }) {
  const { api } = useApp();
  const [result, show] = useState<Insight>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const top = m.categories.find((c) => c.share !== null);
  const jump = m.changes.find((c) => Number(c.delta) > 0);
  const blocked = stale
    ? "请先到收支明细补记到期计划。"
    : m.net_spending === null
      ? m.spending_count
        ? "请先补齐支出汇率。"
        : "有消费或退款记录后可分析。"
      : "";
  async function generate() {
    if (busy || blocked) return;
    setBusy(true);
    setError("");
    try {
      const response = await api.request<Insight>(
        "/reports/analysis/insights",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ month: m.month, snapshot: m.snapshot }),
        },
      );
      if (!response?.observation || !response.suggestion || !response.check)
        throw new Error();
      show(response);
    } catch (e) {
      setError(
        e instanceof ApiError && (e.status === 409 || e.status === 422)
          ? "changed"
          : "unavailable",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="vl-panel vl-review" aria-label="消费洞察与建议">
      <div>
        <h2>
          <Lightbulb size={19} /> 本月观察
        </h2>
        {m.net_spending === null ? (
          <p>{blocked}</p>
        ) : (
          <>
            {jump ? (
              <p>
                <a href={drill(m, jump.id)}>{name(jump.id)}</a>{" "}
                的净支出增加最多，比{m.partial ? "上月同期" : "上月"}
                多 {money(jump.delta, currency)}
                。可以先核对这类消费中有没有一次性支出，再安排下月预算。
              </p>
            ) : top ? (
              <p>
                净支出最高的是 <a href={drill(m, top.id)}>{name(top.id)}</a>
                ，合计 {money(top.net, currency)}
                。建议在明细里区分日常开销和偶发采购。
              </p>
            ) : (
              <p>
                本月退款已抵消消费。请先核对退款到账日，避免低估下月的日常开销。
              </p>
            )}
            {m.average !== null && (
              <p>
                前 3 个月{m.partial ? "同期" : ""}的已记录净支出平均为{" "}
                {money(m.average, currency)}。
              </p>
            )}
            {m.income_status === "missing" && (
              <p>收入尚未补录，暂时无法判断月结余。</p>
            )}
          </>
        )}
      </div>
      <div>
        <h2>
          <Sparkles size={18} /> AI 家庭消费分析
        </h2>
        {result ? (
          <div className="vl-insight" aria-live="polite">
            <p>
              <strong>消费结构</strong>
              {result.observation}
            </p>
            <p>
              <strong>值得核对</strong>
              {result.check}
            </p>
            <p>
              <strong>下月建议</strong>
              {result.suggestion}
            </p>
            <small>Gemini 基于已记录收支生成，请结合实际情况判断。</small>
          </div>
        ) : (
          <>
            <p>
              点击后将所选月的收支、分类汇总及历史对比发送给
              Gemini。不发送姓名、账户、商户、备注或截图。
            </p>
            {error === "changed" ? (
              <>
                <p role="alert">账本有变化，请更新后再分析。</p>
                <Button onClick={reload}>更新报表</Button>
              </>
            ) : (
              <>
                {error && (
                  <p role="alert">暂时无法生成建议，图表仍可正常查看。</p>
                )}
                <Button
                  kind="primary"
                  disabled={!!blocked || busy}
                  onClick={generate}
                >
                  {busy ? "正在分析…" : error ? "重新生成" : "分析本月消费"}
                </Button>
                {blocked && <small>{blocked}</small>}
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}
