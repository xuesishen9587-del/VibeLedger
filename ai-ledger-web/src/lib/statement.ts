import type { StatementDraft, StatementLine, Warning } from "../types";
import { sumDecimal } from "./format";
import { errorMessage } from "./errors";
const editable = [
  "confirm_outside_period",
  "action",
  "aa",
  "remember_aa",
  "occurred_on",
  "original_amount",
  "original_currency",
  "merchant",
  "expense_content",
  "transaction_type",
  "remarks",
  "transaction_id",
  "expected_transaction_version",
  "schedule_id",
  "period_no",
  "expected_schedule_version",
  "reason",
] as const;
export function changeNature(
  row: StatementLine,
  value: string,
  dine?: string,
): Partial<StatementLine> {
  const incoming = row.direction === "in";
  const wasIncome = row.transaction_type === "cash_income";
  if (value === "skip")
    return { action: "skip", reason: "本次不计收支", aa: false };
  if (value === "aa")
    return {
      action: "create",
      aa: true,
      transaction_type: incoming ? "refund" : "expense",
      category_id: dine || null,
      category_uncertain: !dine,
      remarks: incoming ? "AA 收回" : "AA 餐费",
      reason: null,
    };
  const resetCategory =
    wasIncome !== (value === "cash_income") || row.aa || !value;
  return {
    action: row.action === "skip" ? "create" : row.action,
    aa: false,
    transaction_type: (value || null) as StatementLine["transaction_type"],
    ...(resetCategory ? { category_id: null, category_uncertain: true } : {}),
    remarks:
      row.aa || (row.transaction_type === "refund" && value !== "refund")
        ? null
        : row.remarks,
    reason: null,
  };
}

export function setContact(
  draft: StatementDraft,
  contact: string,
  checked: boolean,
  dine?: string,
) {
  return {
    ...draft,
    lines: draft.lines.map((row) => {
      if (row.aa_contact !== contact) return row;
      // Retain individual decisions, including manually skipped and linked transfers.
      const apply =
        row.action === "create" && (checked ? !row.transaction_type : row.aa);
      return {
        ...row,
        ...(apply ? changeNature(row, checked ? "aa" : "", dine) : {}),
        remember_aa: checked === !!row.aa_default ? null : checked,
      };
    }),
  };
}

