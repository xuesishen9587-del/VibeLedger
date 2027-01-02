import { test, expect, type Page } from "@playwright/test";
const account = {
  id: "account",
  household_id: "home",
  name: "家庭信用卡",
  account_type: "credit",
  currency: "CNY",
  balance_scope: "信用卡总欠款",
  risk_level: null,
  status: "active",
  row_version: 1,
  statement_import_enabled: true,
  latest_snapshot: null,
  opened_on: "2020-01-01",
  owner_user_id: null,
};
const categories = [
  {
    id: "food",
    name: "餐饮美食",
    category_type: "expense",
    status: "active",
    row_version: 1,
    is_fallback: false,
  },
  {
    id: "shop",
    name: "日用购物",
    category_type: "expense",
    status: "active",
    row_version: 1,
    is_fallback: false,
  },
  {
    id: "travel",
    name: "交通出行",
    category_type: "expense",
    status: "active",
    row_version: 1,
    is_fallback: false,
  },
  {
    id: "other",
    name: "其他",
    category_type: "expense",
    status: "active",
    row_version: 1,
    is_fallback: true,
  },
];
function statement(count = 42, uncertain = false) {
  const lines = Array.from({ length: count }, (_, i) => ({
    row_id: "row-" + i,
    row_no: i + 1,
    action: i === 40 ? "skip" : "create",
    occurred_on: "2026-09-" + String((i % 14) + 1).padStart(2, "0"),
    original_amount:
      i === 40 ? "1800.00" : String([28, 168, 36, 42, 19.9, 65][i % 6]),
    original_currency: "CNY",
    transaction_type: i === 41 ? "refund" : "expense",
    kind: i === 40 ? "repayment" : i === 41 ? "refund" : "expense",
    category_id: ["food", "shop", "travel"][i % 3],
    category_uncertain: false,
    merchant: [
      "两个人的晚餐",
      "盒马鲜生",
      "地铁出行",
      "周末咖啡",
      "日常小采购",
      "附近的面包店",
    ][i % 6],
    remarks: i === 41 ? "账单退款" : null,
    reason: i === 40 ? "Not spending: repayment" : null,
    requires_review: uncertain && i === 0,
    duplicate_ids: [],
  }));
  return {
    request_id: "statement",
    status: "needs_confirmation",
    row_version: 3,
    draft: {
      account_id: "account",
      lines,
      balance: null,
      period_start: "2026-09-01",
      period_end: "2026-09-30",
      partial: false,
      identity_ok: true,
      acknowledge_partial: false,
      confirm_account_identity: false,
      warnings: uncertain
        ? [{ code: "STATEMENT_LINE_UNCERTAIN", row_id: "row-0" }]
        : [],
    },
    warnings: uncertain
      ? [{ code: "STATEMENT_LINE_UNCERTAIN", row_id: "row-0" }]
      : [],
  };
}
const totals = {
  gross_expenses: "6824.60",
  refunds: "128.00",
  net_spending: "6696.60",
  known_gross_expenses: "6824.60",
  known_refunds: "128.00",
  known_net_spending: "6696.60",
  missing_conversion_count: 0,
};
async function setup(
  page: Page,
  {
    count = 42,
    uncertain = false,
    shortExpiry = false,
    multipleAccounts = false,
    mixedReview = false,
    userEmail = "test@example.com",
    userId = "11111111-1111-4111-8111-111111111111",
  } = {},
) {
  const accounts = multipleAccounts
    ? [{ ...account }, { ...account, id: "second-account", name: "备用信用卡" }]
    : [{ ...account }];
  let receipt = statement(count, uncertain);
  if (mixedReview) {
    receipt.draft.lines[0].requires_review = true;
    // Existing receipts may expose only the first warning, hiding an invalid category.
    receipt.draft.lines[1].requires_review = true;
    receipt.draft.lines[1].category_id = "removed-category";
    receipt.draft.lines[2].transaction_type = "";
    receipt.warnings = receipt.draft.warnings = [
      { code: "STATEMENT_LINE_UNCERTAIN", row_id: "row-0" },
      { code: "STATEMENT_LINE_UNCERTAIN", row_id: "row-1" },
      { code: "INVALID_TRANSACTION_TYPE", row_id: "row-2" },
      { code: "POSSIBLE_DUPLICATE", row_id: "row-3" },
    ];
  }
  const writes: { path: string; body: any }[] = [];
  let refreshes = 0;
  const user = {
    id: userId,
    aud: "authenticated",
    email: userEmail,
    app_metadata: {},
    user_metadata: {},
    created_at: "2026-01-01T00:00:00Z",
  };
  const session = () => {
    const expires =
      Math.floor(Date.now() / 1000) +
      (shortExpiry && refreshes === 0 ? 100 : 3600);
    return {
      access_token:
        Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString(
          "base64url",
        ) +
        "." +
        Buffer.from(
          JSON.stringify({
            sub: user.id,
            exp: expires,
            iat: Math.floor(Date.now() / 1000),
            aud: "authenticated",
          }),
        ).toString("base64url") +
        ".test-signature",
      refresh_token: "test-refresh-token",
      expires_in: expires - Math.floor(Date.now() / 1000),
      expires_at: expires,
      token_type: "bearer",
      user,
    };
  };
  await page.route("**/config", (r) =>
    r.fulfill({
      json: {
        supabaseUrl: "https://fixture.supabase.co",
        supabaseKey: "sb_publishable_fixture",
        timezone: "Asia/Singapore",
      },
    }),
  );
  await page.route("https://fixture.supabase.co/**", async (r) => {
    const url = r.request().url();
    if (url.includes("grant_type=refresh_token")) refreshes++;
    await r.fulfill({
      status: 200,
      headers: { "access-control-allow-origin": "*" },
      json: url.includes("/user")
        ? user
        : url.includes("/logout")
          ? {}
          : session(),
    });
  });
  await page.route("**/api/v1/**", async (r) => {
    const url = new URL(r.request().url());
    const path = url.pathname.replace("/api/v1", "");
    const method = r.request().method();
    const body = method === "GET" ? null : r.request().postDataJSON();
    if (method !== "GET") writes.push({ path, body });
    let data: unknown = { items: [], next_cursor: null };
    if (path === "/gemini/status")
      data = {
        model: "gemini-3.5-flash-lite",
        checked_at: "2026-12-19T10:00:00Z",
        catalog: "available",
        lifecycle: "no_date",
      };
    else if (path === "/household-members")
      data = {
        items: [
          { user_id: "member-one", display_name: "小林", status: "active" },
          { user_id: "member-two", display_name: "小夏", status: "active" },
        ],
        next_cursor: null,
      };
    else if (path === "/accounts" && method === "POST") {
      const created = {
        ...account,
        ...body,
        id: "created-account",
        row_version: 0,
      };
      accounts.push(created);
      data = created;
    } else if (path.startsWith("/accounts/") && method === "PATCH") {
      const target = accounts.find((a) => path === `/accounts/${a.id}`)!;
      expect(body.expected_version).toBe(target.row_version);
      Object.assign(target, body, { row_version: target.row_version + 1 });
      data = target;
    } else if (path === "/accounts")
      data = { items: accounts, next_cursor: null };
    else if (path === "/categories")
      data = { items: categories, next_cursor: null };
    else if (path === "/reports/wealth")
      data = {
        as_of: "2026-09-15T00:00:00Z",
        reporting_currency: "CNY",
        setup_required: false,
        total_assets: "286542.80",
        total_liabilities: "8236.50",
        net_worth: "278306.30",
        known_assets: "286542.80",
        known_liabilities: "8236.50",
        known_net_worth: "278306.30",
        accounts: accounts.map((account) => ({
          account_id: account.id,
          name: account.name,
          account_type: "credit",
          currency: "CNY",
          balance: "-8236.50",
          converted_amount: "-8236.50",
          as_of: "2026-09-01T00:00:00Z",
          age_days: 14,
          needs_update: false,
          very_stale: false,
          balance_scope: account.balance_scope,
        })),
        risk_buckets: [
          { risk_level: "low", amount: "286542.80", percentage: "100" },
        ],
        coverage: {
          complete: true,
          missing_account_ids: [],
          stale_account_ids: [],
          missing_fx_currencies: [],
          stale_fx_currencies: [],
          oldest_observation_at: "2026-09-01",
          newest_observation_at: "2026-09-15",
        },
      };
    else if (path === "/spending-schedules/materialize")
      data = { schedules_current_through: "2026-09-20", occurrence_counts: {} };
    else if (path === "/reports/spending")
      data = {
        ...totals,
        reporting_currency: "CNY",
        from: "2026-09-01",
        to: "2026-09-15",
        schedules_current_through: "2026-09-15",
        category: categories.map((c, i) => ({
          ...totals,
          key: c.id,
          known_net_spending: String([2380, 1860, 930, 1526.6][i]),
        })),
        month: [],
      };
    else if (path === "/transactions")
      data = {
        items: receipt.draft.lines.slice(0, 5).map((l) => ({
          ...l,
          id: l.row_id,
          account_id: "account",
          row_version: 1,
          category_uncertain: false,
          account_review_acknowledged: false,
          status: "committed",
        })),
        next_cursor: null,
      };
    else if (path === "/review")
      data = {
        items: [],
        next_cursor: null,
        counts: {
          transactions: 0,
          drafts: receipt.status === "committed" ? 0 : 1,
          schedule_occurrences: 0,
          unusual_investment_estimates: 0,
        },
        settings_row_version: 1,
        investment_review_change_ratio: "0.20",
      };
    else if (path === "/reports/wealth-history") data = { points: [] };
    else if (path === "/reports/investments")
      data = { items: [], unavailable: [] };
    else if (path === "/ingestion-requests")
      data = {
        items: receipt.status === "needs_confirmation" ? [receipt] : [],
        next_cursor: null,
      };
    else if (path === "/ingestion-requests/statement/draft") {
      for (const edit of body.lines) {
        const line = receipt.draft.lines.find((l) => l.row_id === edit.row_id)!;
        Object.assign(line, edit);
        if (edit.confirm_facts) line.requires_review = false;
      }
      receipt.row_version++;
      receipt.warnings = receipt.draft.warnings = receipt.draft.lines.flatMap(
        (l) => {
          const code = !categories.some((c) => c.id === l.category_id)
            ? "INVALID_CATEGORY"
            : !["expense", "refund"].includes(l.transaction_type)
              ? "INVALID_TRANSACTION_TYPE"
              : l.requires_review
                ? "STATEMENT_LINE_UNCERTAIN"
                : mixedReview &&
                    l.row_id === "row-3" &&
                    !(l as any).confirm_facts
                  ? "POSSIBLE_DUPLICATE"
                  : null;
          return code ? [{ code, row_id: l.row_id }] : [];
        },
      );
      data = receipt;
    } else if (path === "/ingestion-requests/statement/confirm") {
      expect(body.expected_version).toBe(receipt.row_version);
      if (!receipt.warnings.length) receipt.status = "committed";
      data = {
        ...receipt,
        counts: { create: count - 1, link: 0, skip: 1 },
        snapshots: [],
      };
    } else if (path === "/ingestion-requests/statement") data = receipt;
    await r.fulfill({ status: 200, json: data });
  });
  return {
    writes,
    get refreshes() {
      return refreshes;
    },
  };
}
for (const width of [1366, 390, 320]) {
  test(`wealth ownership scopes and long names fit a ${width}px viewport`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const fixture = await setup(page, { multipleAccounts: true });
    const name = "小林（家庭成员名称较长时仍可完整选择）";
    await page.route("**/api/v1/household-members", (route) =>
      route.fulfill({
        json: {
          items: [
            { user_id: "one", display_name: name, status: "active" },
            { user_id: "two", display_name: "小夏", status: "active" },
            { user_id: "empty", display_name: "原成员", status: "disabled" },
          ],
          next_cursor: null,
        },
      }),
    );
    await page.route(/\/api\/v1\/reports\/wealth(?:\?|$)/, async (route) => {
      const owner = new URL(route.request().url()).searchParams.get("owner");
      const empty = owner === "empty",
        missingFx = owner === "unassigned",
        all = !owner;
      const amount = owner === "two" ? "200.20" : all ? "300.30" : "100.10";
      const known = empty || missingFx ? "0.00" : amount,
        complete = !empty && !missingFx;
      const row = (id: string, title: string) => ({
        account_id: id,
        name: title,
        account_type: "savings",
        currency: missingFx ? "USD" : "CNY",
        balance: missingFx ? "30.00" : id === "account" ? "100.10" : "200.20",
        converted_amount: missingFx
          ? null
          : id === "account"
            ? "100.10"
            : "200.20",
        as_of: "2026-02-02T12:00:00+08:00",
        age_days: 1,
        needs_update: false,
        very_stale: false,
        balance_scope: title,
      });
      const rows = empty
        ? []
        : missingFx
          ? [row("account", "未分配外币账户")]
          : owner === "two"
            ? [row("second-account", "小夏的储蓄账户")]
            : all
              ? [
                  row("account", "小林的储蓄账户"),
                  row("second-account", "小夏的储蓄账户"),
                ]
              : [row("account", "小林的储蓄账户（名称较长的账户）")];
      await route.fulfill({
        json: {
          reporting_currency: "CNY",
          setup_required: false,
          accounts: rows,
          total_assets: complete ? amount : null,
          total_liabilities: complete ? "0.00" : null,
          net_worth: complete ? amount : null,
          known_assets: known,
          known_liabilities: "0.00",
          known_net_worth: known,
          risk_buckets: [
            {
              risk_level: "low",
              amount: known,
              percentage: complete ? "100.00" : null,
            },
          ],
          coverage: {
            complete,
            missing_account_ids: [],
            missing_fx_currencies: missingFx ? ["USD"] : [],
            stale_account_ids: [],
            stale_fx_currencies: [],
            oldest_observation_at: null,
            newest_observation_at: null,
          },
        },
      });
    });
    await login(page);
    await page.goto("/#/wealth");
    await expect(page.locator(".net-worth > span")).toContainText("家庭净资产");
    const owner = page.getByRole("combobox", { name: "财富账户归属" });
    const chooseOwner = async (id: string, label: string) => {
      if (width <= 760) await owner.selectOption(id);
      else
        await page
          .getByRole("group", { name: "按成员筛选" })
          .getByRole("button", { name: label })
          .click();
    };
    await chooseOwner("one", name);
    await expect(page.locator(".net-worth > span")).toContainText(
      name + "净资产",
    );
    await expect(page.locator(".account-card")).toHaveCount(1);
    await expect(page.locator(".section-heading .count")).toHaveText("1");
    await expect(page.getByText("小夏的储蓄账户", { exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("heading", { name: "家庭净资产变化", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "家庭投资收益", exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    const bounds = await (
      width <= 760 ? owner : page.getByRole("group", { name: "按成员筛选" })
    ).boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.screenshot({
      path: testInfo.outputPath(`wealth-${width}.png`),
      fullPage: true,
    });
    await chooseOwner("two", "小夏");
    await expect(page.locator(".net-worth > span")).toContainText("小夏净资产");
    await chooseOwner("unassigned", "未分配");
    await expect(page.locator(".net-worth > span")).toContainText("已知净资产");
    await expect(page.getByText(/部分账户余额或汇率尚未补齐/)).toBeVisible();
    await expect(page.getByText("100.00%", { exact: true })).toHaveCount(0);
    await chooseOwner("empty", "原成员");
    await expect(
      page.getByText("当前范围没有账户", { exact: true }),
    ).toBeVisible();
    await expect(page.locator(".wealth-summary")).toHaveCount(0);
    await expect(page.getByText(/部分账户余额或汇率尚未补齐/)).toHaveCount(0);
    await chooseOwner("", "全部家庭");
    await expect(page.locator(".net-worth > span")).toContainText("家庭净资产");
    expect(fixture.writes).toEqual([]);
  });
}

for (const width of [2560, 1366, 390, 320]) {
  test(`spending analysis reports and charts fit ${width}px without writing data`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: width === 2560 ? 1440 : 900 });
    const fixture = await setup(page);
    const current = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Singapore",
      year: "numeric",
      month: "2-digit",
    }).format(new Date());
    const previous = new Date(
      Date.UTC(Number(current.slice(0, 4)), Number(current.slice(5, 7)) - 2, 1),
    )
      .toISOString()
      .slice(0, 7);
    const amounts = [600, 300, 100, 80, 60, 40, 20];
    const labels = [
      "餐饮与日常食品",
      "家庭用品",
      "交通出行",
      "教育与订阅",
      "医疗健康",
      "礼物与社交",
      "其他消费",
    ];
    await page.route("**/api/v1/categories", (route) =>
      route.fulfill({
        json: {
          items: [
            ...categories,
            ...labels.map((name, i) => ({
              ...categories[0],
              id: "analysis-" + i,
              name,
            })),
          ],
          next_cursor: null,
        },
      }),
    );
    function amountsFor(gross: number, refunds: number) {
      return {
        gross_expenses: gross.toFixed(2),
        known_gross_expenses: gross.toFixed(2),
        refunds: refunds.toFixed(2),
        known_refunds: refunds.toFixed(2),
        net_spending: (gross - refunds).toFixed(2),
        known_net_spending: (gross - refunds).toFixed(2),
        missing_conversion_count: 0,
      };
    }
    let reportReads = 0,
      expanded = false;
    await page.route(/\/api\/v1\/reports\/spending(?:\?|$)/, (route) => {
      reportReads++;
      const url = new URL(route.request().url());
      const data = {
        ...totals,
        gross_expenses: null,
        known_gross_expenses: "300.00",
        refunds: null,
        known_refunds: "350.00",
        net_spending: null,
        known_net_spending: "-50.00",
        missing_conversion_count: 1,
        reporting_currency: "CNY",
        from: url.searchParams.get("from"),
        to: url.searchParams.get("to"),
        category: [
          {
            ...amountsFor(100, 0),
            key: "food",
            gross_expenses: null,
            refunds: null,
            net_spending: null,
            missing_conversion_count: 1,
          },
          { ...amountsFor(200, 350), key: "shop" },
        ],
        month: [
          {
            ...amountsFor(300, 350),
            key: previous,
            gross_expenses: null,
            refunds: null,
            net_spending: null,
            missing_conversion_count: 1,
          },
        ],
      };
      if (expanded) {
        Object.assign(data, amountsFor(1200, 450), {
          category: amounts.map((amount, i) => ({
            ...amountsFor(amount, i === 0 ? 450 : 0),
            key: "analysis-" + i,
          })),
          month: [
            {
              ...amountsFor(500, 0),
              key: new Date(
                Date.UTC(
                  Number(current.slice(0, 4)),
                  Number(current.slice(5, 7)) - 3,
                  1,
                ),
              )
                .toISOString()
                .slice(0, 7),
            },
            { ...amountsFor(300, 0), key: previous },
            { ...amountsFor(400, 450), key: current },
          ],
        });
      }
      return route.fulfill({ json: data });
    });
    await login(page);
    await page.goto("/#/spending");
    await page.getByRole("button", { name: "支出分析" }).click();
    await expect(
      page.getByRole("heading", { name: "月度净支出趋势" }),
    ).toBeVisible();
    await expect(page.locator(".analysis-trend-row")).toHaveCount(12);
    await expect(page.locator(".analysis-bar.refund-heavy")).toHaveCount(1);
    await expect(
      page.getByRole("heading", { name: "消费分类占比" }),
    ).toBeVisible();
    await expect(page.getByText("33.3%")).toBeVisible();
    await expect(page.getByText(/缺少换算汇率/)).toBeVisible();
    const overflowing = await page.evaluate(() => {
      const viewport = document.documentElement.clientWidth;
      return [...document.querySelectorAll<HTMLElement>("body *")]
        .filter(
          (el) =>
            el.getBoundingClientRect().width > 0 &&
            el.getBoundingClientRect().right > viewport + 1,
        )
        .map((el) => ({
          tag: el.tagName,
          className: String(el.className).slice(0, 90),
          right: Math.round(el.getBoundingClientRect().right),
          width: Math.round(el.getBoundingClientRect().width),
        }))
        .slice(0, 12);
    });
    expect(overflowing).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`spending-analysis-${width}.png`),
      fullPage: true,
    });
    const before = reportReads;
    expanded = true;
    await page
      .getByRole("combobox", { name: "分析时间范围" })
      .selectOption("3");
    await expect(page.locator(".analysis-trend-row")).toHaveCount(3);
    await expect(
      page.locator(".stats-three .stat").first().locator("strong"),
    ).toHaveText("¥750.00");
    await expect(page.locator(".analysis-category-list li")).toHaveCount(6);
    await expect(page.getByText("其余分类合计")).toBeVisible();
    expect(reportReads).toBe(before + 1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    if (width === 2560)
      await page.screenshot({
        path: testInfo.outputPath("spending-analysis-2k-complete.png"),
        fullPage: true,
      });
    // Materialization is an expected, idempotent system command on page entry.
    // The analytics view itself must not create or change any financial record.
    expect(
      fixture.writes.filter(
        (write) => write.path !== "/spending-schedules/materialize",
      ),
    ).toEqual([]);
  });
}

