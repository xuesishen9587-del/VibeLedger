import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { BellRing, CheckCircle2 } from "lucide-react";
import { useApp } from "../lib/context";
import { Button } from "./ui";

export type ModelReport = {
  model: string;
  checked_at: string;
  catalog: "available" | "missing" | "unverified" | "not_configured";
  lifecycle: "no_date" | "scheduled" | "date_reached" | "review" | "unknown";
  shutdown: string | null;
  candidate: string | null;
  basis: "official" | "same_tier" | "flash" | null;
};

const Status = createContext<{
  data?: ModelReport;
  failed: boolean;
  loading: boolean;
  retry: () => void;
} | null>(null);

function warning(data: ModelReport) {
  if (data.catalog === "not_configured")
    return "尚未配置 Gemini，暂时只能手动记账。";
  if (data.catalog === "missing")
    return "当前密钥的可用模型列表中找不到该识别模型，请检查权限或更换模型。";
  if (data.lifecycle === "scheduled")
    return (
      "Google 最早可能于 " + data.shutdown + " 停用该模型，请提前验证替代方案。"
    );
  if (data.lifecycle === "date_reached")
    return "已到 Google 公布的最早停用日期，请尽快核对识别服务。";
  if (data.lifecycle === "review")
    return "Google 已更新该模型的服务说明，请核对是否需要迁移。";
  if (data.catalog === "unverified" || data.lifecycle === "unknown")
    return "暂时无法完整核实模型状态，稍后会重新检查。";
  return "";
}

function Details({ data }: { data: ModelReport }) {
  const { timezone } = useApp();
  const checked = new Date(data.checked_at).toLocaleString("zh-CN", {
    timeZone: timezone,
    hour12: false,
  });
  return (
    <div className="gemini-details">
      {data.shutdown && <p>公告最早停用日　{data.shutdown}</p>}
      {data.candidate ? (
        <>
          <p>
            建议验证　<strong>{data.candidate}</strong>
          </p>
          <p>
            {data.basis === "official"
              ? "Google 推荐的替代型号。"
              : data.basis === "same_tier"
                ? "当前目录中同系列的稳定候选。"
                : "同系列暂无合适型号，可评估其他 Flash 型号。"}
            切换前请核对费用，并用测试样本验证截图、草稿修订、余额和账单识别。
          </p>
        </>
      ) : (
        warning(data) && <p>暂未确认合适的替代型号。</p>
      )}
      <p>仅检查官方公告和模型目录，不发送账本数据，不自动切换。</p>
      <small>
        上次检查 {checked} ·{" "}
        <a
          href="https://aistudio.google.com/docs/deprecations"
          target="_blank"
          rel="noreferrer"
        >
          查看 Google 公告
        </a>
      </small>
    </div>
  );
}

export function GeminiMonitor({ children }: { children: ReactNode }) {
  const { api } = useApp();
  const [data, setData] = useState<ModelReport>();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let active = true;
    let pending = false;
    let last = 0;
    const check = async () => {
      if (document.hidden || pending || Date.now() - last < 10 * 60_000) return;
      pending = true;
      last = Date.now();
      setLoading(true);
      try {
        const next = await api.request<ModelReport>("/gemini/status");
        if (!next?.model || !next.checked_at) throw new Error();
        if (active) {
          setFailed(false);
          setData(next);
        }
      } catch {
        if (active) setFailed(true);
      } finally {
        pending = false;
        if (active) setLoading(false);
      }
    };
    void check();
    const timer = window.setInterval(check, 15 * 60_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [api, tick]);
  const issue = data && warning(data);
  return (
    <Status.Provider
      value={{ data, failed, loading, retry: () => setTick((t) => t + 1) }}
    >
      {issue && data && (
        <aside
          className="notice warning gemini-notice"
          aria-label="识别模型提醒"
        >
          <div role="status">
            <BellRing size={17} aria-hidden /> <strong>{data.model}</strong>{" "}
            {issue}
          </div>
          <details>
            <summary>查看详情与建议</summary>
            <Details data={data} />
          </details>
          {failed && <small>本次刷新失败，以上为上次检查结果。</small>}
        </aside>
      )}
      {children}
    </Status.Provider>
  );
}

export function GeminiSettings() {
  const status = useContext(Status);
  if (!status) return null;
  const { data, failed, retry, loading } = status;
  return (
    <section className="gemini-settings" aria-label="识别模型监测">
      <h3>识别模型监测</h3>
      {!data && loading && <p>正在检查模型状态…</p>}
      {data && (
        <>
          <p>
            <strong>{data.model}</strong>
          </p>
          <p>
            {warning(data) || (
              <>
                <CheckCircle2 size={16} aria-hidden /> 模型在可用目录中，Google
                暂未公布停用日期。
              </>
            )}
          </p>
          <Details data={data} />
        </>
      )}
      {failed && (
        <p>模型状态刷新失败，请稍后重试。{data && "当前显示上次结果。"}</p>
      )}
      <Button disabled={loading} onClick={retry}>
        刷新状态
      </Button>
      <small>正常时服务端每 6 小时更新一次，核对失败后 10 分钟可再查。</small>
    </section>
  );
}
