import { useState } from "react";
import { ChevronRight, ArrowUpRight, ArrowDownRight } from "lucide-react";
import { money } from "../lib/format";
import { navigate } from "../lib/context";
import type { Period, Breakdown } from "../lib/analysis";

export type PanelProps = {
  data: Period;
  currency: string;
  name: (id: string) => string;
  color: (id: string) => string;
};

export function drill(m: Period, id = "") {
  return "#/spending/filter/" + m.month + (id ? "/" + id : "");
}

export function BreakdownPanel({ data: m, currency, name, color }: PanelProps) {
  const [hover, highlight] = useState<Breakdown | null>(null);
  const [expand, setExpand] = useState(false);
  const positive = m.categories.filter((c) => c.share !== null);
  const hasNegative = m.categories.some(
    (c) => c.net !== null && Number(c.net) < 0,
  );
  const total = Number(m.positive_total);
  let offset = 0;
  const limit = expand ? m.categories.length : 5;
  const fmt = (v: string | null) => money(v, currency);
  return (
    <section className="vl-panel vl-mix" aria-label="分类占比">
      <div className="vl-head">
        <h2>净支出构成</h2>
        <span>{m.categories.length} 个分类</span>
      </div>
      {total > 0 ? (
        <div className="vl-ring" onMouseLeave={() => highlight(null)}>
          <svg viewBox="0 0 200 200" aria-label="分类净支出环形图" role="group">
            {positive.map((c) => {
              const length = (Number(c.net) / total) * 100;
              const start = offset;
              offset += length;
              return (
                <circle
                  key={c.id}
                  cx="100"
                  cy="100"
                  r="84"
                  pathLength="100"
                  transform="rotate(-90 100 100)"
                  strokeDasharray={
                    Math.max(
                      length -
                        (positive.length === 1
                          ? 0
                          : Math.min(0.45, length * 0.1)),
                      0,
                    ) + " 100"
                  }
                  strokeDashoffset={-start}
                  strokeWidth={hover?.id === c.id ? 29 : 23}
                  stroke={color(c.id)}
                  fill="none"
                  opacity={!hover || hover.id === c.id ? 1 : 0.5}
                  tabIndex={0}
                  role="link"
                  aria-label={name(c.id) + " " + c.share + "%，查看明细"}
                  onMouseEnter={() => highlight(c)}
                  onFocus={() => highlight(c)}
                  onBlur={() => highlight(null)}
                  onClick={() => navigate(drill(m, c.id).slice(1))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      navigate(drill(m, c.id).slice(1));
                    }
                  }}
                />
              );
            })}
          </svg>
          <div>
            <span>
              {hover
                ? name(hover.id)
                : hasNegative
                  ? "正净支出合计"
                  : "月净支出"}
            </span>
            <strong>{fmt(hover ? hover.net : m.positive_total)}</strong>
            <small>
              {hover ? hover.share + "%" : m.spending_count + " 笔消费及退款"}
            </small>
          </div>
        </div>
      ) : (
        <p className="vl-empty">
          {!m.spending_count
            ? "本月暂无消费或退款记录"
            : m.net_spending === null
              ? "汇率不全，暂不计算占比"
              : "没有正净支出，暂不绘制占比"}
        </p>
      )}
      {m.expenses !== null && m.refunds !== null && (
        <p className="vl-explain">消费 {fmt(m.expenses)} · 退款 {fmt(m.refunds)}</p>
      )}
      {hasNegative && (
        <p className="vl-explain">
          退款超过消费的分类单列为负数。占比只按净支出为正的分类计算。
        </p>
      )}
      <div className="vl-groups" onMouseLeave={() => highlight(null)}>
        {m.categories
          .filter((c, i) => i < limit || c.net === null || Number(c.net) < 0)
          .map((c) => (
            <a
              key={c.id}
              href={drill(m, c.id)}
              onMouseEnter={() => highlight(c.share ? c : null)}
              className={hover?.id === c.id ? "on" : ""}
            >
              <i style={{ background: color(c.id) }} />
              <span>{name(c.id)}</span>
              <b>{c.net === null ? "待汇率" : fmt(c.net)}</b>
              <small>{c.share ? c.share + "%" : "—"}</small>
              <ChevronRight size={14} />
            </a>
          ))}
      </div>
      {m.categories.filter((c) => c.net !== null && Number(c.net) >= 0).length >
        5 && (
        <button className="vl-more" onClick={() => setExpand(!expand)}>
          {expand ? "收起分类" : "查看全部分类"}
        </button>
      )}
      {m.categories.length > 0 && <small>点选扇区或分类查看原币明细。</small>}
    </section>
  );
}

export function Changes({ data: m, currency, name, color }: PanelProps) {
  const [down, setDown] = useState(false);
  const changes = m.changes.filter((c) =>
    down ? Number(c.delta) < 0 : Number(c.delta) > 0,
  );
  if (down) changes.reverse();
  const Icon = down ? ArrowDownRight : ArrowUpRight;
  return (
    <section className="vl-panel" aria-label="分类变化排行">
      <div className="vl-head">
        <h2>分类变化</h2>
        <div className="vl-switch">
          {["增加", "减少"].map((v, i) => (
            <button
              key={v}
              aria-pressed={down === !!i}
              onClick={() => setDown(!!i)}
            >
              {v}
            </button>
          ))}
        </div>
      </div>
      <p className="vl-explain">
        {m.partial
          ? "与上月同期比较，截至 " + m.previous_through
          : "与 " + m.previous_through.slice(0, 7) + " 比较"}{" "}
        · 按差额排序
      </p>
      {!changes.length && (
        <p className="vl-empty">
          {m.delta === null
            ? "两期都需要有可换算的支出记录"
            : "没有净支出" + (down ? "减少" : "增加") + "的分类"}
        </p>
      )}
      <div className="vl-changes">
        {changes.map((c) => (
          <a href={drill(m, c.id)} key={c.id}>
            <div>
              <i style={{ background: color(c.id) }} />
              <span>{name(c.id)}</span>
              <b className={down ? "fall" : "rise"}>
                <Icon size={15} />
                {money(c.delta.replace("-", ""), currency)}
              </b>
            </div>
            <small>
              {money(c.before, currency)} → {money(c.after, currency)}
            </small>
            <div className="vl-meter">
              <div
                style={{
                  background: color(c.id),
                  width:
                    (100 * Number(c.delta)) / Number(changes[0].delta) + "%",
                }}
              />
            </div>
          </a>
        ))}
      </div>
      {changes.length > 0 && (
        <small>
          某一期未记该分类，按该期已记录金额 0 比较。点击查看所选月明细。
        </small>
      )}
    </section>
  );
}