for (const width of [1440,390,320]) {
  test(`household insights and interactive monthly charts at ${width}px`, async ({page}, info)=>{
    await page.setViewportSize({width,height:width<600?844:1024});
    const fixture=await setup(page);
    let calls=0;
    let gap=false;
    const sizes:number[]=[];
    await page.route("**/api/v1/reports/analysis/insights",r=>{
      calls++;
      expect(r.request().method()).toBe("POST");
      expect(Object.keys(r.request().postDataJSON()).sort()).toEqual(["month","snapshot"]);
      if(calls===1)return r.fulfill({status:503,json:{}});
      return r.fulfill({json:{observation:"餐饮是本月主要的日常支出。",check:"是否有临时聚餐？",suggestion:"下月单独核对聚餐开销。"}});
    });
    await page.route("**/api/v1/reports/analysis?*",r=>{
      const params=new URL(r.request().url()).searchParams;
      const [y,m]=params.get("month")!.split("-").map(Number);
      const size=Number(params.get("months"));
      sizes.push(size);
      const series=Array.from({length:size},(_,idx)=>{
        const month=new Date(Date.UTC(y,m-size+idx,1)).toISOString().slice(0,7);
        const i=(idx+12)%12;
        const income=[16500,17600,16800,18500,16700,18100,19050,18200,20000,18500,19600,21000][i];
        const food=[2200,2710,2510,3160,2960,3220,3400,3100,3650,3180,3410,3980][i];
        const shop=[2100,1860,3100,2300,2700,2400,3200,1780,2640,2250,2310,2640][i];
        const travel=[1300,1700,2000,3200,1800,2500,1800,2600,2090,1350,1600,1450][i];
        const amounts=[food,shop,travel,880];
        const net=amounts.reduce((a,b)=>a+b);
        const missing=gap && idx===size-1;
        const refundOnly=gap && idx===size-2;
        return {month,through:month+"-28",snapshot:month.padEnd(64,"0"),income:income.toFixed(2),
          expenses:(net+50).toFixed(2),refunds:"50.00",
          income_count:2,income_status:"recorded",spending_count:43,missing_fx:missing?1:0,
          net_spending:missing?null:refundOnly?"-80.00":net.toFixed(2),surplus:missing?null:(income-net).toFixed(2),
          previous_through:new Date(Date.UTC(y,m-size+idx,0)).toISOString().slice(0,10),average:"7850.00",
          delta:missing?null:"750.00",positive_total:missing?null:refundOnly?"0.00":net.toFixed(2),
          categories:categories.map((c,j)=>({id:c.id,count:5,net:missing?null:refundOnly?"-20.00":amounts[j].toFixed(2),share:missing||refundOnly?null:(100*amounts[j]/net).toFixed(1)})),
          changes:missing?[]:[{id:"food",before:"3410.00",after:"3980.00",delta:"570.00"},{id:"shop",before:"2310.00",after:"2640.00",delta:"330.00"},{id:"travel",before:"1600.00",after:"1450.00",delta:"-150.00"}],
          native:[{currency:"SGD",income:null,expenses:"240.00",refunds:"15.00",net_spending:"225.00"}]};
      });
      return r.fulfill({json:{months:series,reporting_currency:"CNY",through:"2027-01-01",schedules_current_through:"9999-12-31"}});
    });
    await login(page);
    await page.getByRole("link",{name:"收支分析"}).click();
    const chart=page.getByRole("group",{name:"选择收支月份"});
    await expect(chart.getByRole("button")).toHaveCount(12);
    expect(sizes).toEqual([12]);
    await expect(page.locator(".vl-ring circle")).toHaveCount(4);
    await expect(page.getByText("44.5%")).toBeVisible();
    expect(calls).toBe(0);
    expect(fixture.writes).toEqual([]);
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({path:info.outputPath("analysis-"+width+".png"),fullPage:true});
    await chart.getByRole("button").nth(8).click();
    const selected=await page.getByLabel("分析月份").inputValue();
    await expect(page.locator(".vl-readout").first()).toContainText(selected);
    await page.getByText(/原币汇总/).click();
    await expect(page.getByText("SGD",{exact:true})).toBeVisible();
    await page.getByText(/原币汇总/).click();
    await page.getByRole("button",{name:"收入",exact:true}).click();
    await expect(page.locator(".vl-trend path[stroke-linejoin=round]")).toHaveCount(2);
    const category=page.getByRole("region",{name:"分类净支出趋势"});
    await category.getByRole("button",{name:"其他"}).click();
    await expect(category.locator("path[stroke-linejoin=round]")).toHaveCount(4);
    await page.getByRole("button",{name:"减少",exact:true}).click();
    await expect(page.locator(".vl-changes")).toContainText("交通出行");
    expect(calls).toBe(0);
    await page.getByRole("button",{name:"分析本月消费"}).click();
    await expect(page.getByText(/暂时无法生成建议/)).toBeVisible();
    await page.getByRole("button",{name:"重新生成"}).click();
    await expect(page.getByText(/下月单独核对/)).toBeVisible();
    expect(calls).toBe(2);
    await page.getByRole("button",{name:"上个月"}).click();
    await expect(page.getByText(/下月单独核对/)).toHaveCount(0);
    await page.getByRole("button",{name:"6个月",exact:true}).click();
    await expect(chart.getByRole("button")).toHaveCount(6);
    await page.locator(".vl-groups a").first().click();
    await expect(page.getByLabel("分类筛选")).toHaveValue("food");
    await page.getByRole("link",{name:/返回收支分析/}).click();
    gap=true;
    await page.getByRole("button",{name:"3个月",exact:true}).click();
    await expect(page.getByText(/笔记录缺少汇率/)).toBeVisible();
    await expect(page.getByRole("button",{name:"分析本月消费"})).toBeDisabled();
    await page.getByRole("button",{name:"上个月"}).click();
    await expect(page.getByText(/净支出为正的分类/)).toBeVisible();
    await expect(page.locator(".vl-ring")).toHaveCount(0);
    expect(calls).toBe(2);
  });
}

