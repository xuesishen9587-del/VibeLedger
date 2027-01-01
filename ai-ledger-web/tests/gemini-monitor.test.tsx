import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { GeminiMonitor, GeminiSettings } from "../src/components/GeminiMonitor";
import { Api } from "../src/lib/api";
import { AppContext } from "../src/lib/context";

const healthy = {
  model: "gemini-3.5-flash-lite",
  lifecycle: "no_date",
  catalog: "available",
  checked_at: "2026-12-15T00:12:00Z",
};

function show(overrides = {}, subject = "test") {
  const api = new Api(subject, async () => null);
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValue({ ...healthy, ...overrides });
  render(
    <AppContext.Provider
      value={{
        accounts: [],
        categories: [],
        revision: 0,
        timezone: "Asia/Singapore",
        refresh: vi.fn(),
        notify: vi.fn(),
        api,
      }}
    >
      <GeminiMonitor>
        <h1>家庭账本</h1>
        <GeminiSettings />
      </GeminiMonitor>
    </AppContext.Provider>,
  );
  return request;
}

it("keeps healthy checks quiet and displays the active model in settings", async () => {
  const request = show();
  expect(await screen.findByText(/暂未公布停用日期/)).toBeVisible();
  expect(screen.getByText("可访问模型目录")).toBeVisible();
  expect(screen.getByText("目录显示支持内容生成")).toBeVisible();
  expect(screen.queryByLabelText("识别模型提醒")).toBeNull();
  expect(request).toHaveBeenCalledWith("/gemini/status");
  expect(request).toHaveBeenCalledTimes(1);
});

it("keeps a warning on refresh errors, then clears it after recovery", async () => {
  const request = show({ catalog: "missing" });
  const user = userEvent.setup();
  const notice = await screen.findByLabelText("识别模型提醒");
  expect(notice).toHaveTextContent("找不到");
  request.mockRejectedValueOnce(new Error("private diagnostic"));
  await user.click(screen.getByRole("button", { name: "刷新状态" }));
  expect(await within(notice).findByText(/本次刷新失败/)).toBeVisible();
  expect(screen.queryByText(/private diagnostic/)).toBeNull();
  expect(screen.getByText("家庭账本")).toBeVisible();
  request.mockResolvedValueOnce(healthy);
  await user.click(screen.getByRole("button", { name: "刷新状态" }));
  expect(await screen.findByText(/暂未公布停用日期/)).toBeVisible();
  expect(screen.queryByLabelText("识别模型提醒")).toBeNull();
});

it("distinguishes uncertain metadata from model shutdown", async () => {
  show({ catalog: "unverified", lifecycle: "unknown" });
  const notice = await screen.findByLabelText("识别模型提醒");
  expect(notice).toHaveTextContent("暂时无法完整核实");
  expect(notice).not.toHaveTextContent("已到");
});

it("separates a directory denial from announcement and network errors", async () => {
  const request = show({
    access: "denied",
    catalog: "unverified",
    catalog_issue: "permission",
  });
  const alert = await screen.findByLabelText("识别模型提醒");
  const panel = screen.getByLabelText("识别模型监测");
  expect(alert).toHaveTextContent("请核对密钥和权限");
  expect(panel).toHaveTextContent("暂未公布停用日期");
  expect(panel).not.toHaveTextContent("替代型号");
  const user = userEvent.setup();
  request.mockResolvedValueOnce({
    ...healthy,
    lifecycle: "unknown",
    schedule_issue: "timeout",
  });
  await user.click(within(panel).getByText("刷新状态"));
  expect(alert).toHaveTextContent("停用公告核实失败（连接超时）");
  expect(panel).toHaveTextContent("可访问模型目录");
  expect(panel).toHaveTextContent("目录显示支持内容生成");
  request.mockResolvedValueOnce({
    ...healthy,
    catalog: "unverified",
    catalog_issue: "invalid_response",
  });
  await user.click(within(panel).getByText("刷新状态"));
  expect(alert).toHaveTextContent("模型目录核实失败（返回格式无法解析）");
});

it("keeps one verified summary per login across reloads, scoped to the same model", async () => {
  const request = show({ access: "verified", extra: "private diagnostic" });
  await screen.findByText("可访问模型目录");
  const user = userEvent.setup();
  const panel = screen.getByLabelText("识别模型监测");
  const partial = {
    catalog: "unverified",
    access: "verified",
    catalog_issue: "methods_unknown",
    checked_at: "2026-12-16T00:12:00Z",
  };
  request.mockResolvedValueOnce({ ...healthy, ...partial });
  await user.click(within(panel).getByText("刷新状态"));
  expect(panel).toHaveTextContent("上次完整核实");
  expect(panel).toHaveTextContent("未提供该型号的生成能力");
  expect(localStorage.getItem("vl-model-check:test")).not.toMatch(
    /private|methods_unknown|2026-12-16/,
  );
  cleanup();
  show(partial, "other");
  await screen.findByLabelText("识别模型提醒");
  expect(screen.queryByText(/上次完整核实/)).toBeNull();
  cleanup();
  show({ ...partial, model: "gemini-3.8-flash" });
  await screen.findByLabelText("识别模型提醒");
  expect(screen.queryByText(/上次完整核实/)).toBeNull();
  cleanup();
  const nextRequest = show(partial);
  await screen.findByLabelText("识别模型提醒");
  const nextPanel = screen.getByLabelText("识别模型监测");
  expect(nextPanel).toHaveTextContent(/上次完整核实.*2026\/12\/15/);
  nextRequest.mockResolvedValueOnce(healthy);
  await user.click(within(nextPanel).getByText("刷新状态"));
  expect(nextPanel).not.toHaveTextContent("上次完整核实");
  expect(screen.queryByLabelText("识别模型提醒")).toBeNull();
});

it("keeps showing live status when browser storage is unavailable", async () => {
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error();
  });
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error();
    });
  try {
    const request = show();
    await screen.findByText("可访问模型目录");
    request.mockResolvedValueOnce({
      ...healthy,
      lifecycle: "unknown",
      schedule_issue: "network",
    });
    await userEvent.setup().click(screen.getByText("刷新状态"));
    expect(screen.getByLabelText("识别模型监测")).toHaveTextContent(
      "上次完整核实",
    );
  } finally {
    read.mockRestore();
    write.mockRestore();
  }
});
