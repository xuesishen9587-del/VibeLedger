import { useState } from "react";
import { ArrowDownLeft, ArrowUpRight, Equal, Plus } from "lucide-react";
import { useApp } from "../lib/context";
import { money, today } from "../lib/format";
import { ActionForm, Button, Modal } from "./ui";
import { ApiError } from "../lib/errors";
import type { Spending } from "../types";
import "./income.css";

export function IncomeSummary({ report, add, compact = false }: {
  report: Spending;
  add: () => void;
  compact?: boolean;
}) {
  const { api, timezone, refresh, notify } = useApp();
  const [confirm, setConfirm] = useState(false);
  const data = report.month_summary;
  if (!data) return null;
  const fmt = (value: string | null) => money(value, report.reporting_currency);
  const missing = data.income_status === "missing";
  const zero = data.income_status === "zero";
  const current = today(timezone).slice(0, 7);
  const date = data.month.replace("-", " 年 ") + " 月";
  const pending = data.net_spending === null || (!missing && data.income === null);
  const action = zero ? "撤销零收入确认" : "确认零收入";
  return <section className="income-summary" aria-label="月度收支">
    <div className="income-top">
      <strong>{date} · 已记录收支</strong>
      {data.month <= current && <Button onClick={add}><Plus size={16}/>记收入</Button>}
    </div>
    <div className="income-metrics">
      <div>
        <span><ArrowDownLeft size={16}/>月收入</span>
        {missing ? <b className="income-missing">收入未补录</b> : <b>{fmt(data.income)}</b>}
        <small>{missing ? "补录后可看结余" : zero ? "已确认零收入" : data.income === null ?
          "已知 " + fmt(report.known_recorded_income ?? null) + " · 待汇率" : "已记录 " + data.income_count + " 笔"}</small>
      </div>
      <div>
        <span><ArrowUpRight size={16}/>月净支出</span>
        <b>{fmt(data.net_spending)}</b>
        <small>{data.net_spending === null ? "已知 " + fmt(report.known_net_spending) + " · 待汇率" : "消费减退款"}</small>
      </div>
      <div className="income-balance">
        <span><Equal size={16}/>月结余</span>
        <b>{fmt(data.surplus)}</b>
        <small>{missing ? "收入未补齐，暂不计算" : pending ? "汇率不全，暂不计算" : "已记录收入减净支出"}</small>
      </div>
    </div>
    {!compact && <div className="income-bottom">
      <span>{report.gross_expenses === null ? "已知消费" : "消费合计"} {fmt(report.gross_expenses ?? report.known_gross_expenses)}
      {" · "}{report.refunds === null ? "已知退款" : "收到的退款"} {fmt(report.refunds ?? report.known_refunds)}</span>
      {(zero || missing) && data.month <= current && <button type="button" onClick={() => setConfirm(true)}>{action}</button>}
    </div>}
    {confirm && <Modal title={date + " · " + action} onClose={() => setConfirm(false)}>
      <ActionForm label={action} onSave={async () => {
        try {
          await api.command("/reports/income-month", "POST", {
            month: data.month, confirmed_zero: !zero, expected_version: data.version,
          }, action);
          notify(zero ? "已恢复为收入未补录" : "已确认当月零收入");
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 409)) throw error;
          notify("当月收入已变化，已重新加载，请核对。");
        }
        setConfirm(false);
        refresh();
      }}>
        <p>{zero ? "撤销后，这个月将显示收入未补录，结余暂不计算。" :
          "请确认这个月家庭确实没有收入。确认后按零收入计算结余，不生成交易。以后补记收入时，这项确认会自动失效。"}</p>
      </ActionForm>
    </Modal>}
  </section>;
}