async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("邮箱", { exact: true }).fill("test@example.com");
  await page.getByLabel("密码", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.getByRole("heading", { name: "总览" })).toBeVisible();
}
async function receiptImage(page: Page, title = "社区超市", amount = "38.50") {
  const image = await page.context().newPage();
  await image.setViewportSize({ width: 260, height: 455 });
  await image.setContent('<body style="background:#eef2ef;font:14px sans-serif;text-align:center;margin:18px">' +
    '<main style="background:white;padding:24px 10px 92px;border-radius:12px">' +
    '<span style="color:green">✓ 支付成功</span><h3>' + title + '</h3><h1>¥ ' + amount +
    '</h1><hr><p>2026-01-02</p><p>家庭信用卡</p></main></body>');
  const buffer = await image.screenshot();
  await image.close();
  return { name: "fixture.png", mimeType: "image/png", buffer };
}

function draftFor(request_id: string, remarks = "家庭采购") {
  return {
    request_id, status: "needs_confirmation", row_version: 2,
    warnings: [] as { code: string }[], confirmation_ready: true, next_action: "confirm",
    draft: {
      occurred_on: "2026-01-02", merchant: "社区超市", original_amount: "38.50",
      original_currency: "CNY", payment_mode: "one_off", intent: "expense", remarks,
      category: { id: "food", name: "餐饮美食" }, from_account: account,
    },
  };
}

test("screenshot batch on mobile keeps notes separate, gates warnings and confirms serially", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  const notes: string[] = [], keys: string[] = [], confirmed: string[] = [];
  let inFlight = false;
  await page.route("**/api/v1/expenses/preview", async route => {
    expect(inFlight).toBe(false);
    inFlight = true;
    const body = route.request().postDataJSON();
    keys.push(body.idempotency_key);
    notes.push(body.note);
    expect(body.image.mime_type).toBe("image/png");
    const json = draftFor("item" + notes.length, body.note);
    if (notes.length === 2) {
      json.draft.merchant = "鲜花小店";
      json.draft.original_amount = "56.00";
      json.warnings = [{ code: "CAPTURE_CONFLICT_CATEGORY" }];
    }
    inFlight = false;
    return route.fulfill({ json });
  });
  await page.route("**/api/v1/ingestion-requests/*/confirm", async r => {
    expect(r.request().postDataJSON().expected_version).toBe(2);
    confirmed.push(r.request().url().split("/").at(-2)!);
    return r.fulfill({ json: { status: "committed", display_summary: "已保存到日常支出。" } });
  });
  await login(page);
  await page.getByRole("button", { name: "截图记账" }).click();
  await expect(page.getByText("从相册选一张或多张")).toBeVisible();
  await page.screenshot({ path: info.outputPath("welcome.png") });
  const a = await receiptImage(page);
  await page.getByLabel("选择消费截图").setInputFiles([a, await receiptImage(page, "鲜花小店", "56.00")]);
  await page.getByLabel("第 1 张备注").fill("家庭采购");
  await page.getByLabel("第 2 张备注").fill("送给父母");
  expect(notes).toEqual([]);
  await page.screenshot({ path: info.outputPath("notes.png") });
  await page.getByRole("button", { name: "开始识别 2 张" }).click();
  const save = page.getByRole("button", { name: "确认保存 1 笔" });
  await expect(save).toBeEnabled();
  expect(notes).toEqual(["家庭采购", "送给父母"]);
  expect(new Set(keys).size).toBe(2);
  expect(confirmed).toEqual([]);
  await expect(page.getByLabel("保存第 2 笔")).toHaveCount(0);
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(stored).not.toContain("家庭采购");
  expect(stored).not.toContain(a.buffer.toString("base64").substring(0, 100));
  await page.screenshot({ path: info.outputPath("review.png") });
  await page.getByRole("button", { name: "单独核对" }).click();
  await expect(page.getByRole("dialog")).toContainText("请核对这笔消费的用途");
  await page.route("**/api/v1/ingestion-requests/by-key/*", r => r.fulfill({ json: {
    ...draftFor("item2"), warnings: [{ code: "CAPTURE_CONFLICT_CATEGORY" }],
  }}));
  await page.keyboard.press("Escape");
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByText("共 2 张 · 已保存 1 笔")).toBeVisible();
  expect(confirmed).toEqual(["item1"]);
  await page.getByText("留到网页待处理").click();
  await page.getByText("清除已结束项").click();
  await expect(page.getByText("从相册选一张或多张")).toBeVisible();
});

