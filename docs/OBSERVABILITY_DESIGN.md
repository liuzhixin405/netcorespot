# CryptoSpot 可观测性（监控）设计文档

> **版本**：v1.0
> **目标**：指标、链路、日志三件套覆盖 HTTP、SignalR、撮合、订单簿、行情、AI、风控、数据库、外部依赖与 .NET 运行时，并配套 Grafana 看板与告警
> **方案**：OpenTelemetry .NET 自动插桩（外部注入，代码不引用任何 OpenTelemetry 包）+ BCL `System.Diagnostics.Metrics` / `ActivitySource` 业务埋点
> **后端**：本地 `grafana/otel-lgtm`（OTLP 4317/4318 → Prometheus / Tempo / Loki，Grafana 3000）
> **状态**：🟢 已实现并在本地验证

---

## 目录

1. [背景与目标](#1-背景与目标)
2. [总体架构](#2-总体架构)
3. [采集方式：外部注入](#3-采集方式外部注入)
4. [业务指标](#4-业务指标)
5. [链路](#5-链路)
6. [日志](#6-日志)
7. [Grafana 看板](#7-grafana-看板)
8. [告警规则](#8-告警规则)
9. [本地运行与验收](#9-本地运行与验收)
10. [代码改动清单](#10-代码改动清单)
11. [已知问题与暂缓优化](#11-已知问题与暂缓优化)

---

## 1. 背景与目标

### 1.1 现状（改造前）

- 只有 `CryptoSpot.MarketData` 一个 Meter（行情连接 / 消息数），没有任何导出器，指标无处可看。
- `/health` 只能被动轮询；撮合、下单、AI、风控等核心路径没有指标或链路。
- `Program.cs` 中 `builder.Logging.ClearProviders()` 只保留控制台日志。

### 1.2 目标

| 目标 | 说明 |
|------|------|
| 代码零 OTel 依赖 | 导出、采样、端点全部由进程外环境变量控制，换后端不改代码 |
| 框架层全覆盖 | ASP.NET Core、Kestrel、SignalR、认证授权、限流、EF Core、MySqlConnector、HttpClient、DNS、GC、线程池、进程 |
| 业务层可见 | 下单 / 拒单 / 撤单、撮合耗时与结果、成交笔数 / 量 / 额、队列积压、订单簿、推送、AI 调用与熔断、风控、健康状态 |
| 端到端链路 | HTTP 下单 → 撮合 → 结算 → SQL 在同一条 trace 里 |
| 日志关联 | ILogger 日志进入 Loki，带 trace_id，可从链路跳到日志 |

---

## 2. 总体架构

```
                 ┌──────────────────────── CryptoSpot.API 进程 ───────────────────────┐
环境变量注入 ──▶ │ DOTNET_STARTUP_HOOKS + CLR Profiler（OpenTelemetry .NET Auto v1.20.0） │
                 │   ├─ 框架 Meter / ActivitySource（ASP.NET Core、EF Core、HttpClient…） │
                 │   ├─ 业务 Meter：CryptoSpot.*（BCL System.Diagnostics.Metrics）        │
                 │   ├─ 业务 ActivitySource：CryptoSpot.MatchEngine / CryptoSpot.Risk    │
                 │   └─ ILogger → OTLP Logs                                             │
                 └───────────────────────────────┬──────────────────────────────────────┘
                                                 │ OTLP http/protobuf :4318
                                   ┌─────────────▼─────────────┐
                                   │ grafana/otel-lgtm（docker）│
                                   │ Collector → Prometheus     │──▶ 指标 + spanmetrics
                                   │           → Tempo          │──▶ 链路
                                   │           → Loki           │──▶ 日志
                                   │ Grafana :3000              │◀── grafana-provision.mjs
                                   └────────────────────────────┘     （看板 + 告警）
```

资源属性：`service.name=cryptospot-api`、`service.namespace=cryptospot`、`deployment.environment.name=local`、`service.version=<git 短哈希>`。
Prometheus 中对应 `job="cryptospot/cryptospot-api"`。

---

## 3. 采集方式：外部注入

依据官方文档 <https://github.com/open-telemetry/opentelemetry-dotnet-instrumentation/blob/main/docs/config.md>。

启动脚本 `scripts/observability/run-api-otel.sh`：

1. 首次运行下载官方 Windows 发行包到 `.local/otel-dotnet-auto/`（校验 SHA256，`.local/` 不提交）。
2. 构建 API（构建进程本身不注入）。
3. 设置 OTLP 端点、资源属性、导出间隔（10s）。
4. 用官方 `instrument.sh` 设置 `DOTNET_STARTUP_HOOKS` 与 CLR Profiler 环境变量后启动 `CryptoSpot.API.dll`。

关键环境变量：

| 变量 | 值 | 作用 |
|------|----|------|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | otel-lgtm 的 OTLP HTTP |
| `OTEL_METRIC_EXPORT_INTERVAL` | `10000` | 指标 10 秒导出一次 |
| `OTEL_DOTNET_AUTO_METRICS_ADDITIONAL_SOURCES` | `CryptoSpot.*` + ASP.NET Core 内置 Meter + `Microsoft.EntityFrameworkCore`、`MySqlConnector`、`Polly`、`System.Net.*` | 自动插桩默认不订阅的 Meter |
| `OTEL_DOTNET_AUTO_TRACES_ADDITIONAL_SOURCES` | `CryptoSpot.*,Microsoft.AspNetCore.SignalR.Server` | 业务 span 与 SignalR Hub 调用 span |
| `OTEL_DOTNET_AUTO_LOGS_INCLUDE_FORMATTED_MESSAGE` | `true` | 日志正文为格式化后的消息 |
| `OTEL_DOTNET_AUTO_LOG_DIRECTORY` | `.local/otel-logs` | 自动插桩自身的诊断日志 |

所有变量都可在调用脚本前覆盖（例如指向远程 Collector）。不经脚本直接 `dotnet run` 时不注入，业务埋点调用几乎零开销。

---

## 4. 业务指标

全部定义在 `src/CryptoSpot.Infrastructure/Observability/CryptoSpotMetrics.cs`。Prometheus 名称规则：`.` → `_`，计数器加 `_total`，单位 `s` 加 `_seconds`。

### 4.1 交易与撮合（Meter `CryptoSpot.Trading`）

| 指标 | 类型 | 标签 | 说明 |
|------|------|------|------|
| `cryptospot.orders.submitted` | Counter | symbol, side, type, account.type | 进入撮合引擎的订单（account.type 区分做市商 / 用户） |
| `cryptospot.orders.rejected` | Counter | symbol, reason | invalid_argument / insufficient_balance / operation_failed / error；未识别交易对记为 `unknown`，避免标签基数失控 |
| `cryptospot.orders.cancelled` | Counter | symbol, reason | user / market_unfilled |
| `cryptospot.matchengine.queue.wait` | Histogram (s) | symbol, request | 入队到开始处理的等待 |
| `cryptospot.matchengine.order.duration` | Histogram (s) | symbol, type, outcome | 撮合 + 结算 + 持久化；outcome = filled / partially_filled / resting / cancelled / failed |
| `cryptospot.trades.executed` | Counter | symbol, taker.side | 成交笔数 |
| `cryptospot.trades.volume` / `.notional` | Counter | symbol | 成交量（基础币）/ 成交额（计价币） |
| `cryptospot.matchengine.settlement.failures` | Counter | symbol | 内存结算失败 |
| `cryptospot.matchengine.persist.failures` | Counter | operation | 持久化失败：order_and_trades / order_status / maker_status_batch / order_active_status / asset_settlement / market_unfilled_cancel |
| `cryptospot.matchengine.errors` | Counter | symbol, request | 处理请求时的异常；`request="enqueue"` 为订单已入库但提交撮合引擎失败 |
| `cryptospot.matchengine.queue.depth` | ObservableGauge | symbol | 撮合 Channel 积压（容量 10000）；以下 Gauge 只观测下过单的交易对（查询任意 symbol 都会建空订单簿，避免产生垃圾序列） |
| `cryptospot.matchengine.trade_cache.size` | ObservableGauge | — | 内存成交缓存条数 |
| `cryptospot.orderbook.best_price` | ObservableGauge | symbol, side | 买一 / 卖一（两侧在订单簿同一把锁内读取，价差不会因读取时序出现假交叉） |
| `cryptospot.orderbook.levels` / `.depth.quantity` | ObservableGauge | symbol, side | 价位数 / 挂单总量（单边最多统计 1000 档） |

直方图用 `InstrumentAdvice` 指定 0.1ms～10s 的桶（默认桶以秒为单位从 5 起步，不适合撮合）。

### 4.2 实时推送（`CryptoSpot.Realtime`）

| 指标 | 类型 | 说明 |
|------|------|------|
| `cryptospot.realtime.queue.depth` | ObservableGauge | 撮合事件推送队列积压（容量 50000） |
| `cryptospot.realtime.push.duration` | Histogram (s)，outcome | 每个推送任务耗时与成败 |

SignalR 连接数 / 连接时长使用 .NET 内置 `signalr.server.*` 指标，Hub 方法调用来自 Tempo spanmetrics。

### 4.3 AI（`CryptoSpot.Ai`，遵循 OTel GenAI 语义约定）

| 指标 | 类型 | 标签 |
|------|------|------|
| `gen_ai.client.operation.duration` | Histogram (s) | gen_ai.operation.name, gen_ai.request.model, server.address, error.type, cryptospot.ai.streaming |
| `gen_ai.client.token.usage` | Histogram | gen_ai.token.type = input / output（非流式，读取响应 usage） |
| `cryptospot.ai.circuit.opened` | Counter | server.address |
| `cryptospot.ai.endpoint.skipped` | Counter | server.address（熔断中被跳过） |
| `cryptospot.ai.endpoints.exhausted` | Counter | 所有端点都不可用 |

### 4.4 风控（`CryptoSpot.Risk`）与健康检查（`CryptoSpot.Health`）

| 指标 | 类型 | 说明 |
|------|------|------|
| `cryptospot.risk.scan.duration` | Histogram (s)，outcome | 每轮扫描耗时 |
| `cryptospot.risk.events.detected` | Counter，event.type, severity | 规则命中（去重前） |
| `cryptospot.risk.events.recorded` | Counter，event.type, severity | 新记录事件（去重后） |
| `cryptospot.health.status` | Gauge，check | 2=Healthy 1=Degraded 0=Unhealthy；`check="overall"` 为总体 |
| `cryptospot.health.check.duration` | Histogram (s)，check | 单项检查耗时 |

健康状态由 `HealthMetricsPublisher`（`IHealthCheckPublisher`）每 15 秒发布一次，不依赖外部轮询 `/health`。

### 4.5 原有行情指标（`CryptoSpot.MarketData`，未改动）

连接数、重连、消息收到 / 不可解析、ticker 收到 / 推送、K 线写库、队列丢弃。

---

## 5. 链路

| 来源 | span |
|------|------|
| 自动插桩 | HTTP 入口（ASP.NET Core）、HttpClient 出站（OKX、AI 模型）、EF Core、MySqlConnector（Open / Execute / Commit） |
| `Microsoft.AspNetCore.SignalR.Server` | `CryptoSpot.Infrastructure.Hubs.TradingHub/<方法名>` |
| `CryptoSpot.MatchEngine` | `matchengine.process`：属性 `cryptospot.symbol`、`cryptospot.order.id`、`cryptospot.order.side`、`cryptospot.order.type`、`cryptospot.order.outcome`、`cryptospot.match.count`、`cryptospot.trade.count` |
| `CryptoSpot.Risk` | `risk.scan`：每轮扫描一个根 span，内部 SQL 挂在其下 |

**跨队列传播**：`OrderRequest` 构造时捕获 `Activity.Current?.Context`，撮合线程据此创建子 span，所以用户下单的 trace 为
`POST api/trading/orders → matchengine.process → Execute/Commit (SQL)`。做市商后台下单没有父 span，自成一条 trace。

Tempo 的 metrics-generator 会生成 `traces_spanmetrics_*` 与 `traces_service_graph_*`，看板用它做 Hub 方法与 SQL 的 RED 面板。

---

## 6. 日志

- 自动插桩在 `LoggingBuilder` 创建时注册 OpenTelemetry 日志提供程序；原 `ClearProviders()` 会把它移除，因此删掉了这一行。
- 为保持原来"只输出控制台 + 调试"的效果，在 `appsettings.json` 中把 Windows 默认的 EventLog 提供程序级别设为 `None`。
- Loki 中按 `service_name="cryptospot-api"` 查询，`detected_level` 为级别，`scope_name` 为日志类别（结构化元数据），每条日志带 `trace_id` / `span_id`。

---

## 7. Grafana 看板

`scripts/observability/grafana-provision.mjs` 生成并写入（幂等，可重复执行），目录 **CryptoSpot**，看板 **CryptoSpot 全链路监控**（uid `cryptospot-overview`，102 个面板，10 秒刷新）。

变量：`服务`（job）、`交易对`（symbol）、`日志关键字`（Loki 行过滤）。注解：服务重启。

| 分组 | 主要面板 |
|------|----------|
| 概览 | 健康、运行时长、RPS、5xx 率、P95、SignalR 在线、行情连接、下单 / 成交每分钟、撮合 P99、队列积压、1h 风险事件 |
| HTTP API | 路由 RPS、状态码、P50/P95/P99、最慢路由 Top10、错误路由 Top10、并发与 Kestrel 连接、异常与限流、认证授权、路由匹配 |
| 交易与撮合 | 下单（交易对 / 账户类型 / 方向）、撮合结果分布、成交笔数 / 额 / 量、撮合分位与按交易对 P95、队列等待、队列积压、拒单撤单、失败计数 |
| 订单簿 | 买一卖一、价差 bps（为负表示盘口交叉，正常不应出现）、价位数、挂单量 |
| 行情 | 连接状态、消息速率、ticker 收推、K 线写库、重连与丢弃 |
| 实时推送 | SignalR 连接 / 时长 / 断开原因、推送队列、推送耗时与失败、Hub 方法速率与 P95 |
| AI | 调用速率（按错误类型）、耗时、token、熔断 / 跳过 / 耗尽 |
| 风控 | 扫描耗时、规则命中、新事件 |
| 健康检查 | 状态时间线、检查耗时 |
| 数据库 | EF 查询 / SaveChanges、DbContext、编译查询缓存命中率、EF 失败、连接池、等待 / 占用 P95、SQL span RED |
| 外部依赖 | 出站 RPS / P95 / 失败、并发与连接、连接池排队、DNS |
| 运行时 | CPU、内存、GC 次数与暂停、分配、线程池、锁竞争、异常、线程句柄定时器、JIT、内存池、业务 span RED |
| 日志 | 按级别 / 类别的日志量、错误警告日志、全部日志 |
| 链路 | 出错链路、慢请求、用户下单链路、慢撮合 |

`node scripts/observability/grafana-provision.mjs --out <目录>` 只导出 JSON，可手动导入其他 Grafana。

### 7.1 看板全图（本地实测）

最近 30 分钟，造流量脚本运行中（做市商 + `test_user_1` 下单 / 成交 / 撤单 / 非法交易对），kiosk 模式，1920 宽整页截图：

![CryptoSpot 全链路监控看板全图](images/observability-grafana-dashboard.jpg)

---

## 8. 告警规则

Grafana 托管告警，目录 CryptoSpot / 分组 `cryptospot`，每 60 秒评估一次，通过 `PUT /api/v1/provisioning/folder/{uid}/rule-groups/{group}` 写入（带 `X-Disable-Provenance`，UI 中可编辑）。

| 规则 | 条件 | 持续 | 级别 |
|------|------|------|------|
| 服务健康检查失败 | `min(cryptospot_health_status) < 2`（无数据也告警） | 1m | critical |
| API 5xx 错误率 > 5% | 5 分钟窗口 | 2m | critical |
| API P95 延迟 > 1s | 不含 /health 与 /tradingHub | 5m | warning |
| 行情连接断开 | 连接数 < 1 | 2m | critical |
| 撮合队列积压 > 1000 | 任一交易对 | 1m | critical |
| 撮合 P99 > 500ms | 5 分钟窗口 | 5m | warning |
| 撮合结算 / 持久化失败 | 5 分钟内 > 0 | 立即 | critical |
| 推送队列积压 > 10000 | — | 2m | warning |
| AI 端点熔断 | 10 分钟内熔断打开或全部不可用 | 立即 | warning |
| 出现高等级风险事件 | 5 分钟内 High/Critical > 0 | 立即 | warning |
| 数据库连接池等待 | pending > 0 | 2m | warning |
| 线程池排队 > 100 | — | 2m | warning |
| GC 暂停占比 > 10% | — | 5m | warning |

未配置通知渠道（contact point），告警只在 Grafana「Alerting」页面显示，见第 11 节。

---

## 9. 本地运行与验收

前置：docker 中运行 `grafana/otel-lgtm`（3000 / 4317 / 4318 / 9090），MySQL 可连。

```bash
# 1. 启动 API（外部注入）；本机数据库密码与 appsettings 不同时用环境变量覆盖连接串
ConnectionStrings__DefaultConnection="Server=localhost;Database=CryptoSpotDb;Uid=root;Pwd=<密码>;..." \
  scripts/observability/run-api-otel.sh

# 2. 写入看板与告警
node scripts/observability/grafana-provision.mjs

# 3. 前端（Grafana 占用 3000，改用 3001，已在 CORS 白名单）
cd frontend && PORT=3001 npm start

# 4. 造业务流量（下单 / 成交 / 撤单 / 拒单 / 查询，约 40 次/分钟；认证接口 auth 策略限流 5 次/分钟，脚本只登录一次）
scripts/observability/generate-traffic.sh 100
```

验收入口：

- 看板：<http://localhost:3000/d/cryptospot-overview>（admin / admin）
- 告警：<http://localhost:3000/alerting/list>
- 链路：Explore → Tempo，`{resource.service.name="cryptospot-api" && kind=server} && {name="matchengine.process"}`
- 日志：Explore → Loki，`{service_name="cryptospot-api"}`

前端交易 / 行情页面（<http://localhost:3001/trading?symbol=LINKUSDT>，测试账号 `test_user_1` / `test123`）与看板在同一时段运行。截图为盘口修复后（见 11.1）重新截取：盘口 10 档卖 / 10 档买均为 LINK 价格，3 位小数，买一 9.098 / 卖一 9.100，Spread 0.002。
行情经 OKX WebSocket → SignalR 推送到页面，对应看板中「行情数据源」「实时推送」两组面板；页面上的下单、撤单对应「交易与撮合」与链路中的 `POST api/trading/orders → matchengine.process`：

![前端交易 / 行情页面](images/observability-frontend-trading.png)

---

## 10. 代码改动清单

| 文件 | 改动 |
|------|------|
| `Infrastructure/Observability/CryptoSpotMetrics.cs` | 新增：业务 Meter 与 ActivitySource |
| `Infrastructure/Observability/HealthMetricsPublisher.cs` | 新增：健康状态写成指标 |
| `MatchEngine/Services/ChannelMatchEngineService.cs` | 撮合 span、耗时 / 结果、成交、失败计数、队列与订单簿 Gauge、跨队列 trace 传播 |
| `Services/OrderService.cs` | 拒单原因、用户撤单 |
| `BackgroundServices/MatchEngineEventQueue.cs` | 推送队列积压与推送耗时 |
| `BackgroundServices/RiskMonitorService.cs` | 扫描 span 与耗时、命中与记录计数 |
| `Ai/OpenAiCompatAiModel.cs` | GenAI 指标、熔断计数；**修复**：熔断状态改为进程级 static（见 11.1） |
| `Extensions/HealthCheckExtensions.cs`、`ServiceCollectionExtensions.cs` | 注册发布器与 `CryptoSpotMetrics` |
| `API/Program.cs`、`appsettings.json` | 去掉 `ClearProviders()`，关闭 EventLog 提供程序 |
| `frontend/src/hooks/useSignalROrderBook.ts` | **修复**：订阅代号防止旧交易对数据混入盘口；重连使用最新订阅函数（见 11.1） |
| `frontend/src/components/trading/OrderBook.tsx` | **修复**：盘口价格按量级自适应小数位（见 11.1） |
| `scripts/observability/*` | 注入启动、看板告警写入、流量生成脚本 |

---

## 11. 已知问题与暂缓优化

### 11.1 本次修复的问题

- **AI 熔断器从不生效**：`OpenAiCompatAiModel` 通过 typed HttpClient 注册，每次请求创建新实例，原实例字段 `_circuits` 随之清空，连续失败永远到不了阈值。监控上线后实测：5 次连续失败、0 次熔断。已改为 `static`（按 BaseUrl 区分），复测：第 3 次失败后熔断打开，后续请求直接跳过。
- **前端盘口混入其他交易对数据**（例：LINKUSDT 页面买盘显示 BTC 的 59,9xx 价格，Spread 显示 `--`）：`useSignalROrderBook` 的订阅是异步的，取消函数在 await 之后才写入 `unsubscribeRef`；StrictMode 二次挂载或切换交易对时，未完成的订阅无法被取消，持续把旧交易对数据写进共享的本地盘口。已为每次订阅加代号（generation），作废的订阅完成后自行取消并丢弃数据；重连改为调用最新的订阅函数（原先 `[]` 依赖会重连到最初的交易对）。后端外部盘口推送经探针核对无误（各交易对价格各自正确、快照无交叉）。复测 BTC↔LINK、ETH→DOGE、BTC→DOT、SOL→XRP 切换（切换时机 0.3s～10s），盘口只出现当前交易对价格。
- **盘口低价币价格精度**：盘口价格固定 2 位小数，LINK（最小价位 0.001）、DOGE（0.00001）等相邻档位显示成同一价格（如整列 `0.06`）；仅按价格量级推断也会让 SOL（价格约 150、精度 3 位）等合并档位。改为读取交易对自身的 `PricePrecision`（BTC/ETH 2 位、SOL/DOT/LINK 3 位、XRP/ADA 4 位、DOGE 5 位），价差同精度显示；接口不可用时按交易对兜底。
- **订单簿两侧读取不原子**：快照接口、`cryptospot.orderbook.*` Gauge 与撮合后 ticker（bestBid/bestAsk/midPrice）分两次加锁读取买卖两侧，做市商改价时会读出假交叉（监控曾显示多个币种价差为负）。改为在订单簿 `SyncRoot` 内一次读取两侧；修复前 API 抽样 240 次也未见真实交叉。

### 11.2 暂缓（只记录，不改代码）

| 项 | 说明 | 建议 |
|----|------|------|
| 流式 AI 失败不计入熔断 | `ChatStreamAsync` 的异常在枚举时才抛出，绕过了外层 try/catch（既有逻辑），指标里记为 `stream_aborted` | 在流式读取首个分片时捕获异常并 `RecordFailure` |
| 流式 AI 无 token 统计 | 需要请求带 `stream_options.include_usage` 并解析最后一个分片 | 确认本地模型服务支持后再加 |
| 熔断冷却后失败数不清零 | 既有逻辑：冷却结束后 `Failures` 保留，下一次失败立即再次熔断；`circuit.opened` 计数在并发下可能多计 / 漏计一次 | 冷却到期视为半开，成功清零、失败重新计时 |
| 查询任意 symbol 会建空订单簿 | 既有逻辑：`GetOrCreateOrderBook` 对未知交易对也会创建订单簿、Channel 与处理任务 | 查询路径只读已存在的订单簿 |
| 做市商 trace 量大 | 每个做市商订单一条根 trace（含 SQL 子 span） | 生产用 `OTEL_TRACES_SAMPLER=parentbased_traceidratio` 采样 |
| 做市商 Info 日志量大 | `AutoTradingLogicService` / `OrderService` 每笔订单 Info 日志 | 做市路径降为 Debug，或在 Logging 中按类别调级 |
| 告警无通知渠道 | 只在 Grafana 页面可见 | 配置钉钉 / 企业微信 / 邮件 contact point 与通知策略 |
| 生产部署注入 | 当前脚本面向 Windows 本地 | Linux 容器使用官方 `otel-dotnet-auto-install.sh` 或 Docker 镜像层注入，变量同第 3 节 |
| MsQuic 警告 | 自动插桩日志中有 `Private.InternalDiagnostics.System.Net.Quic` 未订阅警告 | 无害，可忽略 |
| 订单簿 Gauge 上限 | 单边最多统计 1000 档 | 档位更多时改为订单簿内部维护计数 |
| 做市商挂单数量按基础币计 | `MarketMaker:BaseOrderSize=0.05`（×0.75/1.25）对所有币种相同：BTC 每档约 3,700 USDT，DOGE 每档约 0.0035 USDT、XRP/ADA/DOT 每档几美分。低价币内部盘口几乎没有深度，一笔市价单即可吃空一侧（实测 DOGE 价差一度 14121 bps） | 按计价币名义金额配置（如每档 50 USDT，数量 = 金额 / 价格），或按交易对单独配置 |
| 重启恢复挂单不经撮合 | `RestoreOpenOrder` 直接入簿；若停机期间价格变化，恢复的旧单可能与新挂单交叉，直到下一笔对手单到来才成交 | 恢复后对交叉部分执行一次撮合，或恢复前撤销远离市价的旧单 |
| K 线 MA 显示精度 | `SimpleKLineChart` 中 MA5/10/30 与成交量固定 `toFixed(2)`，DOGE 等低价币的 MA 显示为 0.06 | 复用盘口的 `priceDecimals` 规则 |
