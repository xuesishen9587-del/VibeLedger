const messages: Record<string, string> = {
  UNAUTHORIZED: "登录已过期，请重新登录后继续。",
  FORBIDDEN: "这个账号暂时无法访问家庭账本。",
  BACKEND_UNAVAILABLE: "暂时连不上账本，请稍后重试。",
  NETWORK: "网络中断，保存结果还不确定。请先查询或重试原操作。",
  INVALID_REQUEST: "请检查填写的内容后再试。",
  DBS_STATEMENT_MISMATCH:
    "DBS 新币明细未能与账单日期、跨页余额或收支汇总核对一致。请使用完整的原始月结单。",
  INVALID_AMOUNT: "请填写大于零的金额，并检查小数位。",
  INVALID_CURRENCY: "请选择支持的币种。",
  INCOME_ALREADY_RECORDED: "本月已有收入，请重新加载后核对。",
  INCOME_CATEGORY_REQUIRED: "请在设置中启用并选择收入分类。",
  CAPTURE_CONFLICT_INTENT:
    "收支性质有冲突，请核对。家庭内部转账和还款不计收入。",
  INVALID_DATE: "请检查日期，不能晚于今天。",
  UNCERTAIN_DATE: "请核对截图上的交易日期。",
  UNCERTAIN_AMOUNT: "请核对实际支付金额。",
  UNCERTAIN_CURRENCY: "请核对支付币种。",
  EXPENSE_INTENT_UNCERTAIN: "请核对这笔交易的性质。",
  PAYMENT_MODE_REQUIRED: "请选择一次性或分期付款。",
  INSTALLMENT_ACTION_REQUIRED: "请选择分期的记账方式。",
  INVALID_IMAGE_PAYLOAD: "截图无法读取，请选择 10 MB 以内的 PNG 或 JPEG 图片。",
  DRAFT_CHANGED: "这份草稿已更新，请重新载入后核对。",
  ROW_VERSION_CONFLICT: "这条记录刚刚被修改了，请重新载入后核对。",
  BALANCE_CHANGED: "这个账户有了新的余额，请重新载入后核对。",
  SNAPSHOT_TIME_CONFLICT: "同一时间已有余额，请选择复用或修改已有记录。",
  STATEMENT_ACCOUNT_MISMATCH: "请确认账单属于所选账户。",
  PARTIAL_STATEMENT: "部分页面可能没有识别完整，请核对账单。",
  STATEMENT_PERIOD_REQUIRED: "请补充正确的账单起止日期。",
  STATEMENT_LINE_UNCERTAIN: "请核对这笔的金额、日期和性质。",
  STATEMENT_DATE_OUTSIDE_PERIOD:
    "交易日跨期且缺少银行入账日。请打开此笔，核对后单独确认。",
  STATEMENT_POSTING_MISMATCH:
    "银行入账日不在本期，或早于交易日。请核对账期和原单日期。",
  MARI_STATEMENT_MISMATCH:
    "MariBank 明细与账单页码、日期或收支汇总不符，或包含暂不支持的账单项目。请检查原始月结单。",
  STATEMENT_CASHBACK_CATEGORY:
    "请启用唯一的「信用卡返现」支出分类，返现按退款抵减支出。",
  POSSIBLE_DUPLICATE: "可能已经记过，请核对已有记录。",
  CAPTURE_CONFLICT_ACCOUNT: "支付账户信息有冲突，请核对实际扣款账户。",
  CAPTURE_CONFLICT_CATEGORY:
    "备注或以往纠正中有多个分类，请核对这笔消费的用途。",
  CAPTURE_CONFLICT_AMOUNT: "备注和截图金额不一致，请核对实际付款金额。",
  CAPTURE_CONFLICT_CURRENCY: "备注和截图币种不一致，请核对原币。",
  CAPTURE_CONFLICT_DATE: "备注和截图日期不一致，请核对消费日期。",
  MISSING_ACCOUNT: "支付账户未识别，可在保存后补充。",
  CATEGORY_UNCERTAIN: "分类暂未确定，可在保存后补充。",
  REFUND_NOTE_REQUIRED: "请补充这笔退款的说明。",
  INVALID_CATEGORY: "请选择可用的分类。",
  SKIP_REASON_REQUIRED: "请说明为什么跳过。",
  STATEMENT_PASSWORD_REQUIRED: "这份 PDF 有密码，请填写后重试。",
  STATEMENT_PASSWORD_INVALID: "PDF 密码不正确，请重新填写。",
  STATEMENT_LIMIT_EXCEEDED: "请使用 20 MiB 以内、最多 50 页的 PDF。",
  STATEMENT_PARSE_FAILED: "这次没能读懂账单，请稍后重试。",
  STATEMENT_ALREADY_IMPORTED: "这份账单已经上传过，请查看已有结果。",
  STATEMENT_ALREADY_UPLOADED: "这份账单已经上传过，请查看已有结果。",
  STATEMENT_IMPORT_DISABLED: "请在账户设置中开启账单导入。",
  BALANCE_EVIDENCE_UNCERTAIN: "请核对余额金额、日期和包含范围。",
  ACCOUNT_SCOPE_MISMATCH: "请检查这份余额是否包含了其他账户。",
  IMPORT_CHANGED: "相关记录已发生变化，请重新载入后核对。",
  INVESTMENT_PAIR_CHANGED: "这段时间的余额已改变，请重新载入。",
  INVALID_BALANCE: "请检查余额金额和小数位，零余额也可以保存。",
  EMPTY_IMPORT: "请至少选择一笔交易或一条余额。",
  REQUEST_NOT_FOUND: "暂时还查不到结果，请稍后再查，或取消本次上传。",
  STORAGE_UNAVAILABLE: "浏览器无法保存登录或重试信息，请允许本站使用本地存储。",
};
export function errorMessage(code: string, fallback?: string) {
  return (
    messages[code] || fallback || "这项操作尚未完成，请检查相关内容或稍后重试。"
  );
}
export class ApiError extends Error {
  constructor(
    public code: string,
    public status = 0,
    public details: Record<string, unknown> = {},
  ) {
    super(errorMessage(code));
  }
}