test("screenshot batch recovers by original key after refresh without reupload and cancels a missing key", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 768 });
  await setup(page);
  const keys: string[] = [];
  let cancelled = "";
  await page.route("**/api/v1/expenses/preview", async r => {
    keys.push(r.request().postDataJSON().idempotency_key);
    return r.abort();
  });
  let ready = false;
  await page.route("**/api/v1/ingestion-requests/by-key/*", r => {
    const key = r.request().url().split("/").pop();
    expect(keys).toContain(key);
    if (key === keys[1]) return r.fulfill({ status: 404, json: { error: { code: "REQUEST_NOT_FOUND" } } });
    return r.fulfill({ json: ready ? draftFor("item") : { status: "processing" } });
  });
  await page.route("**/api/v1/ingestion-requests/by-key/*/cancel", r => {
    cancelled = r.request().url().split("/").at(-2)!;
    return r.fulfill({ json: { status: "rejected" } });
  });
  await login(page);
  await page.goto("/#/capture");
  const a = await receiptImage(page);
  await page.getByLabel("选择消费截图").setInputFiles([a, a]);
  await page.getByRole("button", { name: "开始识别 2 张" }).click();
  await expect(page.getByText("仍在识别")).toBeVisible();
  await expect(page.getByText("还未查到")).toBeVisible();
  ready = true;
  await page.reload();
  await expect(page.getByLabel("保存第 1 笔")).not.toBeChecked();
  await expect(page.getByText("还未查到")).toBeVisible();
  await expect(page.getByText("确认保存 0 笔")).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.getByText("取消原请求").click();
  await page.getByText("确认取消请求").click();
  await expect(page.getByText("本次未入账。")).toBeVisible();
  expect(cancelled).toBe(keys[1]);
  expect(keys).toHaveLength(2);
});

test("screenshot batch isolates terminal failures and never repeats a stale confirmation", async ({ page }) => {
  await setup(page);
  const keys: string[] = [];
  let confirms = 0;
  await page.route("**/api/v1/expenses/preview", r => {
    const body = r.request().postDataJSON();
    keys.push(body.idempotency_key);
    if (keys.length === 1) return r.fulfill({ status: 503, json: { status: "failed" } });
    return r.fulfill({ json: draftFor("valid") });
  });
  await page.route("**/api/v1/ingestion-requests/by-key/*", r => {
    if (r.request().url().endsWith(keys[0])) return r.fulfill({ json: { status: "failed" } });
    return r.fulfill({ json: { ...draftFor("valid", "家庭成员刚刚修改"), row_version: 3 } });
  });
  await page.route("**/api/v1/ingestion-requests/valid/confirm", r => {
    confirms++;
    return r.fulfill({ status: 409, json: { error: { code: "DRAFT_CHANGED" } } });
  });
  await login(page);
  await page.goto("/#/capture");
  const image = await receiptImage(page);
  await page.getByLabel("选择消费截图").setInputFiles([image, image]);
  await page.getByLabel("第 1 张备注").fill("单独重试");
  await page.getByText("开始识别 2 张").click();
  await page.getByText("确认保存 1 笔").click();
  await expect(page.getByText("家庭成员刚刚修改")).toBeVisible();
  await expect(page.getByText("确认保存 0 笔")).toBeDisabled();
  await page.getByText("放回待识别列表").click();
  await expect(page.getByLabel("第 1 张备注")).toHaveValue("单独重试");
  expect(keys).toHaveLength(2);
  await page.getByText("开始识别 1 张").click();
  await expect(page.getByText("确认保存 1 笔")).toBeEnabled();
  expect(new Set(keys).size).toBe(3);
  expect(confirms).toBe(1);
});

test("monthly income and surplus fit mobile, with direct entry and missing FX distinguished", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await page.route("**/api/v1/categories", r => r.fulfill({ json: { items: [...categories,
    ...["Salary", "Gift Income", "Interest", "Other income"].map(name =>
      ({ name, category_type: "income", status: "active", id: name }))] } }));
  const fx = { missing: false };
  await page.route("**/api/v1/reports/spending?**", r => {
    const params = new URL(r.request().url()).searchParams;
    return r.fulfill({ json: {
      ...totals, reporting_currency: "CNY", from: params.get("from"), to: params.get("to"),
      category: [], month: [], gross_expenses: "2380.00", refunds: "80.00",
      known_recorded_income: "5000.50", missing_conversion_count: fx.missing ? 1 : 0,
      month_summary: { month: params.get("from")!.slice(0, 7), version: 1, income_status: "recorded",
        income: fx.missing ? null : "5000.50", income_count: 2, net_spending: "2300.00",
        surplus: fx.missing ? null : "2700.50" },
    } });
  });
  await page.route("**/api/v1/transactions?**", r => r.fulfill({ json: { items: [{
    id: "salary", transaction_type: "cash_income", merchant: "示例单位", expense_content: "工资",
    category_id: "Salary", original_amount: "5000.50", original_currency: "CNY", occurred_on: "2026-01-02",
  }] } }));
  await login(page);
  const region = page.getByRole("region", { name: "月度收支" });
  await expect(region).toContainText("2,700.50");
  await expect(page.locator(".recent-list").first()).toContainText(/\+.*5,000.50/);
  await region.getByText("记收入").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("性质")).toHaveValue("cash_income");
  await expect(dialog.getByRole("combobox", { name: "分类", exact: true })).toContainText("礼金");
  await expect(dialog.getByRole("combobox", { name: "分类", exact: true })).not.toContainText("餐饮美食");
  await page.screenshot({ path: info.outputPath("income-entry.png") });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(region).toContainText("2,700.50");
  await page.screenshot({ path: info.outputPath("income-month.png") });
  await page.setViewportSize({ width: 320, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  fx.missing = true;
  await page.reload();
  await expect(region).toContainText("汇率不全，暂不计算");
  await expect(region).not.toContainText("2,700.50");
  await expect(region).toContainText("2,300.00");
});

test("mobile model alerts explain recommendations without switching models", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const fixture = await setup(page);
  await page.route("**/api/v1/gemini/status", r => r.fulfill({ json: {
    model: "gemini-3.1-flash-lite", checked_at: "2026-12-19T10:00:00Z",
    catalog: "available", lifecycle: "scheduled", shutdown: "2027-05-07",
    candidate: "gemini-3.5-flash-lite", basis: "official",
  }}));
  await login(page);
  const alert = page.getByLabel("识别模型提醒");
  await expect(alert).toContainText("2027-05-07");
  await alert.getByText("查看详情与建议").click();
  await expect(alert.getByText("gemini-3.5-flash-lite")).toBeVisible();
  await expect(alert).toContainText("不自动切换");
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await alert.screenshot({ path: test.info().outputPath("gemini-model-alert-mobile.png") });
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "提醒与登录" }).click();
  const panel = page.getByLabel("识别模型监测");
  await expect(panel).toContainText("Google 推荐的替代型号");
  await panel.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await panel.screenshot({ path: test.info().outputPath("gemini-model-settings-mobile.png") });
  await panel.getByRole("button", { name: "刷新状态" }).click();
  expect(fixture.writes).toEqual([]);
});

test("mobile model monitor separates live checks from the last verified result across reloads", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const fixture = await setup(page);
  let outage = false;
  await page.route("**/api/v1/gemini/status", r => r.fulfill({ json: {
    model: "gemini-3.5-flash-lite", access: "verified", catalog: "available",
    checked_at: outage ? "2026-12-21T10:00:00Z" : "2026-12-20T10:00:00Z",
    lifecycle: outage ? "unknown" : "no_date", schedule_issue: outage ? "timeout" : null,
  }}));
  await login(page);
  await page.goto("/#/settings");
  const panel = page.getByLabel("识别模型监测");
  const tab = page.getByRole("button", { name: "提醒与登录" });
  await tab.click();
  await expect(panel).toContainText("暂未公布停用日期");
  await expect(panel).toContainText("可访问模型目录");
  await expect(panel).toContainText("目录显示支持内容生成");
  await panel.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await panel.screenshot({ path: test.info().outputPath("monitor-healthy.png") });
  outage = true;
  await page.reload();
  await tab.click();
  await expect(panel).toContainText("连接超时");
  await expect(panel).toContainText("上次完整核实");
  await expect(panel).not.toContainText("替代型号");
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await panel.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await panel.screenshot({ path: test.info().outputPath("monitor-timeout.png") });
  outage = false;
  await panel.getByRole("button", { name: "刷新状态" }).click();
  await expect(panel).not.toContainText("上次完整核实");
  await expect(page.getByLabel("识别模型提醒")).toHaveCount(0);
  expect(fixture.writes).toEqual([]);
});

test("mobile learning summary shows overlapping corrections and recovers read-only", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const fixture = await setup(page);
  let reads = 0;
  await page.route("**/api/v1/expenses/learning", async r => {
    expect(r.request().method()).toBe("GET");
    if (++reads === 1) return r.fulfill({ status: 503, json: {} });
    return r.fulfill({ json: { since: "2026-11-01", corrected: 16, account: 10, category: 9 } });
  });
  await login(page);
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "提醒与登录" }).click();
  const panel = page.getByLabel("从纠正中学习");
  await panel.getByRole("button", { name: "重新查询" }).click();
  await expect(panel.getByText("16 笔")).toBeVisible();
  await expect(panel.getByText("10 笔")).toBeVisible();
  await expect(panel.getByText("9 笔")).toBeVisible();
  await panel.getByText("怎样让下次识别更准？").click();
  await expect(panel).toContainText("同一上传者");
  await expect(panel).toContainText("作废后不再参考");
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await panel.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await panel.screenshot({ path: test.info().outputPath("expense-learning-mobile.png") });
  expect(fixture.writes).toEqual([]);
});

