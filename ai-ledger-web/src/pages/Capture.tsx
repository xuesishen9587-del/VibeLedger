import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  Images,
  Plus,
  ScanLine,
  ShieldCheck,
  X,
} from "lucide-react";
import { Button, Heading, Modal } from "../components/ui";
import { useApp } from "../lib/context";
import { ApiError, errorMessage } from "../lib/errors";
import { kindLabel, incomeCategory } from "../lib/format";
import {
  byKey,
  encode,
  recover,
  remember,
  resolved,
  resultOf,
  selectable,
  storedKeys,
  type Entry,
  type Result,
} from "../lib/capture";
import { CaptureEditor } from "./Review";
import "./capture.css";

const labels: Record<Entry["stage"], string> = {
  local: "待识别",
  unknown: "结果待查询",
  missing: "还未查到",
  processing: "仍在识别",
  needs_confirmation: "待核对",
  committed: "已保存",
  rejected: "未入账",
  failed: "识别失败",
};

function Thumbnail({ file, number }: { file: File; number: number }) {
  const [src, setSrc] = useState("");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return (
    <>
      <button
        className="capture-thumb"
        aria-label={"放大第 " + number + " 张截图"}
        onClick={() => setOpen(true)}
      >
        {src && <img src={src} loading="lazy" alt="" />}
      </button>
      {open && (
        <Modal
          title={"第 " + number + " 张截图"}
          onClose={() => setOpen(false)}
        >
          <img src={src} style={{ width: "100%" }} alt="待核对的消费截图" />
        </Modal>
      )}
    </>
  );
}

