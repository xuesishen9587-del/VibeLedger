const reasons = {
  timeout: "连接超时",
  network: "网络连接失败",
  permission: "访问被拒绝",
  rejected: "请求被拒绝",
  rate_limited: "请求过于频繁",
  service: "服务暂时不可用",
  invalid_response: "返回格式无法解析",
  incomplete: "未能读取全部目录页",
  methods_unknown: "未提供该型号的生成能力",
  unsupported: "该型号不支持内容生成",
  not_listed: "公告中未找到该型号",
};

export type ModelReport = {
  model: string;
  checked_at: string;
  catalog: "available" | "missing" | "unverified" | "not_configured";
  lifecycle: "no_date" | "scheduled" | "date_reached" | "review" | "unknown";
  shutdown: string | null;
  candidate: string | null;
  basis: "official" | "same_tier" | "flash" | null;
  // Optional during a rolling deployment with an older API.
  access?: "verified" | "denied" | "unknown" | "not_configured";
  catalog_issue?: keyof typeof reasons | null;
  schedule_issue?: keyof typeof reasons | null;
};

type Summary = Pick<
  ModelReport,
  "model" | "checked_at" | "catalog" | "lifecycle" | "shutdown"
>;

export function accessText(data: ModelReport) {
  if (data.catalog === "not_configured") return "未配置";
  if (data.access === "denied") return "目录访问被拒绝，请核对密钥和权限";
  if (
    data.access === "verified" ||
    data.catalog === "available" ||
    data.catalog === "missing"
  )
    return "可访问模型目录";
  return "暂未核实";
}

export function catalogText(
  data: Summary & Pick<ModelReport, "catalog_issue">,
) {
  if (data.catalog === "available") return "目录显示支持内容生成";
  if (data.catalog === "not_configured") return "未检查";
  if (data.catalog === "missing" && !data.catalog_issue)
    return "目录中找不到该型号";
  return (data.catalog_issue && reasons[data.catalog_issue]) || "暂未核实";
}

export function scheduleText(
  data: Summary & Pick<ModelReport, "schedule_issue">,
) {
  switch (data.lifecycle) {
    case "no_date":
      return "暂未公布停用日期";
    case "scheduled":
      return "最早可能于 " + data.shutdown + " 停用";
    case "date_reached":
      return "已到最早停用日 " + data.shutdown;
    case "review":
      return "服务说明有变化，请核对公告";
    default:
      if (data.catalog === "not_configured") return "未检查";
      return (
        (data.schedule_issue && reasons[data.schedule_issue]) || "暂未核实"
      );
  }
}

export function warning(data: ModelReport) {
  if (data.catalog === "not_configured")
    return "尚未配置 Gemini，暂时只能手动记账。";
  if (
    data.lifecycle === "date_reached" ||
    data.lifecycle === "scheduled" ||
    data.lifecycle === "review"
  )
    return "Google 公告显示" + scheduleText(data) + "。请核对迁移安排。";
  if (data.catalog === "missing")
    return catalogText(data) + "，请核对模型配置。";
  if (data.access === "denied") return accessText(data) + "。";
  if (data.catalog === "unverified" && data.catalog_issue)
    return "模型目录核实失败（" + catalogText(data) + "）。";
  if (data.lifecycle === "unknown" && data.schedule_issue)
    return "停用公告核实失败（" + scheduleText(data) + "）。";
  if (data.catalog === "unverified" || data.lifecycle === "unknown")
    return "暂时无法完整核实模型状态，稍后会重新检查。";
  return "";
}

// Save only public status metadata, never recommendations, errors, or account data.
export function complete(data: Summary) {
  return (
    (data.catalog === "available" || data.catalog === "missing") &&
    (data.lifecycle === "no_date" ||
      ((data.lifecycle === "scheduled" || data.lifecycle === "date_reached") &&
        /^\d{4}-\d\d-\d\d$/.test(data.shutdown || "")))
  );
}

export function lastCheck(subject: string): Summary | undefined {
  try {
    const data = JSON.parse(
      localStorage.getItem("vl-model-check:" + subject) || "null",
    );
    if (
      data &&
      typeof data.model === "string" &&
      /^gemini-[a-z0-9.-]{1,90}$/.test(data.model) &&
      typeof data.checked_at === "string" &&
      Number.isFinite(Date.parse(data.checked_at)) &&
      complete(data)
    )
      return data;
  } catch {
    // Storage is optional, including in private browsing.
  }
}

export function rememberCheck(subject: string, data: ModelReport) {
  const { model, checked_at, catalog, lifecycle, shutdown } = data;
  // Different Cloud Run instances may reply from caches of different ages.
  const previous = lastCheck(subject);
  if (
    previous?.model === model &&
    Date.parse(previous.checked_at) >= Date.parse(checked_at)
  )
    return previous;
  const summary = { model, checked_at, catalog, lifecycle, shutdown };
  try {
    localStorage.setItem("vl-model-check:" + subject, JSON.stringify(summary));
  } catch {
    // The current tab can still retain the last successful result.
  }
  return summary;
}
