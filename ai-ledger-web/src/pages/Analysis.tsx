import { useState } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Equal,
  ArrowRight,
} from "lucide-react";
import { useApp, navigate, useResource } from "../lib/context";
import { query } from "../lib/api";
import { today, money } from "../lib/format";
import {
  categoryKeys,
  colors,
  type Analysis,
  type Line,
  type Period,
} from "../lib/analysis";
import { shiftMonth } from "../components/SpendingAnalysis";
import AnalysisLines from "../components/AnalysisLines";
import {
  BreakdownPanel,
  Changes,
  drill,
} from "../components/AnalysisBreakdown";
import { AnalysisReview } from "../components/AnalysisReview";
import { ErrorBox, Loading } from "../components/ui";
import "./analysis.css";

const sizes = [3, 6, 12, 24];
export default function AnalysisPage({ route }: { route: string }) {
  const { timezone } = useApp();
  const current = today(timezone).slice(0, 7);
  const [, , end, count, focus] = route.split("/");
  const valid = (s: string) =>
    /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(s) && s <= current;
  const month = valid(end) ? end : current;
  const months = sizes.includes(Number(count)) ? Number(count) : 12;
  const path = "/reports/analysis" + query({ month, months });
  return (
    <Load
      key={path}
      path={path}
      focus={valid(focus) ? focus : valid(end) ? month : ""}
      current={current}
    />
  );
}

function Load({
  path,
  focus,
  current,
}: {
  path: string;
  focus: string;
  current: string;
}) {
  const { data, reload, error, loading } = useResource<Analysis>(path);
  if (loading) return <Loading />;
  if (error || !data?.months?.length)
    return (
      <ErrorBox error={error || new Error("暂无分析数据。")} retry={reload} />
    );
  return (
    <Dashboard report={data} focus={focus} current={current} reload={reload} />
  );
}

