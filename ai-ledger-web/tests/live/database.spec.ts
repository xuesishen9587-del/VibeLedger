import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";

test("browser → same-origin proxy → JWT-protected API → PostgreSQL writes are consistent", async ({
  page,
  request,
}) => {
  const fixture = JSON.parse(readFileSync("live-fixture.local.json", "utf-8"));
  const headers = { Authorization: "Bearer " + fixture.session.access_token };
  expect((await request.get("/api/v1/accounts")).status()).toBe(401);
  await page.route("https://fixture.supabase.co/**", (r) =>
    r.fulfill({
      status: 200,
      json: r.request().url().includes("/user")
        ? fixture.session.user
        : fixture.session,
    }),
  );
  const faults: string[] = [];
  page.on("pageerror", (e) => faults.push(e.message));
  await page.goto("/");
  await page.getByLabel("邮箱", { exact: true }).fill("test@example.com");
  await page.getByLabel("密码", { exact: true }).fill("fixture-only");
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.getByRole("heading", { name: "总览" })).toBeVisible();
  await page.goto("/#/spending/new");
  const editor = page.getByRole("dialog");
  await editor.getByLabel("金额", { exact: true }).fill("88.80");
  await editor
    .getByRole("combobox", { name: "分类", exact: true })
    .selectOption(fixture.category_id);
  await editor
    .getByRole("combobox", { name: "账户", exact: true })
    .selectOption(fixture.account_id);
  await editor.getByLabel("消费内容", { exact: true }).fill("真实接口测试晚餐");
  await editor.getByLabel("商户", { exact: true }).fill("验收餐厅");
  await editor.getByLabel("备注（可选）", { exact: true }).fill("家庭聚餐");
  await editor.getByRole("button", { name: "保存记录", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await page.goto("/#/wealth");
  // Wait for the account action as well as the page header: this caught the CI race.
  await expect(
    page.getByRole("button", { name: "更新余额：验收钱包", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "批量更新余额", exact: true }).click();
  await page.getByRole("dialog").getByLabel("验收钱包 CNY").check();
  await page
    .getByRole("dialog")
    .getByLabel("当前余额（可填零）")
    .fill("1000.00");
  await page.getByRole("button", { name: "保存本次余额" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goto("/#/statement");
  await page.getByLabel("PDF 账单", { exact: true }).setInputFiles({
    name: "statement.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-browser-fixture"),
  });
  await page.getByRole("button", { name: "开始识别账单" }).click();
  await expect(page.getByTestId("statement-row")).toHaveCount(42);
  await expect(page.getByLabel("第 1 笔金额", { exact: true })).toHaveValue(
    "10.00",
  );
  await page.getByRole("button", { name: "确认导入整份账单" }).click();
  await expect(page.getByRole("heading", { name: "账单已导入" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "账单已导入" })).toBeVisible();
  const records = await (
    await request.get("/api/v1/transactions?limit=100", { headers })
  ).json();
  expect(records.items).toHaveLength(42);
  expect(
    records.items.find((r: { merchant: string }) => r.merchant === "验收餐厅"),
  ).toMatchObject({
    expense_content: "真实接口测试晚餐",
    expense_content_source: "manual",
    merchant: "验收餐厅",
    remarks: "家庭聚餐",
  });
  const matching = await (
    await request.get(
      "/api/v1/transactions?q=" + encodeURIComponent("测试晚餐"),
      { headers },
    )
  ).json();
  expect(matching.items).toHaveLength(1);
  expect(matching.items[0].merchant).toBe("验收餐厅");
  // The UI uses the household date while the PDF fixture uses UTC. Cover both
  // actual business dates, including runs after midnight in Asia/Singapore.
  const dates = records.items
    .map((r: { occurred_on: string }) => r.occurred_on)
    .sort();
  const from = dates[0],
    to = dates[dates.length - 1];
  const report = await (
    await request.get(`/api/v1/reports/spending?from=${from}&to=${to}`, {
      headers,
    })
  ).json();
  expect(report.net_spending).toBe("478.80");
  const wealth = await (
    await request.get("/api/v1/reports/wealth", { headers })
  ).json();
  expect(wealth.net_worth).toBe("1000.00");
  // Identical images are both drafts before posting. The second must stop at
  // confirmation after the first becomes a duplicate candidate.
  await page.goto("/#/capture");
  await expect(page.getByText("从相册选一张或多张")).toBeVisible();
  const file = { name: "test.png", mimeType: "image/png", buffer: await page.screenshot() };
  await page.getByLabel("选择消费截图").setInputFiles([file, file]);
  await page.getByLabel("第 1 张备注").fill("截图甲");
  await page.getByLabel("第 2 张备注").fill("截图乙");
  await page.getByText("开始识别 2 张").click();
  await expect(page.getByText("确认保存 2 笔")).toBeEnabled();
  const list = async () => (await (await request.get("/api/v1/transactions?limit=100", { headers })).json()).items;
  expect(await list()).toHaveLength(42);
  await page.getByLabel("保存第 1 笔").uncheck();
  await expect(page.getByText("确认保存 1 笔")).toBeVisible();
  await page.getByLabel("保存第 1 笔").check();
  await page.getByText("确认保存 2 笔").click();
  await expect(page.getByText("共 2 张 · 已保存 1 笔")).toBeVisible();
  await expect(page.getByText("可能已经记过，请核对已有记录。")).toBeVisible();
  const posted = await list();
  expect(posted).toHaveLength(43);
  expect(posted.find((r: { merchant: string }) => r.merchant === "截图验收店").remarks).toBe("截图甲");
  await page.getByRole("button", { name: "单独核对" }).click();
  await expect(editor.getByLabel("备注", { exact: true })).toHaveValue("截图乙");
  await editor.getByText("放弃这次识别").click();
  await editor.getByText("确认放弃").click();
  await expect(page.getByText("本次未入账。")).toBeVisible();
  await page.getByRole("button", { name: "清除已结束项" }).click();
  await expect(page.getByText("从相册选一张或多张")).toBeVisible();
  expect(await list()).toHaveLength(43);
  await page.goto("/#/spending");
  const summary = page.getByRole("region", { name: "月度收支" });
  await page.getByLabel("月份", { exact: true }).fill(new Date().toISOString().slice(0, 7));
  await expect(summary.getByText("收入未补录")).toBeVisible();
  await summary.getByText("确认零收入").click();
  await editor.getByRole("button", { name: "确认零收入" }).click();
  await expect(summary.getByText("已确认零收入")).toBeVisible();
  expect(await list()).toHaveLength(43);
  await page.goto("/#/capture");
  await expect(page.getByText("从相册选一张或多张")).toBeVisible();
  // A different screenshot from the previous duplicate pair.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("选择消费截图").setInputFiles({ ...file, buffer: await page.screenshot() });
  await page.getByLabel("第 1 张备注").fill("工资到账");
  await page.getByText("开始识别 1 张").click();
  await expect(page.getByText("收入 +1234.56 CNY")).toBeVisible();
  await expect(page.getByText("确认保存 1 笔")).toHaveCount(0);
  expect(await list()).toHaveLength(43);
  await page.getByRole("button", { name: "单独核对" }).click();
  await expect(editor.getByLabel("性质")).toHaveValue("cash_income");
  await editor.getByRole("combobox", { name: "收款账户", exact: true }).selectOption(fixture.account_id);
  await editor.getByRole("button", { name: "确认并保存收入" }).click();
  await expect(page.getByText("共 1 张 · 已保存 1 笔")).toBeVisible();
  const withIncome = await list();
  expect(withIncome).toHaveLength(44);
  expect(withIncome.find((t: { transaction_type: string }) => t.transaction_type === "cash_income"))
    .toMatchObject({ merchant: "测试单位", original_amount: "1234.56", payment_mode: null });
  await page.goto("/#/spending");
  await page.getByLabel("月份", { exact: true }).fill(new Date().toISOString().slice(0, 7));
  await expect(summary).toContainText("1,234.56");
  await expect(summary.getByText("已确认零收入")).toHaveCount(0);
  await summary.getByText("记收入").click();
  await editor.getByLabel("金额", { exact: true }).fill("20.10");
  await editor.getByRole("combobox", { name: "分类", exact: true }).selectOption({label: "红包与礼金 · Gift Income"});
  await editor.getByLabel("收入项目", { exact: true }).fill("收到礼金");
  await editor.getByRole("button", { name: "保存记录" }).click();
  await expect(summary).toContainText("1,254.66");
  await page.getByLabel("收支筛选").selectOption("cash_income");
  await expect(page.locator(".ledger-table tbody tr")).toHaveCount(2);
  await page.getByRole("link", {name:"收支分析"}).click();
  const metrics = page.getByLabel("所选月份收支");
  await expect(metrics).toContainText("1,254.66");
  await expect(metrics).toContainText("517.30");
  await expect(metrics).toContainText("737.36");
  await expect(page.locator(".vl-trend circle")).toHaveCount(3);
  await expect(page.locator(".vl-groups")).toContainText("100.0%");
  expect(await list()).toHaveLength(45);
  const after = await (await request.get("/api/v1/reports/wealth", { headers })).json();
  expect(after.net_worth).toBe("1000.00");
  expect(faults).toEqual([]);
});
