import type { Api } from "./api";
import { ApiError } from "./errors";
import type { Receipt } from "../types";
import type { ExpenseDraft } from "../pages/Review";

export type Result = Receipt<ExpenseDraft> & {
  confirmation_ready: boolean;
  next_action: string;
  display_summary: string;
};
export type Entry = {
  key: string;
  file?: File;
  note: string;
  stage:
    | "local"
    | "unknown"
    | "missing"
    | "processing"
    | "needs_confirmation"
    | "committed"
    | "rejected"
    | "failed";
  result?: Result;
  checked?: boolean;
  error?: string;
};

export function selectable(r?: Result) {
  return (
    r?.status === "needs_confirmation" &&
    r.confirmation_ready === true &&
    r.next_action === "confirm" &&
    Number.isInteger(r.row_version) &&
    r.draft.payment_mode === "one_off" &&
    r.draft.intent === "expense" &&
    Boolean(
      r.draft.occurred_on &&
      r.draft.original_amount &&
      r.draft.original_currency,
    ) &&
    !r.draft.duplicate_ids?.length &&
    r.warnings.every((w) =>
      ["MISSING_ACCOUNT", "CATEGORY_UNCERTAIN"].includes(w.code),
    )
  );
}

export function resolved(entry: Entry) {
  return ["committed", "rejected", "failed"].includes(entry.stage);
}

// Persist only random keys. Never pass screenshots or notes through Api.command.
const slot = (api: Api) => "vl-capture:" + api.subject;
export function storedKeys(api: Api): string[] {
  const keys = JSON.parse(sessionStorage.getItem(slot(api)) || "[]");
  if (
    !Array.isArray(keys) ||
    keys.some((k) => typeof k !== "string" || !/^[a-f0-9-]{36}$/.test(k))
  )
    throw new ApiError("STORAGE_UNAVAILABLE");
  return keys;
}
export function remember(api: Api, key: string, keep: boolean) {
  const keys = storedKeys(api).filter((k) => k !== key);
  if (keep) keys.push(key);
  sessionStorage.setItem(slot(api), JSON.stringify(keys));
}

export function encode(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = () => reject(new Error());
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.readAsDataURL(file);
  });
}

export const byKey = (item: Entry) => "/ingestion-requests/by-key/" + item.key;
export async function recover(api: Api, item: Entry): Promise<Partial<Entry>> {
  try {
    return resultOf(await api.request<Result>(byKey(item)));
  } catch (e) {
    if (
      e instanceof ApiError &&
      e.status === 404 &&
      e.code === "REQUEST_NOT_FOUND"
    )
      return { stage: "missing", checked: false, result: undefined };
    return { stage: "unknown", checked: false, result: undefined };
  }
}
export function resultOf(result: Result, select = false): Partial<Entry> {
  const status = result.status;
  if (
    status !== "processing" &&
    status !== "needs_confirmation" &&
    status !== "committed" &&
    status !== "rejected" &&
    status !== "failed"
  )
    throw new Error();
  if (
    status === "needs_confirmation" &&
    (!result.draft ||
      !result.request_id ||
      !Array.isArray(result.warnings) ||
      !Number.isInteger(result.row_version))
  )
    throw new Error();
  return {
    stage: status,
    result,
    checked: select && selectable(result),
    error: "",
  };
}