test("a conflicting expense waits for review and can be confirmed with an unknown account", async ({ page }) => {
  await setup(page);
  const calls: string[] = [];
  const draft = {
    request_id: "conflict", status: "needs_confirmation", row_version: 1,
    warnings: [{ code: "CAPTURE_CONFLICT_AMOUNT" }, { code: "MISSING_ACCOUNT" }],
    draft: {
      occurred_on: "2026-01-02", merchant: "Test store", original_amount: "28.50",
      original_currency: "CNY", payment_mode: "one_off", intent: "expense", remarks: "实付30元",
    },
  };
  await page.route("**/api/v1/ingestion-requests/conflict**", async (r) => {
    if (r.request().method() === "GET") return r.fulfill({ json: draft });
    const body = r.request().postDataJSON();
    if (r.request().method() === "PATCH") {
      calls.push("edit");
      expect(body.original_amount).toBe("30");
      expect(body.from_account_id).toBeNull();
      return r.fulfill({ json: { ...draft, row_version: 2, warnings: [{ code: "MISSING_ACCOUNT" }] } });
    }
    calls.push("confirm");
    expect(body.expected_version).toBe(2);
    await r.fulfill({ json: { status: "committed" } });
  });
  await login(page);
  await page.goto("/#/review/conflict");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("备注和截图金额不一致");
  await expect(dialog).toContainText("支付账户未识别");
  expect(calls).toEqual([]);
  await dialog.getByLabel("金额", { exact: true }).fill("30");
  await dialog.getByRole("button", { name: "确认并保存消费" }).click();
  await expect(dialog).toBeHidden();
  expect(calls).toEqual(["edit", "confirm"]);
});

test("account ownership uses household names, persists, and can be explicitly cleared", async ({
  page,
}) => {
  const fixture = await setup(page);
  await login(page);
  await page.goto("/#/settings");
  const row = page
    .locator(".list-row")
    .filter({ has: page.getByText("家庭信用卡", { exact: true }) });
  await expect(
    row.getByText("归属：未设置归属", { exact: true }),
  ).toBeVisible();
  await row.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const owner = dialog.getByRole("combobox", { name: /^账户归属/ });
  await expect(owner).toBeEnabled();
  await expect(owner).toHaveValue("");
  await owner.selectOption({ label: "小夏" });
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row.getByText("归属：小夏", { exact: true })).toBeVisible();
  expect(fixture.writes).toEqual([
    {
      path: "/accounts/account",
      body: expect.objectContaining({
        owner_user_id: "member-two",
        expected_version: 1,
      }),
    },
  ]);
  await page.reload();
  await expect(row.getByText("归属：小夏", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "设置", exact: true }).click();
  await expect(owner).toHaveValue("member-two");
  await owner.selectOption("");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    row.getByText("归属：未设置归属", { exact: true }),
  ).toBeVisible();
  expect(fixture.writes[1]).toEqual({
    path: "/accounts/account",
    body: expect.objectContaining({ owner_user_id: null, expected_version: 2 }),
  });
});

test("mobile account creation offers real members without assigning the logged-in user", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await setup(page);
  await login(page);
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "添加账户", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const owner = dialog.getByRole("combobox", { name: /^账户归属/ });
  await expect(owner).toBeEnabled();
  await expect(owner).toHaveValue("");
  await dialog.getByLabel("账户名称", { exact: true }).fill("家庭储蓄");
  await dialog.getByLabel(/^这个余额包含什么/).fill("仅活期存款");
  await owner.selectOption({ label: "小林" });
  await page.screenshot({
    path: testInfo.outputPath("account-ownership.png"),
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const row = page
    .locator(".list-row")
    .filter({ has: page.getByText("家庭储蓄", { exact: true }) });
  await expect(row.getByText("归属：小林", { exact: true })).toBeVisible();
  expect(fixture.writes).toEqual([
    {
      path: "/accounts",
      body: expect.objectContaining({
        name: "家庭储蓄",
        owner_user_id: "member-one",
      }),
    },
  ]);
});

test("persistent login, desktop homepage and deep-link restore, logout clears session", async ({
  page,
}) => {
  await setup(page);
  await login(page);
  await expect(page.getByLabel("当前登录身份")).toContainText(
    "test@example.com",
  );
  await page.screenshot({
    path: "test-results/home-desktop.png",
    fullPage: true,
  });
  await page.reload();
  await expect(page.getByRole("heading", { name: "总览" })).toBeVisible();
  await page
    .getByRole("navigation", { name: "主要导航" })
    .getByRole("link", { name: "家庭财富" })
    .click();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "家庭财富", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "退出登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "登录" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "登录" })).toBeVisible();
});
test("balance editor offers read-only signed credit estimate and only fills after user click", async ({
  page,
}) => {
  await page.setViewportSize({ width: 2560, height: 1440 });
  const fixture = await setup(page);
  await page.route("**/api/v1/reports/balance-estimates", (route) =>
    route.fulfill({
      json: {
        as_of: "2026-10-15T12:00:00Z",
        items: [
          {
            account_id: "account",
            currency: "CNY",
            status: "ready",
            snapshot_id: "snapshot",
            baseline_date: "2026-10-01",
            baseline_balance: "-100.00",
            recorded_change: "-5.00",
            estimated_balance: "-105.00",
            transaction_count: 2,
            same_day_count: 0,
            currency_mismatch_count: 0,
          },
        ],
      },
    }),
  );
  await login(page);
  await page.goto("/#/wealth");
  await page.getByRole("button", { name: /更新余额：家庭信用卡/ }).click();
  await expect(page.getByText(/推荐余额：/)).toContainText("105.00");
  const input = page.locator('input[name="account"]');
  await expect(input).toHaveValue("");
  await page.getByRole("button", { name: "使用推荐值" }).click();
  await expect(input).toHaveValue("105.00");
  await expect(page.locator('input[name="surplus-account"]')).not.toBeChecked();
  await input.fill("110.00");
  await expect(input).toHaveValue("110.00");
  expect(
    fixture.writes.filter((write) => write.path === "/balance-updates"),
  ).toEqual([]);
  const dialog = page.getByRole("dialog", { name: "更新余额", exact: true });
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThan(0);
  expect(box!.x + box!.width).toBeLessThan(2560);
  await expect(
    page.getByRole("button", { name: "保存本次余额" }),
  ).toBeInViewport();
  await page.screenshot({
    path: "test-results/balance-estimate-desktop.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "保存本次余额" }).click();
  await expect(dialog).not.toBeVisible();
  const writes = fixture.writes.filter(
    (write) => write.path === "/balance-updates",
  );
  expect(writes).toHaveLength(1);
  expect(writes[0].body.observations).toEqual([
    expect.objectContaining({
      account_id: "account",
      balance: "-110.00",
      expected_latest_snapshot_id: "snapshot",
    }),
  ]);
});

test("same-day ambiguous balance estimate never supplies a one-click value", async ({
  page,
}) => {
  await setup(page);
  await page.route("**/api/v1/reports/balance-estimates", (route) =>
    route.fulfill({
      json: {
        as_of: "2026-10-15T12:00:00Z",
        items: [
          {
            account_id: "account",
            currency: "CNY",
            status: "ambiguous_same_day",
            snapshot_id: "snapshot",
            baseline_date: "2026-10-01",
            baseline_balance: "-100.00",
            recorded_change: null,
            estimated_balance: null,
            transaction_count: 2,
            same_day_count: 1,
            currency_mismatch_count: 0,
          },
        ],
      },
    }),
  );
  await login(page);
  await page.goto("/#/wealth");
  await page.getByRole("button", { name: /更新余额：家庭信用卡/ }).click();
  await expect(page.getByText(/无法确定先后顺序/)).toBeVisible();
  await expect(page.getByRole("button", { name: "使用推荐值" })).toHaveCount(0);
});

test("balance actions distinguish batch entry from each account after cards load", async ({
  page,
}) => {
  await setup(page, { multipleAccounts: true });
  await login(page);
  await page.goto("/#/wealth");
  const batch = page.getByRole("button", { name: "批量更新余额", exact: true });
  for (const name of ["家庭信用卡", "备用信用卡"]) {
    const single = page.getByRole("button", {
      name: `更新余额：${name}`,
      exact: true,
    });
    await expect(single).toBeVisible();
    await expect(batch).toHaveCount(1);
    await single.click();
    const dialog = page.getByRole("dialog", { name: "更新余额", exact: true });
    await expect(
      dialog.getByRole("checkbox", { name: `${name} CNY`, exact: true }),
    ).toBeChecked();
    await expect(dialog.getByRole("checkbox", { checked: true })).toHaveCount(
      1,
    );
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  }
  await batch.click();
  const dialog = page.getByRole("dialog", { name: "更新余额", exact: true });
  await expect(dialog.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await dialog
    .getByRole("checkbox", { name: "家庭信用卡 CNY", exact: true })
    .check();
  await dialog
    .getByRole("checkbox", { name: "备用信用卡 CNY", exact: true })
    .check();
  await expect(dialog.getByRole("checkbox", { checked: true })).toHaveCount(2);
});

async function dropFiles(
  page: Page,
  files: { name: string; type: string; size?: number }[],
) {
  const transfer = await page.evaluateHandle((files) => {
    const data = new DataTransfer();
    for (const file of files)
      data.items.add(
        new File(
          [
            file.size === undefined
              ? "%PDF-1.4\nfixture"
              : new Uint8Array(file.size),
          ],
          file.name,
          { type: file.type },
        ),
      );
    return data;
  }, files);
  await page
    .locator(".drop-zone")
    .dispatchEvent("drop", { dataTransfer: transfer });
  await transfer.dispose();
}

test("PDF file limits clear rejected drops and preserve click selection", async ({
  page,
}) => {
  const fixture = await setup(page);
  await login(page);
  await page.goto("/#/statement");
  const input = page.getByLabel("PDF 账单", { exact: true });
  const valid = { name: "valid.pdf", type: "application/pdf" };
  for (const invalid of [
    [{ name: "image.pdf", type: "image/png" }],
    [{ name: "empty.pdf", type: "application/pdf", size: 0 }],
    [valid, { ...valid, name: "second.pdf" }],
    [{ ...valid, size: 20 * 1024 * 1024 + 1 }],
  ]) {
    await dropFiles(page, [valid]);
    await expect(page.getByText("已选择：valid.pdf")).toBeVisible();
    await dropFiles(page, invalid);
    await expect(page.getByRole("alert").first()).toContainText("PDF");
    expect(
      await input.evaluate((el: HTMLInputElement) => el.files?.length),
    ).toBe(0);
    await expect(page.getByText("已选择：valid.pdf")).toHaveCount(0);
  }
  await dropFiles(page, [
    { ...valid, name: "limit.PDF", type: "", size: 20 * 1024 * 1024 },
  ]);
  await expect(page.getByText("已选择：limit.PDF")).toBeVisible();
  const chooser = page.waitForEvent("filechooser");
  await page.getByText("拖拽 PDF 到这里，或点击选择", { exact: true }).click();
  await (
    await chooser
  ).setFiles({
    name: "clicked.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-fixture"),
  });
  await expect(page.getByText("已选择：clicked.pdf")).toBeVisible();
  expect(
    await input.evaluate((el: HTMLInputElement) => el.files?.[0]?.name),
  ).toBe("clicked.pdf");
  expect(fixture.writes).toEqual([]);
});

test("dropped password-protected PDF retries explicitly with a new key after a definitive password error", async ({
  page,
}) => {
  await setup(page);
  const keys: string[] = [];
  await page.route(
    "**/api/v1/accounts/account/statement-imports",
    async (route) => {
      keys.push(route.request().headers()["idempotency-key"]);
      const body = route.request().postDataBuffer()!.toString("utf8");
      expect(body).toContain('filename="locked.pdf"');
      expect(body).toContain(
        keys.length === 1 ? "fixture-wrong" : "fixture-correct",
      );
      await route.fulfill(
        keys.length === 1
          ? {
              status: 400,
              json: { error: { code: "STATEMENT_PASSWORD_INVALID" } },
            }
          : { json: statement(5) },
      );
    },
  );
  await login(page);
  await page.goto("/#/statement");
  await dropFiles(page, [{ name: "locked.pdf", type: "application/pdf" }]);
  await page.getByLabel("PDF 密码（如有）").fill("fixture-wrong");
  await page.getByRole("button", { name: "开始识别账单" }).click();
  await expect(
    page.getByText("PDF 密码不正确，请重新填写。", { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByLabel("PDF 密码（如有）")).toHaveValue("");
  await expect(page.getByText("已选择：locked.pdf")).toHaveCount(0);
  expect(
    await page.evaluate(() =>
      Object.keys(sessionStorage).filter((k) => k.startsWith("vl-upload:")),
    ),
  ).toEqual([]);
  await dropFiles(page, [{ name: "locked.pdf", type: "application/pdf" }]);
  await page.getByLabel("PDF 密码（如有）").fill("fixture-correct");
  await page.getByRole("button", { name: "开始识别账单" }).click();
  await expect(page.getByRole("heading", { name: "核对账单" })).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[0]).not.toBe(keys[1]);
});

test("PDF drop-zone accepts drag and drop, rejects non-PDF, and preserves the existing upload form", async ({
  page,
}) => {
  const fixture = await setup(page);
  await login(page);
  await page.goto("/#/statement");
  const zone = page.locator(".drop-zone");
  await expect(zone).toBeVisible();
  // Simulate a file dropped from the OS; do not trigger an import until the user confirms.
  const pdfTransfer = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["%PDF-1.4\\n1 0 obj\\n"], "test-statement.pdf", {
        type: "application/pdf",
      }),
    );
    return transfer;
  });
  await zone.dispatchEvent("dragenter", { dataTransfer: pdfTransfer });
  await expect(zone).toHaveClass(/dragging/);
  await zone.dispatchEvent("drop", { dataTransfer: pdfTransfer });
  await expect(zone).not.toHaveClass(/dragging/);
  await expect(zone.getByText("已选择：test-statement.pdf")).toBeVisible();
  expect(
    await page
      .locator('input[type="file"][name="file"]')
      .evaluate((el: HTMLInputElement) => ({
        name: el.files?.[0]?.name,
        count: el.files?.length,
      })),
  ).toEqual({ name: "test-statement.pdf", count: 1 });
  expect(
    fixture.writes.filter((entry) => entry.path.includes("/statement-imports")),
  ).toEqual([]);

  const badTransfer = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["not pdf"], "virus.txt", { type: "text/plain" }),
    );
    return transfer;
  });
  await zone.dispatchEvent("drop", { dataTransfer: badTransfer });
  await expect(page.getByRole("alert")).toContainText("PDF");
  await expect(zone.getByText("已选择：test-statement.pdf")).toHaveCount(0);
  expect(
    fixture.writes.filter((entry) => entry.path.includes("/statement-imports")),
  ).toEqual([]);
});

