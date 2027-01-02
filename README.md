# VibeLedger

供家庭成员共同使用的收支与财富记录工具。收支截图由 Gemini 提取，网页处理日常记账、账单导入、账户余额和投资收益。

用户确认项目已实际上线使用。本说明依据仓库实现；当前线上镜像、数据库、权限和定时任务配置仍须以实际部署为准，不能从旧 staging / cutover 记录推定。

## 功能

| 网页入口 | 当前功能 |
| --- | --- |
| 总览 | 月收入、净支出和结余、本月支出分类、最近交易、财富覆盖、余额更新提醒、待处理数量 |
| 收支明细 | 按月查看、补录与筛选收入／消费／退款、确认或撤销零收入、修改与作废、循环／分期支出计划 |
| 收支分析 | 月度分类占比、收入与净支出及结余折线、分类对比、月度变化排行、按需生成 AI 消费建议 |
| 家庭财富 | 手动或截图更新余额、纠错与作废、历史财富、资产风险分布、投资区间投入／取出确认 |
| 待处理 | 识别草稿、已保存交易补资料、计划重复候选、异常投资估算 |
| 账单导入 | 为选定账户上传 PDF，审核交易、处理重复、整单提交，可独立选择期末余额 |
| 设置 | 账户归属（真实家庭成员）／范围／别名／生命周期、分类、投资提醒阈值、当前用户的设备凭据、Gemini 识别模型监测 |

在总览或「收支明细」点「记收入」。工资、奖金和津贴选 Salary，收到的红包和礼金选 Gift Income，银行利息和现金分红可按月汇总为 Interest，其他收入选 Other income。不同币种分别记录。历史补录默认所选月份最后一天，按实际收款日期调整。

在「账单导入」选择账户并上传月结单。DBS Multiplier 的 SGD 明细会先按银行表格核对收付方向、逐笔余额与跨页合计。GIRO Salary 和 Interest Earned 分别预填 Salary 和 Interest。若已手动汇总当月利息，请核对后跳过已计入的行，避免重复。PayLah 钱包转出默认跳过。

在预览的「常用 AA 同事」勾选银行显示名，待确认的同名转出记 Dine，转入按到账日记 AA 收回，冲减 Dine 且不增加收入。整单确认后，此账户会记住勾选或取消的选择。银行遮挡姓名可能导致同名或不同写法，请核对后再记住。只想改本次可直接选择该行性质或用「批量修改」。其余个人往来须核对。已有草稿不会自动重新解析，如需重来请先核对并放弃原草稿，再上传同一文件。

Mari 信用卡新币月结单按银行入账日核对账期，按实际交易日统计。消费跨期且缺入账日时，打开该笔单独核实。信用卡返现单列抵减净支出，还款默认跳过。已导入的收入和交易日期保持原样。

在「核对账单」或「待处理 → 补充资料」点「重新智能匹配」，可按账户和商户给多笔账单交易补分类。勾选建议或展开逐笔选择，混合打车和外卖的 Grab 需自行区分。消费用途可留空，勾选「也沿用用途」只填空白，不复制备注。草稿仍需整单确认。已入账的记录直接补资料，无须再次上传。

「家庭财富」默认展示全家合计，本人名下的账户和余额更新提醒排在前面。可按成员或未分配账户筛选，当前小计与风险分布随之更新。历史净资产和投资收益保留全家范围。

月结余按已记录收入减净支出计算。没有收入记录时显示「收入未补录」，确实没有收入可在「收支明细」确认零收入。后续补记会使该确认失效。汇率不全时不计算结余。结余只反映已记录的收支，不会改动账户余额。

在「收支分析」选择月份，默认查看截至本月的 12 个月，也可切换到 3、6 或 24 个月。本月没有消费或退款时，优先选中范围内最近有记录的月份。点选折线上的月份更新整页，点图例可单看净支出，点环形图或分类行查看当月明细。展开「原币汇总」可分别核对各币种。分类趋势最多同时比较 4 类。原「收支明细 → 支出分析」保留区间消费总额视图。

