import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { BellRing, CheckCircle2, CircleAlert } from "lucide-react";
import { useApp } from "../lib/context";
import {
  accessText,
  catalogText,
  complete,
  lastCheck,
  rememberCheck,
  scheduleText,
  warning,
  type ModelReport,
} from "../lib/geminiMonitor";
import { Button } from "./ui";

const Status = createContext<{
  data?: ModelReport;
  previous?: ReturnType<typeof lastCheck>;
  failed: boolean;
  loading: boolean;
  retry: () => void;
} | null>(null);

function CheckRow({
  label,
  text,
  ok,
}: {
  label: string;
  text: string;
  ok: boolean;
}) {
  const Icon = ok ? CheckCircle2 : CircleAlert;
  return (
    <div>
      <dt>{label}</dt>
      <dd className={ok ? "confirmed" : "attention"}>
        <Icon aria-hidden size={16} />
        {text}
      </dd>
    </div>
  );
}

function formatTime(value: string, timezone: string) {
  return new Date(value).toLocaleString("zh-CN", {
    timeZone: timezone,
    hour12: false,
  });
}

function History() {
  const { timezone } = useApp();
  const status = useContext(Status);
  const last = status?.previous;
  if (!last) return null;
  return (
    <div className="gemini-history">
      <strong>上次完整核实 · {formatTime(last.checked_at, timezone)}</strong>
      <p>
        {last.model} 当时
        {last.catalog === "available" ? "在可用目录中" : "未确认可用"}，
        {scheduleText(last)}。
      </p>
      <small>仅供参考，当前状态以上方检查为准。</small>
    </div>
  );
}

function Details({ data }: { data: ModelReport }) {
  const { timezone } = useApp();
  const access = accessText(data);
  return (
    <div className="gemini-details">
      <dl className="gemini-checks">
        <CheckRow
          label="密钥访问"
          text={access}
          ok={
            data.access === "verified" ||
            data.catalog === "available" ||
            data.catalog === "missing"
          }
        />
        <CheckRow
          label="模型能力"
          text={catalogText(data)}
          ok={data.catalog === "available"}
        />
        <CheckRow
          label="停用公告"
          text={scheduleText(data)}
          ok={data.lifecycle === "no_date"}
        />
      </dl>
      {!complete(data) && <History />}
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
        (data.catalog === "missing" ||
          data.lifecycle === "scheduled" ||
          data.lifecycle === "date_reached" ||
          data.lifecycle === "review") && <p>暂未确认合适的替代型号。</p>
      )}
      <small>
        仅查询公告和目录，不测试实际识别，不发送账本数据，不自动切换。
      </small>
      <small>
        上次检查 {formatTime(data.checked_at, timezone)} ·{" "}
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
  const [previous, setPrevious] = useState(() => lastCheck(api.subject));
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
        if (
          !next?.model ||
          !Number.isFinite(Date.parse(next.checked_at)) ||
          !next.catalog ||
          !next.lifecycle
        )
          throw new Error();
        if (active) {
          if (complete(next)) {
            setPrevious(rememberCheck(api.subject, next));
          }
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
      value={{
        data,
        previous: data && previous?.model !== data.model ? undefined : previous,
        failed,
        loading,
        retry: () => setTick((t) => t + 1),
      }}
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
          <strong className="gemini-model">{data.model}</strong>
          {failed && <p role="status">本次刷新失败，以下为上次检查结果。</p>}
          <Details data={data} />
        </>
      )}
      {failed && !data && (
        <>
          <p role="status">模型状态刷新失败，请稍后重试。</p>
          <History />
        </>
      )}
      <Button disabled={loading} onClick={retry}>
        刷新状态
      </Button>
      <small>
        正常结果保留 6 小时，未核实的结果保留 10
        分钟。刷新会读取服务端已有结果。
      </small>
    </section>
  );
}