test("statement rematch previews unsaved category choices and only copies purpose by opt-in", async ({ page }) => {
  await setup(page);
  const receipt = statement(3);
  for (const row of receipt.draft.lines) Object.assign(row, {
    merchant: "TEST", category_id: "other", category_uncertain: true, remarks: "do not copy",
  });
  Object.assign(receipt.draft.lines[0], { occurred_on: "2026-08-31", posted_on: "2026-09-01" });
  await page.route("**/api/v1/ingestion-requests/statement", (r) => r.fulfill({ json: receipt }));
  let body: any;
  await page.route("**/api/v1/transactions/statement-matches/preview", (r) => {
    body = r.request().postDataJSON();
    return r.fulfill({ json: { groups: [{
      account_id: "account", merchant: "TEST", category_id: "food", content: "Breakfast",
      reason: "confirmed", items: [{ id: "row-1", version: null, row_no: 2, merchant: "TEST",
        transaction_type: "expense", has_content: false }],
    }] } });
  });
  await login(page);
  await page.goto("/#/statement/statement");
  await expect(page.locator(".posted-day")).toContainText("入账");
  await page.getByLabel("第 1 笔分类").selectOption("food");
  await page.getByLabel("第 1 笔消费内容").fill("Breakfast");
  await page.getByRole("button", { name: "重新智能匹配" }).click();
  await page.getByRole("button", { name: "勾选有建议的记录" }).click();
  expect(body.lines[0]).toMatchObject({ confirmed: true, category_id: "food", expense_content: "Breakfast" });
  expect(JSON.stringify(body)).not.toContain("do not copy");
  const copy = page.getByLabel(/也沿用用途/);
  await expect(copy).not.toBeChecked();
  await copy.check();
  await page.getByRole("button", { name: "应用到草稿" }).click();
  await expect(page.getByLabel("第 2 笔分类")).toHaveValue("food");
  await expect(page.getByLabel("第 2 笔消费内容")).toHaveValue("Breakfast");
  await expect(page.getByLabel("第 3 笔分类")).toHaveValue("other");
});

test("review rematch leaves ambiguous Grab rows unchecked and updates only selected versions", async ({ page }) => {
  await setup(page);
  await page.route("**/api/v1/transactions/statement-matches/preview", (r) => r.fulfill({
    json: { groups: [{ account_id: "account", merchant: "Grab · 待区分", category_id: null,
      content: null, reason: "mixed", items: ["ONE", "TWO"].map((id) => ({
        id, version: 4, merchant: "Grab* " + id, transaction_type: "expense", has_content: false,
        occurred_on: "2026-08-31", posted_on: "2026-09-01", original_amount: "8.00", original_currency: "SGD",
      })) }] },
  }));
  let body: any, key: string | undefined;
  await page.route("**/api/v1/transactions/statement-matches/apply", (r) => {
    body = r.request().postDataJSON();
    key = r.request().headers()["idempotency-key"];
    return r.fulfill({ json: { updated: 1 } });
  });
  await login(page);
  await page.goto("/#/review");
  await page.getByRole("button", { name: /补充资料/ }).click();
  await page.getByRole("button", { name: "重新智能匹配" }).click();
  await page.getByRole("button", { name: "勾选有建议的记录" }).click();
  const apply = page.getByRole("button", { name: "确认补充分类" });
  await expect(apply).toBeDisabled();
  await page.getByText(/逐笔核对/).click();
  await page.getByLabel("单笔分类 Grab* TWO").selectOption("travel");
  await apply.click();
  await expect(apply).toHaveCount(0);
  expect(key).toBeTruthy();
  expect(body).toEqual({ items: [{ id: "TWO", category_id: "travel", expected_version: 4 }] });
});

test("DBS preview remembers explicit contact choices, separates income and resolves outstanding rows", async ({
  page,
}) => {
  await setup(page);
  const receipt = statement(4);
  const rows = receipt.draft.lines;
  for (const [i, row] of rows.entries())
    Object.assign(row, {
      kind: "unknown",
      direction: i === 0 ? "out" : "in",
      aa_contact: i === 2 ? "OTHER" : "TEST XX",
      merchant: i === 2 ? "OTHER" : "TEST XX",
      aa: false,
      aa_default: false,
      transaction_type: null,
      category_id: null,
      original_currency: "SGD",
    });
  Object.assign(rows[3], {
    kind: "income",
    merchant: "GIRO Salary",
    aa_contact: null,
    transaction_type: "cash_income",
    category_id: "salary",
  });
  const warnings = rows
    .slice(0, 3)
    .map((r) => ({ code: "INVALID_TRANSACTION_TYPE", row_id: r.row_id }));
  Object.assign(receipt.draft, {
    identity_ok: false,
    warnings: [...warnings, { code: "STATEMENT_ACCOUNT_MISMATCH" }],
  });
  receipt.warnings = receipt.draft.warnings;
  await page.route("**/api/v1/categories*", (r) =>
    r.fulfill({
      json: {
        items: [
          { ...categories[0], id: "dine", name: "Dine" },
          {
            ...categories[0],
            id: "salary",
            name: "Salary",
            category_type: "income",
          },
        ],
        next_cursor: null,
      },
    }),
  );
  await page.route("**/api/v1/ingestion-requests/statement", (r) =>
    r.fulfill({ json: receipt }),
  );
  let patchBody: any;
  await page.route("**/api/v1/ingestion-requests/statement/draft", (r) => {
    patchBody = r.request().postDataJSON();
    return r.fulfill({
      json: {
        ...receipt,
        row_version: 2,
        draft: { ...receipt.draft, confirm_account_identity: true },
      },
    });
  });
  await login(page);
  await page.goto("/#/statement/statement");
  await expect(page.getByText("只看待检查 3")).toBeVisible();
  await page.getByLabel(/我核对过/).check();
  await expect(page.getByRole("alert", { name: "整单阻塞" })).toHaveCount(0);
  await page.getByLabel(/TEST XX/).check();
  await expect(page.getByText("只看待检查 1")).toBeVisible();
  await expect(page.getByLabel("第 1 笔性质")).toHaveValue("aa");
  await expect(page.getByLabel("第 2 笔分类")).toHaveValue("dine");
  await expect(page.getByLabel("第 4 笔分类")).toHaveValue("salary");
  await page.getByText("批量修改", { exact: true }).click();
  await page.getByLabel("勾选第 3 笔").check();
  await page.getByLabel("批量修改性质").selectOption("skip");
  await page.getByText("应用到草稿").click();
  await expect(page.getByText("只看待检查 0")).toBeVisible();
  await page.getByRole("button", { name: "确认导入整份账单" }).click();
  await expect.poll(() => patchBody?.confirm_account_identity).toBe(true);
  expect(patchBody.lines[0]).toMatchObject({
    aa: true,
    remember_aa: true,
    transaction_type: "expense",
  });
  expect(patchBody.lines[1]).toMatchObject({
    remember_aa: true,
    transaction_type: "refund",
    remarks: "AA 收回",
  });
  expect(patchBody.lines[2].action).toBe("skip");
  expect(patchBody.lines[2].remember_aa).toBeUndefined();
});