本月观察随报表生成。只有点击「分析本月消费」才会向当前 Gemini 模型发送所选月的已记录收支、部分分类汇总与历史对比，不发送交易原文、截图、成员或账户资料。建议仅显示在当前页面，切换月份会清除。比较范围与缺口处理见[分析口径](docs/architecture/CONTRACTS.md#收支分析)。

iPhone Shortcut 与网页共用收支识别。证据明确的单笔消费可直接保存，收入需核对后确认。转账和信用卡还款不计收入，设备识别到退款时提示转到网页记录。实际导出文件的行为和限制见 [Shortcut 核对](docs/architecture/SHORTCUT_COMPATIBILITY_BOUNDARY.md)。

手机或电脑可在总览、收支明细选择「截图记账」，也可将 `/#/capture` 添加到主屏幕。选择一张或多张 PNG／JPEG，每张对应一笔交易，逐张填写可选备注后点击识别。截图依次上传，先出草稿，确认勾选项后才入账。收入、退款、冲突、分期、疑似重复和日期不明的记录单独核对。已识别的草稿也可留到「待处理」。

识别期间保持页面打开且联网。未上传的截图和备注仅在当前页面，刷新后需重新选择。已发送的请求在当前标签页按登录身份和请求键恢复，结果不明时先查询，查无结果时可取消原请求。明确识别失败的项目可手动放回待识别列表。网页和 Shortcut 可同时使用。

[Android 轻记](ai-ledger-android/README.md) 提供原生 Kotlin / Compose 单图选择与系统分享入口，复用相同后端和家庭账本，使用独立设备 Token。构建、网络恢复规则及尚需真机验证的项目见其说明。

消费截图和自然语言修订遇到短暂的 Gemini 故障时，后端在同一次请求内最多尝试三次。提示“本次未入账”表示该请求已经结束；结果未知时仍要用原请求查询。

打开「设置 → 提醒与登录 → 识别模型监测」可分别查看密钥对目录的访问情况、目录中的生成能力和 Google 停用公告。遇到网络、权限或格式问题时，网页说明哪一项未核实，并在有记录时显示本浏览器上次完整核实的时间与结果。停用风险和候选型号会在网页顶部提醒，切换需人工确认。[监测范围与验证方式](docs/testing/EXPENSE_GEMINI_LIVE_SMOKE.md)

消费截图的可选备注可以一次指定多个信息，例如「用 ABC Credit A 付款，trip，机场打车」。账户名支持空格、连字符和大小写差异。可在账户别名中配置「某银行尾号 0123」等标识，只填尾号即可，无需完整卡号。付款账户冲突、多项互斥分类或明确的金额、币种、日期矛盾会进入待确认。分类规则和证据边界见[消费识别](docs/architecture/CONTRACTS.md#4-消费识别分类与纠错)。

在「待处理」或「收支明细」纠正截图消费后，下一次识别会参考已确认的相似纠正。家庭共享分类偏好，账户按原上传者和消费币种区分。回执注明参考笔数，网页「设置 → 提醒与登录 → 从纠正中学习」显示统计。学习只影响新提案，不回写历史交易，不额外调用 Gemini。[学习范围与门槛](docs/architecture/CONTRACTS.md#从纠正中学习)

## 架构与数据流

```mermaid
flowchart LR
    Phone[iPhone Shortcut / Android App / 设备令牌] --> API[FastAPI]
    Browser[React / Supabase 登录] --> Web[Node 同源代理]
    Web --> API
    Fallback[Streamlit 备用界面] --> API
    API --> AI[Gemini 提取与草稿纠错]
    API --> DB[PostgreSQL 私有 schema]
    API --> FX[参考汇率服务]
    Job[Google OIDC 定时调用] --> API
```

- `ai-ledger-web/`：React、TypeScript、Vite；`server.mjs` 提供静态页面、公开 `/config` 与固定目标的 `/api/v1/*` 代理。网页直接向 Supabase Auth 登录，财务数据全部经过 FastAPI。
- `ai-ledger-backend/app/`：路由负责协议与认证，services 编排回执和事务，domain 验证业务，repositories 访问 PostgreSQL。Gemini 仅返回候选事实，不能决定权限或直接入账。
- PostgreSQL：16 张应用表加 `schema_migrations`，覆盖身份与配置、支出、余额观察、投资区间输入、月度计划、账单证据、汇率、持久回执与追加式审计。
- `ai-ledger-dashboard/`：保留的 Streamlit REST 客户端，没有财务数据库直连；不是 React 的启动入口。

截图／PDF 请求先保留幂等回执，释放数据库连接后识别，再重新检查身份、版本和引用。明确证据按规则提交，否则保存草稿。确认时，财务记录、证据关联、审计和终态回执在同一事务完成。网络结果未知时按原键恢复，不能直接换键重发。

## 关键业务规则

1. **支出与余额是两套独立事实。** 消费不会扣账户余额；余额更新不会生成消费、收入、转账或校准交易。没有推算余额、银行流水对账或信用卡结算分录。
2. **未知不等于零。** 财富取每个账户截至指定时刻的最后有效观察；缺余额或汇率时仅展示已知小计，完整总额为 `null`。旧余额仍计入已知金额，并显示日期与陈旧提醒。
3. 账户范围必须不重叠。负债用负余额，信用卡需要全部欠款而非本月账单／信用额度；溢缴款为正资产。风险分布只以正资产为分母。
4. 消费、退款、现金收入均保存正原币金额；净支出为消费减退款，退款在收到日抵减。转账与还款不计支出。收入独立展示，不据此计算储蓄率。
5. 投资区间收益 = 期末余额 − 期初余额 − 投入 + 取出。未确认完整外部资金流时按零估算，必须标为估算；明确确认零也属于确认。收益不会生成收入记录。
6. 金额使用 PostgreSQL NUMERIC、Python Decimal、JSON 十进制字符串；币种和小数位严格校验。业务日期和计划到期按家庭时区处理，账户日期边界的现有差异见详细约束。
7. 持久幂等、版本检查、家庭隔离、整单原子提交、不可修改的审计是数据一致性的核心。作废／替换保留历史，不能硬删记录来“修复”财务数据。

确认、去重、余额范围、收益配对和时效规则见 [业务约束](docs/architecture/CONTRACTS.md)。API 字段以 [生成的 OpenAPI](docs/api/openapi.json) 和路由实现为准，不维护第二份手写字段表。

## 本地运行

基准环境：Python 3.13、Node 24（最低 22.12）、PostgreSQL 17。后端固定依赖在 `requirements.txt`，网页使用 `package-lock.json`。

在 `ai-ledger-backend/` 创建并激活虚拟环境，然后安装、启动：

```sh
python -m venv .venv
# 激活 .venv 后执行：
python -m pip install -r requirements.txt
uvicorn app.main:app --host 127.0.0.1 --port 8000
```

通过环境变量或该目录的私有 `.env` 配置 `ENVIRONMENT=development`、本地 `DATABASE_URL`、独立 `DB_SCHEMA` 和认证；识别需要 `GEMINI_API_KEY`，默认模型为 `gemini-3.5-flash-lite`。示例 `.env.example` 的阶段注释／HMAC 配置不能直接作为生产配置。

仅对明确的本地开发数据库，用 operator 凭据初始化：

```sh
python -m migrations.runner
python scripts/bootstrap_simplified.py --owner-auth-subject <verified-auth-subject> --owner-email <email>
```

bootstrap 创建示例账户和分类，不创建余额或交易；默认家庭起始日为 2026-01-01，适合测试种子。真实家庭须先确定起始日／币种／时区与身份映射，登录不会自动建立用户或成员关系。迁移 runner 拒绝 `production`，不能通过改环境标签绕过。

网页在 `ai-ledger-web/` 运行：

```sh
npm ci
npm run dev
```

Node 进程需显式配置 `BACKEND_URL=http://127.0.0.1:8000`、`SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`（仅 `sb_publishable_...`）及与家庭一致的 `DASHBOARD_TIMEZONE`。本地默认监听 `127.0.0.1:3000`，容器通过环境改为 `0.0.0.0:8080`；Node 不自动加载后端 `.env`。生产模式先 `npm run build` 再 `npm start`。

备用 Streamlit：在 `ai-ledger-dashboard/` 安装其 `requirements.txt`，使用同一组前端参数执行 `streamlit run app.py`。认证和命令恢复状态保存在服务端会话中，与 React 的浏览器持久登录不同。

## 测试与部署

测试入口、隔离数据库要求和开发约束见 [AGENTS.md](AGENTS.md)。CI 覆盖后端单元／PostgreSQL／迁移／并发、Streamlit、React／浏览器及容器；mock 通过不代表真实 Gemini、iPhone 或线上配置已验证。

消费内容升级包含追加迁移 `0002_expense_content.sql`；部署顺序和历史记录处理见 [升级说明](docs/deployment/EXPENSE_CONTENT_UPGRADE.md)。

各应用有独立 Dockerfile；后端容器监听 7860，网页监听 8080。FastAPI 启动不执行 DDL。`/health` 只证明进程可用，`/ready` 检查数据库 lineage／checksum 和 Gemini 密钥是否配置，不执行真实识别。无 Gemini 时仍可启动并以 degraded 状态提供手动功能。

部署参数、Supabase JWKS、数据库权限、定时计划与回滚边界见 [运维说明](docs/deployment/S6_PRODUCTION_CUTOVER.md)。该文件保留旧名称以维持 SQL 引用，内容已改为持续运维说明。部署或生产写入依据该次任务授权。

## 文档入口

- [AGENTS.md](AGENTS.md)：新的 Codex 会话先读的开发指令。
- [业务约束](docs/architecture/CONTRACTS.md)：财务语义与事务边界。
- [Shortcut 核对](docs/architecture/SHORTCUT_COMPATIBILITY_BOUNDARY.md)：实际动作与协议、设备端限制。
- [运维说明](docs/deployment/S6_PRODUCTION_CUTOVER.md)：配置、初始化、持续运行与恢复。
- [真实 Gemini 诊断](docs/testing/EXPENSE_GEMINI_LIVE_SMOKE.md)：显式选择的无账本写入检查。

`ai-ledger-dashboard/README.md` 仅额外保留平台部署元数据；OpenAPI、operator SQL 和已有截图保留。未被测试使用且含旧结算字段／错误手机行为的手写协议 JSON 已移除，以生成契约和运行测试为准。

阶段计划和旧验收细节保存在 Git 历史，不作为当前上线状态或未来开发待办。
