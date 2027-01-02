import { useState } from "react";
import { useApp } from "../lib/context";
import { day, money } from "../lib/format";
import { Button, ErrorBox, Modal } from "./ui";
import type { Receipt, StatementDraft } from "../types";

type Item = {
  id: string;
  version: number | null;
  merchant: string | null;
  row_no?: number;
  occurred_on: string;
  posted_on?: string | null;
  original_amount: string;
  original_currency: string;
  transaction_type: string;
  has_content: boolean;
};
type Group = {
  merchant: string;
  account_id: string;
  category_id: string | null;
  content: string | null;
  reason:
    "mixed" | "conflict" | "confirmed" | "merchant" | "unknown" | "purchase";
  items: Item[];
};
type Correction = {
  id: string;
  expected_version: number | null;
  category_id: string;
  expense_content?: string;
};
type Local = {
  receipt: Receipt;
  draft: StatementDraft;
  confirmed: Set<string>;
  onApply: (items: Correction[]) => void;
};
const hints = {
  mixed: "可能是打车或外卖，请展开逐笔选",
  conflict: "以往选择不一致，请核对",
  confirmed: "根据已确认的分类",
  merchant: "根据商户名称",
  purchase: "对应原消费",
  unknown: "请选择分类",
};
export function StatementMatches({
  local,
  disabled,
}: {
  local?: Local;
  disabled?: boolean;
}) {
  const { api, categories, accounts, refresh, notify } = useApp();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [selected, setSelected] = useState(new Set<string>());
  const [choices, setChoices] = useState<Record<number, string>>({});
  const [individual, setIndividual] = useState<Record<string, string>>({});
  const [copy, setCopy] = useState(new Set<number>());
  const cats = categories.filter(
    (c) => c.status === "active" && c.category_type === "expense",
  );
  const options = cats.map((c) => (
    <option key={c.id} value={c.id}>
      {c.name}
    </option>
  ));
  async function preview() {
    setOpen(true);
    setBusy(true);
    setError(null);
    setGroups([]);
    setSelected(new Set());
    setChoices({});
    setIndividual({});
    setCopy(new Set());
    try {
      const body = local
        ? {
            request_id: local.receipt.request_id,
            expected_version: local.receipt.row_version,
            lines: local.draft.lines.map((r) => ({
              row_id: r.row_id,
              action: r.action,
              category_id: r.category_id || null,
              merchant: r.merchant,
              expense_content: r.expense_content,
              transaction_type: r.transaction_type || null,
              confirmed: local.confirmed.has(r.row_id) || !!r.aa,
            })),
          }
        : {};
      const result = await api.request<{ groups: Group[] }>(
        "/transactions/statement-matches/preview",
        { method: "POST", body: JSON.stringify(body) },
      );
      setGroups(result.groups);
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  }
  function toggle(items: Item[], checked: boolean) {
    const next = new Set(selected);
    for (const item of items)
      if (checked) next.add(item.id);
      else next.delete(item.id);
    setSelected(next);
  }
  const edits: Correction[] = [];
  for (const [index, g] of groups.entries()) {
    for (const item of g.items) {
      if (!selected.has(item.id)) continue;
      const category = individual[item.id] || (choices[index] ?? g.category_id);
      if (category)
        edits.push({
          id: item.id,
          expected_version: item.version,
          category_id: category,
          ...(copy.has(index) &&
          g.content &&
          !item.has_content &&
          category === g.category_id &&
          item.transaction_type === "expense"
            ? { expense_content: g.content }
            : {}),
        });
    }
  }
  async function apply() {
    if (!edits.length || edits.length !== selected.size) return;
    setBusy(true);
    setError(null);
    try {
      if (local) local.onApply(edits);
      else {
        await api.command(
          "/transactions/statement-matches/apply",
          "POST",
          { items: edits },
          "补充账单分类",
        );
        refresh();
      }
      notify(
        local
          ? `已更新草稿中的 ${edits.length} 笔，确认整单后入账`
          : `已补充 ${edits.length} 笔，未新增交易`,
      );
      setOpen(false);
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button disabled={disabled || busy} onClick={preview}>
        重新智能匹配
      </Button>
      {open && (
        <Modal
          title="按商户重新匹配"
          onClose={() => {
            if (!busy) setOpen(false);
          }}
        >
          <p className="muted small">
            {local
              ? "只更新这份草稿中未确认的分类。"
              : "汇总所有页的已入账账单，只补未确认分类，不新增交易。"}
            同一账户按商户分组，勾选并确认后生效。用途选填，不复制备注。
          </p>
          <ErrorBox error={error} retry={preview} />
          {!error && !busy && !groups.length && (
            <p>没有需要补分类的账单交易。</p>
          )}
          {busy && <p role="status">正在处理…</p>}
          {groups.length > 0 && (
            <fieldset disabled={busy} className="statement-matches">
              <div className="match-actions">
                <Button
                  onClick={() =>
                    toggle(
                      groups
                        .filter(
                          (g, i) =>
                            g.category_id &&
                            g.category_id === (choices[i] ?? g.category_id),
                        )
                        .flatMap((g) =>
                          g.items.filter((r) => !individual[r.id]),
                        ),
                      true,
                    )
                  }
                >
                  勾选有建议的记录
                </Button>
                <Button kind="ghost" onClick={() => setSelected(new Set())}>
                  清空勾选
                </Button>
              </div>
              {groups.map((g, i) => {
                const groupChoice = choices[i] ?? g.category_id ?? "";
                const count = g.items.filter((r) => selected.has(r.id)).length;
                const account = accounts.find((a) => a.id === g.account_id);
                return (
                  <section className="match-group" key={i}>
                    <div className="match-head">
                      <label>
                        <input
                          type="checkbox"
                          checked={count === g.items.length}
                          ref={(el) => {
                            if (el)
                              el.indeterminate =
                                count > 0 && count < g.items.length;
                          }}
                          onChange={(e) => toggle(g.items, e.target.checked)}
                        />
                        <strong>{g.merchant}</strong>
                      </label>
                      <select
                        aria-label={g.merchant + " 整组分类"}
                        value={groupChoice}
                        onChange={(e) =>
                          setChoices({ ...choices, [i]: e.target.value })
                        }
                      >
                        <option value="">选择分类</option>
                        {options}
                      </select>
                    </div>
                    <p className="small muted">
                      {account?.name} · {hints[g.reason]}
                    </p>
                    {g.content &&
                      g.category_id === groupChoice &&
                      g.items.some(
                        (r) =>
                          !r.has_content && r.transaction_type === "expense",
                      ) && (
                        <label className="small">
                          <input
                            type="checkbox"
                            checked={copy.has(i)}
                            onChange={(e) => {
                              const next = new Set(copy);
                              if (e.target.checked) next.add(i);
                              else next.delete(i);
                              setCopy(next);
                            }}
                          />
                          也沿用用途「{g.content}」，仅填空白
                        </label>
                      )}
                    <details>
                      <summary>
                        已选 {count} / {g.items.length} 笔 · 逐笔核对
                      </summary>
                      {g.items.map((item) => {
                        const line = local?.draft.lines.find(
                          (line) => line.row_id === item.id,
                        );
                        return (
                          <div key={item.id} className="match-row">
                            <label>
                              <input
                                type="checkbox"
                                checked={selected.has(item.id)}
                                onChange={(e) =>
                                  toggle([item], e.target.checked)
                                }
                              />
                              <span>
                                {line && `第 ${line.row_no} 笔 · `}
                                {day(
                                  line?.occurred_on || item.occurred_on,
                                )} ·{" "}
                                {item.transaction_type === "refund" && "退款 "}
                                {money(
                                  line?.original_amount || item.original_amount,
                                  line?.original_currency ||
                                    item.original_currency,
                                )}
                                <small>{line?.merchant || item.merchant}</small>
                                {(line?.posted_on || item.posted_on) && (
                                  <small>
                                    银行入账日{" "}
                                    {day(line?.posted_on || item.posted_on)}
                                  </small>
                                )}
                              </span>
                            </label>
                            <select
                              aria-label={`单笔分类 ${item.merchant}`}
                              value={individual[item.id] || ""}
                              onChange={(e) => {
                                setIndividual({
                                  ...individual,
                                  [item.id]: e.target.value,
                                });
                                if (e.target.value) toggle([item], true);
                              }}
                            >
                              <option value="">跟随整组</option>
                              {options}
                            </select>
                          </div>
                        );
                      })}
                    </details>
                  </section>
                );
              })}
              <div className="match-apply">
                <span>
                  {edits.length > 1000
                    ? "每次最多补充 1000 笔，请分批勾选"
                    : selected.size > edits.length
                      ? `有 ${selected.size - edits.length} 笔还未选分类`
                      : `已勾选 ${selected.size} 笔`}
                </span>
                <Button
                  kind="primary"
                  disabled={
                    !edits.length ||
                    edits.length !== selected.size ||
                    edits.length > 1000 ||
                    !!error
                  }
                  onClick={apply}
                >
                  {local ? "应用到草稿" : "确认补充分类"}
                </Button>
              </div>
            </fieldset>
          )}
        </Modal>
      )}
    </>
  );
}