function Dashboard({
  report,
  focus,
  current,
  reload,
}: {
  report: Analysis;
  focus: string;
  current: string;
  reload: () => void;
}) {
  const { categories } = useApp();
  const { months, reporting_currency: currency } = report;
  const end = months[months.length - 1].month;
  const target = focus
    ? months.find((m) => m.month === focus)
    : months
        .slice()
        .reverse()
        .find((m) => m.spending_count);
  const m = target || months[months.length - 1];
  const ids = categoryKeys(months);
  const names = new Map(categories.map((c) => [c.id, c.name]));
  const name = (id: string) => names.get(id) || "历史分类";
  const color = (id: string) =>
    colors[ids.indexOf(id) % colors.length] || "#879785";
  const [visible, setVisible] = useState(["income", "net", "surplus"]);
  const [chosen, choose] = useState(() =>
    ids.slice(0, Math.min(3, ids.length)),
  );
  const lines: Line[] = [
    {
      id: "income",
      name: "收入",
      color: "#547fb1",
      values: months.map((v) => v.income),
    },
    {
      id: "net",
      name: "净支出",
      color: "#26735a",
      values: months.map((v) => v.net_spending),
    },
    {
      id: "surplus",
      name: "结余",
      color: "#bf7d35",
      values: months.map((v) => v.surplus),
    },
  ];
  const series = chosen.map((id) => ({
    id,
    name: name(id),
    color: color(id),
    values: months.map(
      (v) => v.categories.find((c) => c.id === id)?.net ?? null,
    ),
  }));
  const selectMonth = (value: string) => {
    if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value) || value > current) return;
    const last = months.some((row) => row.month === value) ? end : value;
    navigate("/analysis/" + last + "/" + months.length + "/" + value);
  };
  const active = months.indexOf(m);
  const chart = {
    months,
    active,
    currency,
    select: (index: number) => selectMonth(months[index].month),
  };
  const panel = { data: m, currency, color, name };
  const stale = report.schedules_current_through < m.through;
  const fmt = (amount: string | null) => money(amount, currency);
  const comparison =
    m.delta === null
      ? "缺少同期可比记录"
      : m.delta === "0.00" || m.delta === "0"
        ? "与上月" + (m.partial ? "同期" : "") + "持平"
        : "较上月" +
          (m.partial ? "同期" : "") +
          (Number(m.delta) > 0 ? "增加 " : "减少 ") +
          fmt(m.delta.replace("-", ""));
  return (
    <div className="vl-analysis">
      <header>
        <div>
          <h1>收支分析</h1>
          <p>
            已记录的家庭收支 · {currency} ·{" "}
            {m.partial ? "本月截至 " + m.through : m.month + " 自然月"}
          </p>
        </div>
        <div className="vl-calendar">
          <button
            aria-label="上个月"
            onClick={() => selectMonth(shiftMonth(m.month, -1))}
          >
            <ChevronLeft size={18} />
          </button>
          <input
            type="month"
            value={m.month}
            min="1000-01"
            max={current}
            aria-label="分析月份"
            onChange={(e) => selectMonth(e.target.value)}
          />
          <button
            aria-label="下个月"
            disabled={m.month >= current}
            onClick={() => selectMonth(shiftMonth(m.month, 1))}
          >
            <ChevronRight size={18} />
          </button>
          {m.month !== current && (
            <button onClick={() => selectMonth(current)}>本月</button>
          )}
        </div>
      </header>
      {!focus && m.month !== end && (
        <p className="vl-note">本月暂无支出，已选中最近有消费或退款的月份。</p>
      )}
      {stale && (
        <p className="vl-note">
          月度计划仅核对至 {report.schedules_current_through}。
          <a href="#/spending">前往收支明细补记</a>
        </p>
      )}
      {m.missing_fx > 0 && (
        <p className="vl-note">
          {m.missing_fx}{" "}
          笔记录缺少汇率。受影响的金额和占比留空，可展开原币汇总核对。
        </p>
      )}
      <section className="vl-panel vl-metrics" aria-label="所选月份收支">
        <div>
          <span>
            <ArrowDownLeft size={17} />
            月收入
          </span>
          <strong>{fmt(m.income)}</strong>
          <small>
            {m.income_status === "zero"
              ? "已确认零收入"
              : m.income_status === "missing"
                ? "收入未补录"
                : m.income === null
                  ? "待补汇率"
                  : "已记录 " + m.income_count + " 笔"}
          </small>
        </div>
        <div>
          <span>
            <ArrowUpRight size={17} />
            月净支出
          </span>
          <strong>{fmt(m.net_spending)}</strong>
          <small>
            {!m.spending_count
              ? "未记录支出"
              : m.net_spending === null
                ? "待补汇率"
                : comparison}
          </small>
        </div>
        <div>
          <span>
            <Equal size={17} />
            月结余
          </span>
          <strong>{fmt(m.surplus)}</strong>
          <small>
            {m.surplus === null ? "待收支与汇率补齐" : "收入减净支出"}
          </small>
        </div>
      </section>
      <div className="vl-details">
        <details className="vl-data">
          <summary>原币汇总 · {m.native.length} 种货币</summary>
          <Native data={m} />
        </details>
        <a href={drill(m)}>
          查看月度明细 <ArrowRight size={14} />
        </a>
      </div>
      <div className="vl-grid">
        <BreakdownPanel key={"mix" + m.month} {...panel} />
        <section className="vl-panel vl-trend" aria-label="收支历史对比">
          <div className="vl-head">
            <h2>收支趋势</h2>
            <div className="vl-switch">
              {sizes.map((size) => (
                <button
                  key={size}
                  aria-pressed={months.length === size}
                  onClick={() => {
                    const last =
                      m.month < shiftMonth(end, 1 - size) ? m.month : end;
                    navigate("/analysis/" + last + "/" + size + "/" + m.month);
                  }}
                >
                  {size}个月
                </button>
              ))}
            </div>
          </div>
          <p className="vl-explain">
            {months[0].month} 至 {end} · 点月份切换分析
          </p>
          <div className="vl-keys">
            {lines.map((line) => (
              <button
                key={line.id}
                aria-pressed={visible.includes(line.id)}
                disabled={visible.includes(line.id) && visible.length === 1}
                onClick={() => setVisible(toggle(visible, line.id))}
              >
                <i style={{ background: line.color }} />
                {line.name}
              </button>
            ))}
          </div>
          <AnalysisLines
            {...chart}
            lines={lines.filter((l) => visible.includes(l.id))}
            label="选择收支月份"
          />
          <small>
            净支出按消费减到账退款统计。未记录或缺汇率时留空，已确认的零收入显示为
            0。{end === current ? "本月尚未结束。" : ""}
          </small>
        </section>
        <Changes key={"changes" + m.month} {...panel} />
        <section className="vl-panel vl-category" aria-label="分类净支出趋势">
          <div className="vl-head">
            <h2>分类趋势</h2>
            <span>净支出 · 最多选 4 类</span>
          </div>
          {ids.length ? (
            <>
              <div className="vl-keys">
                {ids.map((id) => (
                  <button
                    key={id}
                    aria-pressed={chosen.includes(id)}
                    disabled={
                      chosen.includes(id)
                        ? chosen.length === 1
                        : chosen.length >= 4
                    }
                    onClick={() => choose(toggle(chosen, id))}
                  >
                    <i style={{ background: color(id) }} />
                    {name(id)}
                  </button>
                ))}
              </div>
              <AnalysisLines {...chart} lines={series} label="选择分类月份" />
              <small>
                与收支趋势使用相同月份范围。分类无记录或缺汇率时断开。
              </small>
            </>
          ) : (
            <p className="vl-empty">当前范围内没有消费或退款。</p>
          )}
        </section>
      </div>
      <AnalysisReview
        key={m.snapshot}
        {...panel}
        reload={reload}
        stale={stale}
      />
      <p className="vl-foot">
        只反映已入账记录。记录减少可能源于漏记，月结余不代表实际账户余额变化。
      </p>
    </div>
  );
}

function toggle(list: string[], id: string) {
  return list.includes(id)
    ? list.filter((value) => value !== id)
    : [...list, id];
}
function Native({ data: m }: { data: Period }) {
  if (!m.native.length) return <p>本月没有原币记录。</p>;
  return (
    <div className="vl-scroll">
      <table>
        <thead>
          <tr>
            <th>原币</th>
            <th>收入</th>
            <th>消费</th>
            <th>退款</th>
            <th>净支出</th>
          </tr>
        </thead>
        <tbody>
          {m.native.map((r) => (
            <tr key={r.currency}>
              <td>{r.currency}</td>
              {[r.income, r.expenses, r.refunds, r.net_spending].map((v, i) => (
                <td key={i}>{money(v, r.currency)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
