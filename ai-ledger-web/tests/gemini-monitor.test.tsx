import { render, screen, within } from "@testing-library/react";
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

function show(overrides = {}) {
  const api = new Api("test", async () => null);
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