test("42-row statement shows at least 10 complete rows and imports with one confirmation", async ({
  page,
}) => {
  const state = await setup(page);
  await login(page);
  await page.goto("/#/statement/statement");
  await expect(page.getByTestId("statement-row")).toHaveCount(42);
  const visible = await page.getByTestId("statement-row").evaluateAll(
    (rows) =>
      rows.filter((el) => {
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight - 80;
      }).length,
  );
  await page.screenshot({
    path: "test-results/statement-desktop.png",
    fullPage: true,
  });
  expect(visible).toBeGreaterThanOrEqual(10);
  await page.getByRole("button", { name: "确认导入整份账单" }).click();
  await expect(page.getByRole("heading", { name: "账单已导入" })).toBeVisible();
  expect(state.writes.filter((w) => w.path.endsWith("/confirm"))).toHaveLength(
    1,
  );
  expect(state.writes.filter((w) => w.path.endsWith("/draft"))).toHaveLength(0);
});
test("100 rows retain inline edits across filters and reload; confirmation uses the saved version", async ({
  page,
}) => {
  const state = await setup(page, { count: 100, uncertain: true });
  await login(page);
  await page.goto("/#/statement/statement");
  await page.getByLabel("第 2 笔金额", { exact: true }).fill("88.80");
  await page.getByLabel("第 2 笔消费内容", { exact: true }).fill("牛奶、纸巾");
  await page.getByRole("button", { name: "只看待检查 1" }).click();
  await expect(page.getByTestId("statement-row")).toHaveCount(1);
  await page.getByRole("button", { name: "检查", exact: true }).click();
  await page.getByRole("button", { name: "这一笔已核对" }).click();
  await page.getByRole("button", { name: "全部 100 笔" }).click();
  await expect(page.getByLabel("第 2 笔金额", { exact: true })).toHaveValue(
    "88.80",
  );
  await page.reload();
  await expect(page.getByLabel("第 2 笔消费内容", { exact: true })).toHaveValue(
    "牛奶、纸巾",
  );
  await expect(page.getByLabel("第 2 笔金额", { exact: true })).toHaveValue(
    "88.80",
  );
  await page.getByRole("button", { name: "确认导入整份账单" }).click();
  await expect(page.getByRole("heading", { name: "账单已导入" })).toBeVisible();
  const patch = state.writes.find((w) => w.path.endsWith("/draft"))!;
  expect(patch.body.lines[0].confirm_facts).toBe(true);
  expect(patch.body.lines[1].original_amount).toBe("88.80");
  expect(patch.body.lines[1].expense_content).toBe("牛奶、纸巾");
  expect(patch.body.lines[1]).not.toHaveProperty("merchant");
  expect(patch.body.lines[2].confirm_facts).toBeUndefined();
  expect(
    state.writes.find((w) => w.path.endsWith("/confirm"))!.body
      .expected_version,
  ).toBe(4);
});
test("phone layout keeps page width within the viewport and table scrolling inside its container", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await login(page);
  await page.screenshot({
    path: "test-results/home-mobile.png",
    fullPage: true,
  });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await page.goto("/#/statement/statement");
  await expect(page.getByTestId("statement-row")).toHaveCount(42);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await page.screenshot({
    path: "test-results/statement-mobile.png",
    fullPage: true,
  });
});

test("an expiring login is renewed by the auth SDK without losing the open page", async ({
  page,
}) => {
  await page.clock.install();
  const state = await setup(page, { shortExpiry: true });
  await login(page);
  await page.goto("/#/wealth");
  await expect(
    page.getByRole("heading", { name: "家庭财富", exact: true }),
  ).toBeVisible();
  await page.clock.fastForward(90000);
  await expect.poll(() => state.refreshes).toBeGreaterThan(0);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "家庭财富", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "登录" })).toHaveCount(0);
});

test("logging out clears open financial views and local draft data in the other tab", async ({
  page,
  context,
}) => {
  await setup(page);
  await login(page);
  const other = await context.newPage();
  await setup(other);
  await other.goto("/#/statement/statement");
  await expect(other.getByTestId("statement-row")).toHaveCount(42);
  await other.getByLabel("第 2 笔金额", { exact: true }).fill("99.90");
  await page.getByRole("button", { name: "退出登录", exact: true }).click();
  await expect(other.getByRole("heading", { name: "登录" })).toBeVisible();
  expect(
    await other.evaluate(() =>
      Object.keys(sessionStorage).filter((k) => k.startsWith("vl-")),
    ),
  ).toEqual([]);
  await other.reload();
  await expect(other.getByRole("heading", { name: "登录" })).toBeVisible();
});

test("a PDF password error returns to upload instead of opening a failed draft", async ({
  page,
}) => {
  await setup(page);
  await page.route("**/api/v1/accounts/account/statement-imports", (r) =>
    r.fulfill({
      status: 400,
      json: {
        error: {
          code: "STATEMENT_PASSWORD_INVALID",
          details: { request_id: "failed-password" },
        },
      },
    }),
  );
  await login(page);
  await page.goto("/#/statement");
  await page.getByLabel("PDF 账单", { exact: true }).setInputFiles({
    name: "locked.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-fixture"),
  });
  await page.getByLabel("PDF 密码（如有）").fill("wrong-password");
  await page.getByRole("button", { name: "开始识别账单" }).click();
  await expect(
    page.getByText("PDF 密码不正确，请重新填写。", { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByLabel("PDF 密码（如有）")).toBeVisible();
  expect(page.url()).not.toContain("failed-password");
  expect(
    await page.evaluate(() =>
      Object.keys(sessionStorage).filter((k) => k.startsWith("vl-upload:")),
    ),
  ).toEqual([]);
});

test("mixed statement warnings resolve on review, expose real blockers, and import once", async ({
  page,
}) => {
  const state = await setup(page, { count: 5, mixedReview: true });
  await login(page);
  await page.goto("/#/statement/statement");
  await page.getByRole("button", { name: "只看待检查 4" }).click();
  await page
    .getByTestId("statement-row")
    .filter({ has: page.getByLabel("第 1 笔商户", { exact: true }) })
    .getByRole("button", { name: "检查", exact: true })
    .click();
  await page.getByRole("button", { name: "这一笔已核对", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "只看待检查 3" }),
  ).toBeVisible();
  await expect(page.getByLabel("第 1 笔商户", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "全部 5 笔" }).click();
  await expect(
    page
      .getByTestId("statement-row")
      .first()
      .getByRole("button", { name: "就绪" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "只看待检查 3" }).click();
  const invalid = page
    .getByTestId("statement-row")
    .filter({ has: page.getByLabel("第 2 笔商户", { exact: true }) });
  await expect(invalid).toContainText("请选择与收支性质相符的有效分类");
  await invalid.getByRole("button", { name: "检查", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("核对不能代替修改");
  await dialog.getByRole("button", { name: "保存修改并重新检查" }).click();
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "保存修改并重新检查" }),
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "只看待检查 3" }),
  ).toBeVisible();
  await expect(dialog).toContainText("请选择与收支性质相符的有效分类");
  await dialog
    .getByRole("combobox", { name: "支出分类", exact: true })
    .selectOption("food");
  await dialog.getByRole("button", { name: "保存修改并重新检查" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "只看待检查 2" }),
  ).toBeVisible();
  await page
    .getByTestId("statement-row")
    .first()
    .getByRole("button", { name: "检查", exact: true })
    .click();
  await expect(dialog).toContainText("请选择收入、消费或退款，或跳过这笔");
  await dialog
    .getByRole("combobox", { name: "交易性质", exact: true })
    .selectOption("expense");
  await dialog.getByRole("button", { name: "保存修改并重新检查" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "只看待检查 1" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "检查", exact: true }).click();
  await expect(dialog).toContainText("可能已经记过");
  await dialog
    .getByRole("button", { name: "这一笔已核对", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "只看待检查 0" }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "只看待检查 0" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "确认导入整份账单" }).click();
  await expect(page.getByRole("heading", { name: "账单已导入" })).toBeVisible();
  expect(state.writes.filter((w) => w.path.endsWith("/confirm"))).toHaveLength(
    1,
  );
  expect(
    state.writes.find((w) => w.path.endsWith("/draft"))!.body.lines[1]
      .confirm_facts,
  ).toBeUndefined();
});

for (const uncertain of [false, true]) {
  test(`PDF processing appears immediately, reassures during a wait, and ${uncertain ? "preserves recovery after network failure" : "clears on receipt"}`, async ({
    page,
  }) => {
    await page.clock.install();
    await setup(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let uploadKey: string | undefined;
    let uploads = 0;
    await page.route(
      "**/api/v1/accounts/account/statement-imports",
      async (r) => {
        uploads++;
        uploadKey = r.request().headers()["idempotency-key"];
        await gate;
        if (uncertain) await r.abort("failed");
        else await r.fulfill({ json: statement(5) });
      },
    );
    await page.route("**/api/v1/ingestion-requests/by-key/*", async (r) => {
      expect(r.request().url()).toContain(uploadKey);
      await r.fulfill({ json: statement(5) });
    });
    await login(page);
    await page.goto("/#/statement");
    if (uncertain)
      await dropFiles(page, [{ name: "card.pdf", type: "application/pdf" }]);
    else
      await page.getByLabel("PDF 账单", { exact: true }).setInputFiles({
        name: "card.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("%PDF-fixture"),
      });
    await page.getByRole("button", { name: "开始识别账单" }).click();
    await expect(
      page.getByRole("progressbar", { name: "账单识别进行中" }),
    ).toBeVisible();
    await expect(
      page.getByText("正在读取并识别账单，请稍候", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "正在识别…" }),
    ).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "开始识别账单" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "取消这次上传" }),
    ).toHaveCount(0);
    await page.clock.fastForward(31000);
    await expect(page.getByText(/识别仍在进行/)).toBeVisible();
    await expect(page.getByText("已等待 31 秒")).toBeVisible();
    release();
    if (uncertain) {
      await expect(
        page.getByRole("button", { name: "查询识别结果" }),
      ).toBeVisible();
      await expect(page.getByRole("progressbar")).toHaveCount(0);
      await page.reload();
      await page.getByRole("button", { name: "查询识别结果" }).click();
    }
    await expect(page.getByRole("heading", { name: "核对账单" })).toBeVisible();
    await expect(page.getByRole("progressbar")).toHaveCount(0);
    expect(uploads).toBe(1);
  });
}