export default function CapturePage() {
  const { api, refresh } = useApp();
  const [items, setItems] = useState<Entry[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState("");
  const [progress, setProgress] = useState("");
  const [editor, edit] = useState<Entry>();
  const [cancel, setCancel] = useState<Entry>();
  const picker = useRef<HTMLInputElement>(null);
  const running = useRef(false);
  const active = useRef(true);
  const waiting = items.filter((i) => i.stage === "local");
  const selected = items.filter((i) => i.checked && selectable(i.result));
  const drafts = items.filter((i) => i.stage === "needs_confirmation");
  const saved = items.filter((i) => i.stage === "committed").length;
  const completed = items.filter(resolved);
  const eligible = drafts.filter((i) => selectable(i.result));
  const patch = (key: string, changes: Partial<Entry>) =>
    setItems((old) =>
      old.map((i) => (i.key === key ? { ...i, ...changes } : i)),
    );

  function add(files: File[]) {
    const valid = files.filter(
      (f) =>
        ["image/jpeg", "image/png"].includes(f.type) &&
        f.size > 0 &&
        f.size <= 10 * 1024 * 1024,
    );
    setMessage(
      valid.length === files.length
        ? ""
        : files.length -
            valid.length +
            " 张未添加。请选择每张 10 MB 以内的 PNG 或 JPEG 截图。",
    );
    const entries = valid.map((file) => ({
      file,
      key: crypto.randomUUID(),
      stage: "local" as const,
      note: "",
    }));
    setItems((old) => [...old, ...entries]);
  }

  function remove(entries: Entry[]) {
    try {
      for (const e of entries)
        if (e.stage !== "local") remember(api, e.key, false);
      setItems((old) => old.filter((i) => !entries.includes(i)));
    } catch {
      setMessage(errorMessage("STORAGE_UNAVAILABLE"));
    }
  }

  function prepareAgain(entry: Entry) {
    if (!entry.file || entry.stage !== "failed") return;
    try {
      remember(api, entry.key, false);
    } catch {
      setMessage(errorMessage("STORAGE_UNAVAILABLE"));
      return;
    }
    patch(entry.key, {
      key: crypto.randomUUID(),
      stage: "local",
      result: undefined,
      error: "",
    });
  }

  async function upload(item: Entry): Promise<Partial<Entry>> {
    const file = item.file!;
    let base64;
    try {
      base64 = await encode(file);
    } catch {
      return { error: "无法读取这张截图，请移除后重新选择。" };
    }
    if (!active.current) return {};
    try {
      remember(api, item.key, true);
    } catch {
      return { error: errorMessage("STORAGE_UNAVAILABLE") };
    }
    const result = await api.request<Result>("/expenses/preview", {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: item.key,
        captured_at: new Date().toISOString(),
        note: item.note.trim() || null,
        image: { mime_type: file.type, base64 },
      }),
    });
    return resultOf(result, true);
  }

  // Await each receipt before advancing. A lost response only triggers a lookup.
  async function run(
    queue: Entry[],
    action: "识别" | "查询" | "保存" | "取消",
  ) {
    if (running.current || !queue.length) return;
    running.current = true;
    setMessage("");
    try {
      for (const [index, item] of queue.entries()) {
        if (!active.current) break;
        setBusy(item.key);
        setProgress("正在" + action + " " + (index + 1) + " / " + queue.length);
        let changes: Partial<Entry>;
        try {
          if (action === "识别") changes = await upload(item);
          else if (action === "查询") changes = await recover(api, item);
          else {
            const path =
              action === "取消"
                ? byKey(item) + "/cancel"
                : "/ingestion-requests/" + item.result!.request_id + "/confirm";
            changes = resultOf(
              await api.request<Result>(path, {
                method: "POST",
                body:
                  action === "取消"
                    ? undefined
                    : JSON.stringify({
                        expected_version: item.result!.row_version,
                      }),
              }),
            );
          }
        } catch (e) {
          changes = await recover(api, item);
          if (e instanceof ApiError && e.code === "INVALID_IMAGE_PAYLOAD")
            changes.error = e.message;
          if (action === "保存" && changes.stage === "needs_confirmation")
            changes.error = "草稿或保存状态有变化，请重新核对。";
        }
        if (active.current) patch(item.key, changes);
      }
    } finally {
      running.current = false;
      if (active.current) {
        setBusy("");
        setProgress("");
        refresh();
      }
    }
  }

  useEffect(() => {
    active.current = true;
    try {
      const previous: Entry[] = storedKeys(api).map((key) => ({
        key,
        note: "",
        stage: "unknown",
      }));
      setItems(previous);
      void run(previous, "查询");
    } catch {
      setMessage(errorMessage("STORAGE_UNAVAILABLE"));
    }
    return () => {
      active.current = false;
    };
  }, [api]);

  useEffect(() => {
    if (!waiting.length && !busy) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    const leave = (event: MouseEvent) => {
      if (
        (event.target as Element)?.closest("a[href^='#/']") &&
        !window.confirm(
          "离开会停止队列，尚未上传的截图和备注将清除。已提交的请求可回来查询。",
        )
      )
        event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", leave, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", leave, true);
    };
  }, [waiting.length, busy]);

  const pick = (
    <Button
      kind={items.length ? "" : "primary"}
      disabled={!!busy}
      onClick={() => picker.current?.click()}
    >
      {items.length ? <Plus size={17} /> : <Images size={19} />}
      {items.length ? "添加截图" : "选择截图"}
    </Button>
  );
  const lock = !!busy;
  return (
    <div className="capture">
      <Heading title="截图记账" actions={items.length ? pick : null}>
        可识别消费、收入和退款，每张记一笔。
      </Heading>
      <input
        type="file"
        ref={picker}
        hidden
        multiple
        accept="image/jpeg,image/png"
        aria-label="选择消费截图"
        disabled={lock}
        onChange={(e) => {
          add(Array.from(e.target.files || []));
          e.target.value = "";
        }}
      />
      {message && (
        <p className="notice warning" role="alert">
          {message}
        </p>
      )}
      {!items.length ? (
        <section className="capture-welcome">
          <div className="capture-art" aria-hidden="true">
            <span />
            <span />
            <span>
              <ScanLine size={32} strokeWidth={1.6} />
            </span>
          </div>
          <h2>从相册选一张或多张</h2>
          <p>可逐张写备注，例如“旅行，花呗支付”或“工资到账”。</p>
          {pick}
          <small>PNG 或 JPEG，每张最多 10 MB</small>
        </section>
      ) : (
        <>
          <div className="capture-overview">
            <strong aria-live="polite">
              {progress ||
                "共 " + items.length + " 张 · 已保存 " + saved + " 笔"}
            </strong>
            {eligible.length > 0 && (
              <button
                className="capture-text"
                disabled={lock}
                onClick={() => {
                  const checked = selected.length !== eligible.length;
                  setItems((old) =>
                    old.map((i) =>
                      selectable(i.result) ? { ...i, checked } : i,
                    ),
                  );
                }}
              >
                {selected.length === eligible.length
                  ? "取消全选"
                  : "全选可保存项"}
              </button>
            )}
          </div>
          {drafts.length > 0 && (
            <p className="capture-help">
              收入、退款、疑似重复或有冲突的记录需逐笔核对。未勾选的草稿保留在待处理。
            </p>
          )}
          <div className="capture-list">
            {items.map((item, index) => {
              const n = index + 1;
              const result = item.result;
              const d = result?.draft;
              const pending = item.stage === "needs_confirmation";
              const ready = pending && selectable(result);
              const local = item.stage === "local";
              const unresolved = ["missing", "unknown", "processing"].includes(
                item.stage,
              );
              return (
                <article
                  className={"capture-item " + (item.checked ? "marked" : "")}
                  key={item.key}
                >
                  <div className="capture-side">
                    {item.file ? (
                      <Thumbnail file={item.file} number={n} />
                    ) : (
                      <ScanLine size={26} />
                    )}
                    {ready && (
                      <label className="capture-choice">
                        <input
                          type="checkbox"
                          aria-label={"保存第 " + n + " 笔"}
                          disabled={lock}
                          checked={!!item.checked}
                          onChange={(e) =>
                            patch(item.key, { checked: e.target.checked })
                          }
                        />
                        选中
                      </label>
                    )}
                  </div>
                  <div className="capture-detail">
                    <div className="capture-line">
                      <strong>第 {n} 张</strong>
                      <span
                        className={
                          "capture-state " +
                          (ready || item.stage === "committed" ? "good" : "")
                        }
                      >
                        {busy === item.key
                          ? "处理中…"
                          : ready
                            ? "可保存"
                            : labels[item.stage]}
                      </span>
                      {local && (
                        <button
                          className="capture-remove"
                          aria-label={"移除第 " + n + " 张"}
                          disabled={lock}
                          onClick={() => remove([item])}
                        >
                          <X size={18} />
                        </button>
                      )}
                    </div>
                    {local && (
                      <textarea
                        rows={2}
                        disabled={lock}
                        maxLength={2000}
                        value={item.note}
                        onChange={(e) =>
                          patch(item.key, { note: e.target.value })
                        }
                        placeholder="备注（可选）用途、分类、账户…"
                        aria-label={"第 " + n + " 张备注"}
                      />
                    )}
                    {pending && d && (
                      <>
                        <div className="capture-money">
                          {kindLabel[d.intent] || "待确认"}{" "}
                          {["cash_income", "refund"].includes(d.intent) && "+"}
                          {d.original_amount || "金额待填"}{" "}
                          {d.original_currency}
                        </div>
                        <strong>
                          {d.expense_content || d.merchant || (d.intent === "cash_income" ? "收入来源待补充" : "用途待补充")}
                        </strong>
                        {d.merchant && d.expense_content && <p>{d.merchant}</p>}
                        <p>
                          {d.occurred_on || "请补填交易日期"} ·{" "}
                          {d.from_account?.name || "账户待补充"}
                        </p>
                        <p>
                          {d.intent === "cash_income" && d.category?.name ? incomeCategory(d.category.name) : d.category?.name || "待分类"}
                          {Object.keys(d.learned || {}).length > 0 &&
                            " · 参考以往纠正"}
                        </p>
                        {d.remarks && (
                          <p className="capture-note">{d.remarks}</p>
                        )}
                        {result.warnings.map((w) => (
                          <p className="capture-warn" key={w.code}>
                            {w.code === "MISSING_ACCOUNT" && ["cash_income", "refund"].includes(d.intent)
                              ? "收款账户未识别，可在保存后补充。" : errorMessage(w.code)}
                          </p>
                        ))}
                        <button
                          className="capture-text"
                          disabled={lock}
                          onClick={() => edit(item)}
                        >
                          {ready ? "修改或放弃" : "单独核对"}
                          <ChevronRight size={15} />
                        </button>
                      </>
                    )}
                    {resolved(item) && (
                      <p className="capture-outcome">
                        {item.stage === "failed"
                          ? "本次未入账，可重新选择这张截图。"
                          : item.stage === "rejected"
                            ? result?.display_summary && /退款|转账|还款/.test(result.display_summary)
                              ? result.display_summary
                              : "本次未入账。"
                            : result?.display_summary || "已保存到收支明细。"}
                      </p>
                    )}
                    {item.error && <p className="capture-warn">{item.error}</p>}
                    {item.stage === "failed" && item.file && (
                      <button
                        className="capture-text"
                        disabled={lock}
                        onClick={() => prepareAgain(item)}
                      >
                        放回待识别列表
                      </button>
                    )}
                    {unresolved && (
                      <>
                        <p>请先查询原请求，避免重复上传。</p>
                        <button
                          className="capture-text"
                          disabled={lock}
                          onClick={() => void run([item], "查询")}
                        >
                          重新查询
                        </button>
                        {item.stage !== "unknown" && (
                          <button
                            className="capture-text"
                            disabled={lock}
                            onClick={() => setCancel(item)}
                          >
                            取消原请求
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
          <div className="capture-end">
            {completed.length > 0 && (
              <button
                className="capture-text"
                disabled={lock}
                onClick={() => remove(completed)}
              >
                清除已结束项
              </button>
            )}
            {drafts.length > 0 && (
              <button
                className="capture-text"
                disabled={lock}
                onClick={() => remove(drafts)}
              >
                留到网页待处理
              </button>
            )}
          </div>
        </>
      )}
      <div className="capture-privacy">
        <ShieldCheck size={18} />
        <span>
          点击识别后，截图和备注会逐张发送给
          Gemini。账本不保存原图。请保持页面打开，未上传的内容不会保留。
        </span>
      </div>
      {(waiting.length > 0 || eligible.length > 0 || busy) && (
        <div className="capture-bar">
          {busy ? (
            <strong role="status">{progress}，请保持页面打开</strong>
          ) : (
            <>
              {waiting.length > 0 && (
                <Button
                  kind="primary"
                  onClick={() => void run(waiting, "识别")}
                >
                  <ScanLine size={17} />
                  开始识别 {waiting.length} 张
                </Button>
              )}
              {eligible.length > 0 && (
                <Button
                  kind="primary"
                  disabled={!selected.length}
                  onClick={() => void run(selected, "保存")}
                >
                  <Check size={17} />
                  确认保存 {selected.length} 笔
                </Button>
              )}
            </>
          )}
        </div>
      )}
      {editor?.result && (
        <CaptureEditor
          receipt={editor.result}
          onClose={() => {
            edit(undefined);
            void run([editor], "查询");
          }}
        />
      )}
      {cancel && (
        <Modal title="取消原请求？" onClose={() => setCancel(undefined)}>
          <p>
            如果请求刚刚到达，尚未入账的草稿也会被放弃。已经保存的记录不受影响。
          </p>
          <Button
            kind="danger"
            onClick={() => {
              setCancel(undefined);
              void run([cancel], "取消");
            }}
          >
            确认取消请求
          </Button>
        </Modal>
      )}
    </div>
  );
}