export function pendingEdits(before: StatementDraft, current: StatementDraft) {
  const original = new Map(before.lines.map((row) => [row.row_id, row]));
  const edited = new Map(current.lines.map((row) => [row.row_id, row]));
  // Clear only field warnings resolved by a new local choice. Duplicates and
  // conflicting bank evidence still require the server's complete recheck.
  return current.warnings.filter((w) => {
    if (!w.row_id) return true;
    const old = original.get(w.row_id),
      row = edited.get(w.row_id);
    if (!old || !row) return true;
    if (
      w.code === "STATEMENT_DATE_OUTSIDE_PERIOD" &&
      row.confirm_outside_period &&
      !row.posted_on
    )
      return false;
    if (w.code === "INVALID_TRANSACTION_TYPE")
      return (
        row.action !== "skip" &&
        (!row.transaction_type || old.transaction_type === row.transaction_type)
      );
    if (w.code === "INVALID_CATEGORY")
      return (
        row.action !== "skip" &&
        (!row.category_id || old.category_id === row.category_id)
      );
    return true;
  });
}
export function lineWarnings(
  row: StatementLine,
  warnings: Warning[],
  confirmed: Set<string>,
) {
  return warnings.filter(
    (w) =>
      w.row_id === row.row_id &&
      !(
        (w.code === "STATEMENT_LINE_UNCERTAIN" ||
          w.code === "POSSIBLE_DUPLICATE") &&
        confirmed.has(row.row_id)
      ),
  );
}
export function reviewReason(w: Warning) {
  const reasons: Record<string, string> = {
    INVALID_CATEGORY: "请选择与收支性质相符的有效分类。",
    INVALID_TRANSACTION_TYPE: "请选择收入、消费或退款，或跳过这笔。",
    STATEMENT_DIRECTION_MISMATCH:
      "银行转出可记消费，转入可记收入或抵减支出。请核对方向。",
    INVALID_AA_CONTACT: "AA 仅适用于新币个人转账。请检查联系人和 Dine 分类。",
    IMPORT_CHANGED:
      "请选择有效的已有记录进行关联，或跳过；若已选记录发生变化，请重新选择。",
    INVALID_STATEMENT_LINK:
      "请选择相符的已有记录。收入的日期、金额、币种和账户需一致。",
    INVALID_SCHEDULE: "请选择有效的月度计划和期数，且交易性质必须为消费。",
    SCHEDULE_OCCURRENCE_CONFLICT:
      "金额、币种和日期必须与所选计划期数一致；请修改或重新选择计划。",
    STATEMENT_PROVIDER_CONFLICT:
      "这些行使用了相同的银行交易编号，但金额、日期、币种、性质或关联记录不一致。请核对并修正，关联同一笔已有记录，或跳过错误行；仅点击已核对不能解除冲突。",
  };
  return reasons[w.code] || errorMessage(w.code, w.message);
}
export function statementGlobalWarnings(draft: StatementDraft) {
  const rowIds = new Set(draft.lines.map((r) => r.row_id));
  return draft.warnings.filter(
    (w) =>
      (!w.row_id || !rowIds.has(w.row_id)) &&
      !(
        w.code === "STATEMENT_ACCOUNT_MISMATCH" &&
        draft.confirm_account_identity &&
        !draft.identity_ok &&
        (!draft.balance?.selected ||
          draft.balance.account_id === draft.account_id)
      ),
  );
}
export function globalRecovery(w: Warning) {
  if (w.code === "STATEMENT_PERIOD_REQUIRED")
    return "请修改页面顶部的账单开始和结束日期，再重新检查。";
  if (w.code === "STATEMENT_ACCOUNT_MISMATCH")
    return "请核对所选账户并勾选账户确认；余额账户也必须一致。";
  if (w.code === "PARTIAL_STATEMENT")
    return "请核对缺页情况并勾选接受本次识别内容，或放弃后上传完整账单。";
  if (/BALANCE|SNAPSHOT/.test(w.code))
    return "请展开下方“同时更新账单余额”，修正或取消本次余额更新，再重新检查。";
  return "请点击“保存修改并重新检查整份账单”获取最新校验结果，当前修改会保留。若问题仍无法解决，可使用下方“放弃账单”后重新上传。";
}
export function needsReview(
  row: StatementLine,
  warnings: Warning[],
  confirmed: Set<string>,
) {
  return (
    (row.action !== "skip" &&
      row.requires_review &&
      !confirmed.has(row.row_id)) ||
    lineWarnings(row, warnings, confirmed).length > 0 ||
    (row.action === "link_existing" && !row.transaction_id) ||
    ((row.action === "create" || row.action === "use_schedule_period") &&
      (!row.transaction_type ||
        !row.category_id ||
        !row.occurred_on ||
        !row.original_currency ||
        !row.original_amount ||
        (row.transaction_type === "refund" && !row.remarks?.trim())))
  );
}
export function statementSummary(
  draft: StatementDraft,
  confirmed = new Set<string>(),
) {
  const rows = draft.lines;
  const include = rows.filter(
    (r) => r.action === "create" || r.action === "use_schedule_period",
  );
  const spending = include.filter(
    (r) => r.transaction_type === "expense" || r.transaction_type === "refund",
  );
  const income = include.filter((r) => r.transaction_type === "cash_income");
  const currencies = [
    ...new Set(
      spending.map((r) => r.original_currency).filter((c): c is string => !!c),
    ),
  ];
  return {
    globalReview: statementGlobalWarnings(draft).length,
    cashback: spending.filter((r) => r.cashback).length,
    purchases: include.filter((r) => r.transaction_type === "expense").length,
    incomes: income.length,
    unresolved: include.filter((r) => !r.transaction_type).length,
    incomeTotals: [
      ...new Set(
        income.map((r) => r.original_currency).filter((c): c is string => !!c),
      ),
    ].map((currency) => ({
      currency,
      amount: sumDecimal(
        income
          .filter((r) => r.original_currency === currency)
          .map((r) => r.original_amount || "invalid"),
      ),
    })),
    refunds: include.filter((r) => r.transaction_type === "refund").length,
    repayments: rows.filter(
      (r) => r.kind === "repayment" || r.reason === "Not spending: repayment",
    ).length,
    skipped: rows.filter((r) => r.action === "skip").length,
    linked: rows.filter((r) => r.action === "link_existing").length,
    review: rows.filter((r) => needsReview(r, draft.warnings, confirmed))
      .length,
    totals: currencies.map((currency) => ({
      currency,
      amount: sumDecimal(
        spending
          .filter((r) => r.original_currency === currency)
          .map(
            (r) =>
              (r.transaction_type === "refund" ? "-" : "") +
              (r.original_amount || "invalid"),
          ),
      ),
    })),
  };
}
export function statementEdit(
  base: StatementDraft,
  draft: StatementDraft,
  version: number,
  confirmed: Set<string>,
  categories: Set<string>,
) {
  const original = new Map(base.lines.map((r) => [r.row_id, r]));
  const lines = draft.lines.map((row) => {
    const before = original.get(row.row_id)!;
    const edit: Record<string, unknown> = {
      row_id: row.row_id,
      action: row.action,
    };
    for (const field of editable)
      if (row[field] !== before[field])
        edit[field] = row[field] === "" ? null : (row[field] ?? null);
    if (row.category_id !== before.category_id || categories.has(row.row_id))
      edit.category_id = row.category_id || null;
    if (confirmed.has(row.row_id)) edit.confirm_facts = true;
    return edit;
  });
  const body: Record<string, unknown> = { expected_version: version, lines };
  for (const field of [
    "period_start",
    "period_end",
    "acknowledge_partial",
    "confirm_account_identity",
  ] as const)
    if (base[field] !== draft[field]) body[field] = draft[field];
  if (
    JSON.stringify(base.balance) !== JSON.stringify(draft.balance) &&
    draft.balance
  ) {
    const b = draft.balance;
    body.balance = {
      row_id: b.row_id,
      selected: b.selected,
      account_id: b.account_id,
      balance: b.balance,
      currency: b.currency,
      as_of: b.as_of,
      time_basis: b.time_basis,
      expected_account_version: b.expected_account_version,
      expected_latest_snapshot_id: b.expected_latest_snapshot_id,
      reuse_snapshot_id: b.reuse_snapshot_id || null,
      exclusion_reason: b.selected ? null : "本次只导入收支",
    };
  }
  return body;
}