test("current login identity changes with the signed-in account on mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await login(page);
  await expect(page.getByLabel("当前登录身份")).toContainText(
    "test@example.com",
  );
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "提醒与登录", exact: true }).click();
  await page
    .getByRole("button", { name: "退出登录", exact: true })
    .last()
    .click();
  await expect(page.getByRole("heading", { name: "登录" })).toBeVisible();
  await setup(page, {
    userEmail: "another-member@example.com",
    userId: "22222222-2222-4222-8222-222222222222",
  });
  await login(page);
  await expect(page.getByLabel("当前登录身份")).toContainText(
    "another-member@example.com",
  );
  await expect(page.getByLabel("当前登录身份")).not.toContainText(
    "test@example.com",
  );
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test("legacy global provider failure revalidates into actionable rows and imports once after correction", async ({
  page,
}) => {
  await setup(page, { count: 3 });
  const current: any = statement(3);
  current.warnings = current.draft.warnings = [
    {
      code: "IMPORT_CHANGED",
      message: "Provider evidence has conflicting financial facts.",
    },
  ];
  let patches = 0,
    confirmations = 0;
  await page.route(
    "**/api/v1/ingestion-requests/statement**",
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/draft")) {
        patches++;
        const body = route.request().postDataJSON();
        expect(body.expected_version).toBe(current.row_version);
        for (const edit of body.lines)
          Object.assign(
            current.draft.lines.find((r: any) => r.row_id === edit.row_id),
            edit,
          );
        current.warnings = current.draft.warnings =
          current.draft.lines[1].original_amount ===
          current.draft.lines[0].original_amount
            ? []
            : [0, 1].map((i) => ({
                code: "STATEMENT_PROVIDER_CONFLICT",
                row_id: `row-${i}`,
              }));
        current.row_version++;
      } else if (path.endsWith("/confirm")) {
        confirmations++;
        expect(current.warnings).toEqual([]);
        expect(route.request().postDataJSON().expected_version).toBe(
          current.row_version,
        );
        current.status = "committed";
        current.counts = { create: 2, link: 1, skip: 0 };
      }
      await route.fulfill({ json: current });
    },
  );
  await login(page);
  await page.goto("/#/statement/statement");
  const global = page.getByRole("alert", { name: "整单阻塞" });
  await expect(global).toBeVisible();
  await expect(
    global.getByRole("button", { name: "保存修改并重新检查整份账单" }),
  ).toBeEnabled();
  await expect(
    page.getByText("还有几处需要检查，已在列表中标出。"),
  ).toHaveCount(0);
  // The normal final-confirm action also revalidates legacy global warnings,
  // even if the user has made no new edits, instead of trapping the old receipt.
  await page.getByRole("button", { name: "确认导入整份账单" }).click();
  await expect(
    page.getByRole("button", { name: "只看待检查 2" }),
  ).toBeVisible();
  await expect(page.getByTestId("statement-row")).toHaveCount(2);
  await expect(global).toHaveCount(0);
  expect(patches).toBe(1);
  expect(confirmations).toBe(0);
  await expect(page.getByTestId("statement-row").first()).toContainText(
    "银行交易编号",
  );
  await page
    .getByTestId("statement-row")
    .nth(1)
    .getByRole("button", { name: "检查", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("仅点击已核对不能解除冲突");
  await dialog.getByRole("button", { name: "保存修改并重新检查" }).click();
  await expect(
    dialog.getByRole("button", { name: "保存修改并重新检查" }),
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "只看待检查 2" }),
  ).toBeVisible();
  await dialog.getByLabel("交易金额", { exact: true }).fill("28");
  await dialog.getByRole("button", { name: "保存修改并重新检查" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "只看待检查 0" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "确认导入整份账单" }).click();
  await expect(page.getByRole("heading", { name: "账单已导入" })).toBeVisible();
  expect(confirmations).toBe(1);
});

for (const source of ["draft", "confirm"]) {
  test(`a global ${source} blocker shows explicit recovery instead of directing users to zero review rows`, async ({
    page,
  }) => {
    await setup(page, { count: 3 });
    const current: any = statement(3);
    let failed = false,
      commits = 0;
    await page.route(
      "**/api/v1/ingestion-requests/statement**",
      async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (route.request().method() !== "GET") {
          const body = route.request().postDataJSON();
          expect(body.expected_version).toBe(current.row_version);
          if (path.endsWith("/draft") && body.period_start)
            current.draft.period_start = body.period_start;
          current.row_version++;
          if (!failed && path.endsWith(`/${source}`)) {
            failed = true;
            current.warnings = current.draft.warnings = [
              {
                code: "IMPORT_CHANGED",
                message: "Reload statement validation before saving.",
              },
            ];
          } else if (path.endsWith("/draft")) {
            current.warnings = current.draft.warnings = [];
          } else if (path.endsWith("/confirm")) {
            expect(current.warnings).toEqual([]);
            commits++;
            current.status = "committed";
          }
        }
        await route.fulfill({ json: current });
      },
    );
    await login(page);
    await page.goto("/#/statement/statement");
    if (source === "draft")
      await page.getByLabel("账单开始日期").fill("2026-08-31");
    await page.getByRole("button", { name: "确认导入整份账单" }).click();
    const global = page.getByRole("alert", { name: "整单阻塞" });
    await expect(global).toBeVisible();
    await expect(global).toContainText("未保存任何一笔交易");
    await expect(
      page.getByRole("button", { name: "只看待检查 0" }),
    ).toBeVisible();
    await expect(
      page.getByText(/已在列表中标出|请再看一下标出的记录/),
    ).toHaveCount(0);
    expect(commits).toBe(0);
    await global
      .getByRole("button", { name: "保存修改并重新检查整份账单" })
      .click();
    await expect(global).toHaveCount(0);
    if (source === "draft")
      await expect(page.getByLabel("账单开始日期")).toHaveValue("2026-08-31");
    expect(commits).toBe(0);
    await page.getByRole("button", { name: "确认导入整份账单" }).click();
    await expect(
      page.getByRole("heading", { name: "账单已导入" }),
    ).toBeVisible();
    expect(commits).toBe(1);
  });
}

test("legacy repeated PDF references revalidate and import every row without merchant edits", async ({
  page,
}) => {
  await setup(page, { count: 7 });
  const current: any = statement(7);
  const references = [
    "A-9MALQB8WWS7EAV",
    "A-9MALQB8WWS7EAV",
    "A-9M8VV2DGWQ6LAV",
    "A-9M8VV2DGWQ6LAV",
    "A-9LC54QKWWS94AV",
    "A-9LC54QKWWS94AV",
    "A-9LC54QKWWS94AV",
  ];
  const amounts = ["26.50", "10.00", "15.30", "2.00", "2.00", "20.00", "20.00"];
  current.draft.lines.forEach((line: any, i: number) =>
    Object.assign(line, {
      merchant: "Grab* " + references[i],
      original_amount: amounts[i],
      provider_transaction_id: references[i],
      original_currency: "SGD",
    }),
  );
  current.warnings = current.draft.warnings = current.draft.lines.map(
    (line: any) => ({
      code: "STATEMENT_PROVIDER_CONFLICT",
      row_id: line.row_id,
    }),
  );
  let patches = 0,
    confirmations = 0;
  await page.route(
    "**/api/v1/ingestion-requests/statement**",
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/draft")) {
        patches++;
        const body = route.request().postDataJSON();
        expect(body.lines.map((r: any) => r.row_id)).toEqual(
          current.draft.lines.map((r: any) => r.row_id),
        );
        expect(
          body.lines.every((r: any) => !r.merchant && !r.original_amount),
        ).toBe(true);
        current.draft.lines.forEach((line: any) =>
          Object.assign(line, {
            provider_reference: line.provider_transaction_id,
            provider_transaction_id: null,
          }),
        );
        current.warnings = current.draft.warnings = [];
        current.row_version++;
      } else if (path.endsWith("/confirm")) {
        confirmations++;
        expect(patches).toBe(1);
        expect(route.request().postDataJSON().expected_version).toBe(
          current.row_version,
        );
        expect(current.draft.lines.map((r: any) => r.merchant)).toEqual(
          references.map((r) => "Grab* " + r),
        );
        expect(current.draft.lines.map((r: any) => r.original_amount)).toEqual(
          amounts,
        );
        current.status = "committed";
        current.counts = { create: 7, link: 0, skip: 0 };
      }
      await route.fulfill({ json: current });
    },
  );
  await login(page);
  await page.goto("/#/statement/statement");
  await expect(
    page.getByRole("button", { name: "只看待检查 7" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "确认导入整份账单" }).click();
  await expect(page.getByRole("heading", { name: "账单已导入" })).toBeVisible();
  expect(confirmations).toBe(1);
});

test("schedule catch-up gates spending and exposes recoverable failure", async ({
  page,
}) => {
  await setup(page);
  await login(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const keys: string[] = [];
  let attempts = 0;
  let reportReads = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/v1/reports/spending") reportReads++;
  });
  await page.route("**/api/v1/spending-schedules/materialize", async (r) => {
    keys.push(r.request().headers()["idempotency-key"]);
    attempts++;
    if (attempts === 1) {
      await gate;
      await r.fulfill({
        status: 503,
        json: { error: { code: "UNAVAILABLE" } },
      });
    } else
      await r.fulfill({ json: { schedules_current_through: "2026-09-20" } });
  });
  await page.getByRole("navigation", { name: "主要导航" }).getByRole("link", { name: "收支明细" }).click();
  await expect(page.getByText("正在补记到期月度支出，请稍候…")).toBeVisible();
  expect(reportReads).toBe(0);
  release();
  await expect(
    page.getByText("月度计划补记未完成，以下支出可能不完整。"),
  ).toBeVisible();
  await expect.poll(() => reportReads).toBe(1);
  await page.getByRole("button", { name: "重试补记" }).click();
  await expect(page.getByText("月度计划已检查至 2026-09-20")).toBeVisible();
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
  await expect(
    page.getByText("月度计划补记未完成，以下支出可能不完整。"),
  ).toHaveCount(0);
});
