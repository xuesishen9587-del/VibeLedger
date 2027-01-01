# 真实 Gemini 诊断

## 模型监测与候选确认

网页登录后自动查询 `GET /api/v1/gemini/status`。页面可见时每 15 分钟读取一次，回到前台也会检查，两次自动查询间隔至少 10 分钟。正常结果在每个后端进程内缓存 6 小时，未能核实的结果缓存 10 分钟。「刷新状态」重新读取服务端结果，不能绕过缓存。无定时任务、邮件或后台推送，关闭网页期间不会通知。模型状态不影响手动记账与服务就绪检查。

仅浏览器成员可访问。服务端先结束数据库连接，再读取 [Google 停用时间表](https://aistudio.google.com/docs/deprecations) 的 Markdown 和 [模型目录](https://ai.google.dev/api/models)。密钥只在目录请求的请求头中使用。检查不发送截图或账本，不调用生成接口。目录支持 generateContent 不保证当前配额、图片、PDF、结构化输出或实际准确度。公告结构变化、服务暂时不可达、目录分页不全等情况显示未核实，不能据此断言模型已停用。

停用风险出现时，从目录可用且公告未列停用日的版本化 Flash／Flash-Lite 中选出待验证型号。优先 Google 明确推荐的合适替代型号，其次按同系列和版本号选择。排除预览、滚动别名和专用媒体型号。时间表中的日期为最早可能停用时间。网页只读，不能修改模型。确认切换前，核对价格、配额及接口迁移说明，在隔离环境使用合成样本验证消费截图、修订、余额截图和 PDF。只有用户确认并另行授权发布后才更新环境中的 GEMINI_MODEL，保留旧配置供回退。

## 临时错误与请求恢复

消费截图及自然语言修订在应用层最多尝试三次，SDK 内部只调用一次。仅 408、429、500、502、503、504 及网络或超时异常触发重试。两次等待分别约为 1 秒和 2 秒，加至多 0.5 秒随机延迟，并尊重 Retry-After。模型调用共用 42 秒预算，单次超时上限 40 秒；初次消费提取保留原先的 45 秒超时检查。剩余时间不足时不追加尝试。解析和校验失败、配置错误不重试。该策略不适用于余额或 PDF 识别。

查询 `gemini_retry` 日志可见下一次调用序号和等待毫秒数；`gemini_failure` 记录最后的失败类别。一次请求可能包含多个计费的模型调用。V2 即使收到 HTTP 200 也可能是失败回执，运维统计须按回执状态和诊断日志区分，不能直接用 HTTP 成功率代表入账率。

CI 替换外部 Gemini 调用；通过不能证明当前部署的模型接受结构化 schema。此检查为显式选择的外部调用，会发送图片，但不写账本。不把 API key 写进命令、日志或截图。

## 无账本写入检查

在安装后端依赖的 ai-ledger-backend 环境执行 scripts/smoke_expense_gemini.py。通过私有环境加载 GEMINI_API_KEY，并核对 GEMINI_MODEL；默认 gemini-3.5-flash-lite，部署覆盖需另查。

使用获准、脱敏、可读且包含消费金额／币种／完整日期／商户的 JPEG 或 PNG。以下仅为虚构样例，实际事实须与图一致：

```sh
python scripts/smoke_expense_gemini.py --image /private/demo.png --amount 12.50 --currency SGD --date 2026-09-20 --merchant "Demo Cafe" --revision
```

脚本直接使用当前 GeminiService，核对提取事实、性质与日期证据，并检查合成修订只改变金额。不连接 DB、不创建／确认回执；仅输出诊断 UUID 与成功／失败摘要。参数若含真实财务事实也应置于私有非记录会话。通过只证明该图片的 live transport 和本地解析，不代表所有银行／截图均可用。

若要模拟实际部署，需使用相同依赖／配置／网络。默认后端 Dockerfile 不复制 scripts，因此不能假设运行容器内已有此脚本；使用对应 commit 的私有诊断环境，不能临时改线上服务来凑环境。

## 可选手机端验证

手机测试会写真实记录，须有本次明确范围／授权，或使用独立测试家庭。生产 Shortcut 已由用户确认，两人共用同一逻辑；按 [实际动作](../architecture/SHORTCUT_COMPATIBILITY_BOUNDARY.md) 判断它能展示哪些字段，待确认事实应在网页核对。

只保留必要的版本／模型、request_id、结果与是否保存证据，不记录 bearer、截图、原始响应或提示。网络未知按原键 GET 恢复；修订保持待确认，确认／重放不得新增第二笔。failed 为持久终态，升级后同键不会重新识别；核实无财务写入后，才可有意新建一次测试。

不要求重做历史两人／20 张截图验收，也不自动部署或触发真实消费。

## 安全诊断

以 gemini_failure 和诊断／回执 request_id 过滤日志。允许字段只有 operation、request_id、category、phase、exception class、数字 upstream status。

类别包括 upstream、timeout、response_parse、response_validation、domain_validation、configuration。上游 400 本身不能证明 schema 错误；通过直接诊断缩小范围。禁止启用泄漏请求／SDK 内容的 debug 日志或记录异常正文、traceback、headers、模型响应、密码与 prompts。

公开 API 返回通用 CAPTURE_DEPENDENCY_UNAVAILABLE。失败必须保留回执恢复和草稿修订原子性，不靠打印私有内容排查。
