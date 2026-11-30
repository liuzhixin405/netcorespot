#!/usr/bin/env node
// 生成 CryptoSpot 的 Grafana 看板与告警规则，并通过 Grafana HTTP API 幂等写入（可重复执行）。
// 依据：
//   看板  POST /api/dashboards/db
//   目录  POST /api/folders
//   告警  PUT  /api/v1/provisioning/folder/{folderUid}/rule-groups/{group}
//         https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/api-legacy/alerting_provisioning/
// 用法：
//   node scripts/observability/grafana-provision.mjs            # 写入 http://localhost:3000（admin/admin）
//   node scripts/observability/grafana-provision.mjs --out dir  # 只导出 JSON，不调用 API
// 环境变量：GRAFANA_URL、GRAFANA_USER、GRAFANA_PASSWORD（或 GRAFANA_TOKEN）
//   PROM_UID / LOKI_UID / TEMPO_UID（默认 grafana/otel-lgtm 的 prometheus / loki / tempo）

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const GRAFANA_URL = (process.env.GRAFANA_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const PROM = { type: 'prometheus', uid: process.env.PROM_UID ?? 'prometheus' };
const LOKI = { type: 'loki', uid: process.env.LOKI_UID ?? 'loki' };
const TEMPO = { type: 'tempo', uid: process.env.TEMPO_UID ?? 'tempo' };
const SERVICE = process.env.OTEL_SERVICE_NAME ?? 'cryptospot-api';
const FOLDER = { uid: 'cryptospot', title: 'CryptoSpot' };

const J = 'job=~"$job"';
const S = 'symbol=~"$symbol"';
const RI = '[$__rate_interval]';
// OTLP 导出器自身对 4318 的 HTTP 调用也会被 HttpClient 插桩记录，看板里排除
const NOT_OTLP = 'server_port!="4318"';

// ---------------------------------------------------------------- 面板构建工具
let nextId = 1;
let cursorX = 0;
let cursorY = 0;
let lineHeight = 0;
let panels = [];

function place(w, h) {
  if (cursorX + w > 24) {
    cursorX = 0;
    cursorY += lineHeight;
    lineHeight = 0;
  }
  const gridPos = { x: cursorX, y: cursorY, w, h };
  cursorX += w;
  lineHeight = Math.max(lineHeight, h);
  return gridPos;
}

function row(title) {
  if (cursorX !== 0) {
    cursorY += lineHeight;
  }
  cursorX = 0;
  lineHeight = 0;
  panels.push({ type: 'row', id: nextId++, title, collapsed: false, gridPos: { x: 0, y: cursorY, w: 24, h: 1 }, panels: [] });
  cursorY += 1;
}

const q = (expr, legendFormat = '', extra = {}) => ({ expr, legendFormat, range: true, ...extra });
const hq = (p, metric, by = '', filter = J) =>
  `histogram_quantile(${p}, sum by (le${by ? ', ' + by : ''}) (rate(${metric}_bucket{${filter}}${RI})))`;

function timeseries(title, targets, opts = {}) {
  const { w = 8, h = 8, unit = 'short', description, stack = false, min, max, decimals, draw = 'line', overrides = [], thresholds } = opts;
  panels.push({
    type: 'timeseries',
    id: nextId++,
    title,
    description,
    datasource: PROM,
    gridPos: place(w, h),
    targets: targets.map((t, i) => ({ refId: String.fromCharCode(65 + i), datasource: PROM, ...t })),
    fieldConfig: {
      defaults: {
        unit,
        min,
        max,
        decimals,
        noValue: '0',
        custom: {
          drawStyle: draw,
          lineWidth: 1,
          fillOpacity: stack ? 30 : 10,
          showPoints: 'never',
          spanNulls: true,
          stacking: { mode: stack ? 'normal' : 'none', group: 'A' },
          ...(thresholds ? { thresholdsStyle: { mode: 'dashed' } } : {})
        },
        ...(thresholds ? { thresholds: { mode: 'absolute', steps: thresholds } } : {})
      },
      overrides
    },
    options: {
      legend: { displayMode: 'table', placement: 'bottom', calcs: ['lastNotNull', 'max', 'mean'] },
      tooltip: { mode: 'multi', sort: 'desc' }
    }
  });
}

function stat(title, expr, opts = {}) {
  const { w = 4, h = 4, unit = 'short', description, thresholds, mappings, decimals, colorMode = 'value', graph = 'area' } = opts;
  panels.push({
    type: 'stat',
    id: nextId++,
    title,
    description,
    datasource: PROM,
    gridPos: place(w, h),
    targets: [{ refId: 'A', datasource: PROM, expr, instant: false, range: true }],
    fieldConfig: {
      defaults: {
        unit,
        decimals,
        mappings: mappings ?? [],
        thresholds: { mode: 'absolute', steps: thresholds ?? [{ color: 'green', value: null }] }
      },
      overrides: []
    },
    options: { reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false }, colorMode, graphMode: graph, textMode: 'value' }
  });
}

function stateTimeline(title, expr, legendFormat, opts = {}) {
  const { w = 12, h = 8, mappings, thresholds, description } = opts;
  panels.push({
    type: 'state-timeline',
    id: nextId++,
    title,
    description,
    datasource: PROM,
    gridPos: place(w, h),
    targets: [{ refId: 'A', datasource: PROM, expr, legendFormat, range: true }],
    fieldConfig: {
      defaults: { mappings: mappings ?? [], thresholds: { mode: 'absolute', steps: thresholds ?? [{ color: 'green', value: null }] } },
      overrides: []
    },
    options: { showValue: 'auto', mergeValues: true, rowHeight: 0.8, legend: { showLegend: false } }
  });
}

function table(title, expr, opts = {}) {
  const { w = 12, h = 8, unit = 'short', description, valueName = '值' } = opts;
  panels.push({
    type: 'table',
    id: nextId++,
    title,
    description,
    datasource: PROM,
    gridPos: place(w, h),
    targets: [{ refId: 'A', datasource: PROM, expr, instant: true, format: 'table' }],
    fieldConfig: { defaults: { unit }, overrides: [] },
    transformations: [
      { id: 'organize', options: { excludeByName: { Time: true }, renameByName: { Value: valueName } } },
      { id: 'sortBy', options: { sort: [{ field: valueName, desc: true }] } }
    ],
    options: { showHeader: true }
  });
}

function logs(title, expr, opts = {}) {
  const { w = 24, h = 12, description } = opts;
  panels.push({
    type: 'logs',
    id: nextId++,
    title,
    description,
    datasource: LOKI,
    gridPos: place(w, h),
    targets: [{ refId: 'A', datasource: LOKI, expr, queryType: 'range' }],
    options: { showTime: true, wrapLogMessage: true, sortOrder: 'Descending', enableLogDetails: true, dedupStrategy: 'none', prettifyLogMessage: false }
  });
}

function lokiTimeseries(title, targets, opts = {}) {
  const { w = 12, h = 8, description, stack = true } = opts;
  panels.push({
    type: 'timeseries',
    id: nextId++,
    title,
    description,
    datasource: LOKI,
    gridPos: place(w, h),
    targets: targets.map((t, i) => ({ refId: String.fromCharCode(65 + i), datasource: LOKI, queryType: 'range', ...t })),
    fieldConfig: {
      defaults: {
        unit: 'short',
        custom: { drawStyle: 'bars', fillOpacity: 60, lineWidth: 1, stacking: { mode: stack ? 'normal' : 'none', group: 'A' } }
      },
      overrides: [
        { matcher: { id: 'byRegexp', options: '.*error.*|.*critical.*|.*fatal.*' }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: 'red' } }] },
        { matcher: { id: 'byRegexp', options: '.*warn.*' }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: 'orange' } }] }
      ]
    },
    options: { legend: { displayMode: 'list', placement: 'bottom' }, tooltip: { mode: 'multi', sort: 'desc' } }
  });
}

function traces(title, query, opts = {}) {
  const { w = 12, h = 10, description } = opts;
  panels.push({
    type: 'table',
    id: nextId++,
    title,
    description,
    datasource: TEMPO,
    gridPos: place(w, h),
    targets: [{ refId: 'A', datasource: TEMPO, queryType: 'traceql', query, limit: 20, tableType: 'traces' }],
    fieldConfig: { defaults: {}, overrides: [] },
    options: { showHeader: true }
  });
}

function text(content, opts = {}) {
  const { w = 24, h = 3 } = opts;
  panels.push({ type: 'text', id: nextId++, title: '', gridPos: place(w, h), options: { mode: 'markdown', content } });
}

const green = (v = null) => ({ color: 'green', value: v });
const orange = (v) => ({ color: 'orange', value: v });
const red = (v) => ({ color: 'red', value: v });

// ---------------------------------------------------------------- 看板内容
function buildDashboard() {
  nextId = 1; cursorX = 0; cursorY = 0; lineHeight = 0; panels = [];

  text(
    `**CryptoSpot 全链路监控** · 数据由 OpenTelemetry .NET 自动插桩（外部注入）采集：框架 / 运行时 / HTTP / SignalR / EF Core / MySQL / HttpClient / ILogger，` +
    `业务埋点见 \`CryptoSpot.*\` Meter 与 ActivitySource。指标 → Prometheus，链路 → Tempo，日志 → Loki。` +
    ` 面板标题右上角 ⓘ 为说明；时间序列可点击跳到 Explore 关联链路与日志。`,
    { h: 2 });

  // ===== 概览
  row('概览');
  stat('服务健康', `min(cryptospot_health_status{${J}, check="overall"})`, {
    mappings: [{ type: 'value', options: { '0': { text: 'Unhealthy', color: 'red' }, '1': { text: 'Degraded', color: 'orange' }, '2': { text: 'Healthy', color: 'green' } } }],
    thresholds: [red(null), orange(1), green(2)], colorMode: 'background', graph: 'none',
    description: '来自 IHealthCheckPublisher，每 15s 一次：database + market-data'
  });
  stat('运行时长', `max(process_uptime_seconds{${J}})`, { unit: 's', graph: 'none' });
  stat('请求速率', `sum(rate(http_server_request_duration_seconds_count{${J}}${RI}))`, { unit: 'reqps' });
  stat('5xx 错误率', `(sum(rate(http_server_request_duration_seconds_count{${J}, http_response_status_code=~"5.."}${RI})) or vector(0)) / clamp_min(sum(rate(http_server_request_duration_seconds_count{${J}}${RI})), 1e-9)`, {
    unit: 'percentunit', decimals: 2, thresholds: [green(), orange(0.01), red(0.05)]
  });
  stat('API P95 延迟', hq(0.95, 'http_server_request_duration_seconds', '', `${J}, http_route!~"/health.*|/tradingHub.*"`), {
    unit: 's', thresholds: [green(), orange(0.5), red(1)], description: '排除 /health 与 SignalR 长连接'
  });
  stat('SignalR 在线连接', `sum(signalr_server_active_connections{${J}}) or vector(0)`, { graph: 'area' });
  stat('行情连接', `sum(cryptospot_marketdata_connections{${J}}) or vector(0)`, {
    thresholds: [red(null), green(1)], description: 'OKX WebSocket 已连接的数量'
  });
  stat('下单 / 分钟', `sum(rate(cryptospot_orders_submitted_total{${J}}${RI})) * 60`, { decimals: 0 });
  stat('成交 / 分钟', `(sum(rate(cryptospot_trades_executed_total{${J}}${RI})) or vector(0)) * 60`, { decimals: 1 });
  stat('撮合 P99', hq(0.99, 'cryptospot_matchengine_order_duration_seconds'), {
    unit: 's', thresholds: [green(), orange(0.1), red(0.5)], description: '单笔订单撮合 + 结算 + 持久化'
  });
  stat('撮合队列积压', `sum(cryptospot_matchengine_queue_depth{${J}}) or vector(0)`, { thresholds: [green(), orange(100), red(1000)] });
  stat('新风险事件 (1h)', `sum(increase(cryptospot_risk_events_recorded_total{${J}}[1h])) or vector(0)`, {
    decimals: 0, thresholds: [green(), orange(1), red(20)], graph: 'none'
  });

  // ===== HTTP API
  row('HTTP API（ASP.NET Core / Kestrel）');
  timeseries('请求速率（按路由）', [q(`sum by (http_request_method, http_route) (rate(http_server_request_duration_seconds_count{${J}}${RI}))`, '{{http_request_method}} {{http_route}}')], { unit: 'reqps' });
  timeseries('状态码分布', [q(`sum by (http_response_status_code) (rate(http_server_request_duration_seconds_count{${J}}${RI}))`, '{{http_response_status_code}}')], {
    unit: 'reqps', stack: true,
    overrides: [
      { matcher: { id: 'byRegexp', options: '5..' }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: 'red' } }] },
      { matcher: { id: 'byRegexp', options: '4..' }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: 'orange' } }] }
    ]
  });
  timeseries('延迟分位（不含 /health 与 Hub）', [
    q(hq(0.5, 'http_server_request_duration_seconds', '', `${J}, http_route!~"/health.*|/tradingHub.*"`), 'P50'),
    q(hq(0.95, 'http_server_request_duration_seconds', '', `${J}, http_route!~"/health.*|/tradingHub.*"`), 'P95'),
    q(hq(0.99, 'http_server_request_duration_seconds', '', `${J}, http_route!~"/health.*|/tradingHub.*"`), 'P99')
  ], { unit: 's' });
  table('最慢路由 Top 10（P95，所选时间范围）',
    `topk(10, histogram_quantile(0.95, sum by (le, http_request_method, http_route) (increase(http_server_request_duration_seconds_bucket{${J}, http_route!~"/tradingHub.*"}[$__range]))))`,
    { unit: 's', valueName: 'P95' });
  table('错误最多的路由 Top 10（4xx/5xx 次数）',
    `topk(10, sum by (http_request_method, http_route, http_response_status_code) (increase(http_server_request_duration_seconds_count{${J}, http_response_status_code=~"4..|5.."}[$__range])))`,
    { valueName: '次数' });
  timeseries('并发与连接', [
    q(`sum(http_server_active_requests{${J}})`, '处理中的请求'),
    q(`sum(kestrel_active_connections{${J}})`, 'Kestrel 活跃连接'),
    q(`sum(kestrel_queued_connections{${J}})`, 'Kestrel 排队连接'),
    q(`sum(kestrel_active_tls_handshakes{${J}})`, 'TLS 握手中')
  ], { w: 6 });
  timeseries('未处理异常 / 限流拒绝', [
    q(`sum by (error_type) (rate(aspnetcore_diagnostics_exceptions_total{${J}}${RI}))`, '异常 {{error_type}}'),
    q(`sum by (aspnetcore_rate_limiting_result) (rate(aspnetcore_rate_limiting_requests_total{${J}, aspnetcore_rate_limiting_result!="acquired"}${RI}))`, '限流 {{aspnetcore_rate_limiting_result}}')
  ], { w: 6, unit: 'ops', description: 'aspnetcore.diagnostics.exceptions / aspnetcore.rate_limiting.requests（auth 策略限流 5 次/分钟，仅登录/注册）' });
  timeseries('认证 / 授权结果', [
    q(`sum by (aspnetcore_authentication_result) (rate(aspnetcore_authentication_authenticate_duration_seconds_count{${J}}${RI}))`, '认证 {{aspnetcore_authentication_result}}'),
    q(`sum by (aspnetcore_authorization_result) (rate(aspnetcore_authorization_attempts_total{${J}}${RI}))`, '授权 {{aspnetcore_authorization_result}}')
  ], { w: 6, unit: 'ops' });
  timeseries('Kestrel 连接时长 P95 / 路由匹配', [
    q(hq(0.95, 'kestrel_connection_duration_seconds'), '连接时长 P95'),
    q(`sum by (aspnetcore_routing_match_status) (rate(aspnetcore_routing_match_attempts_total{${J}}${RI}))`, '路由 {{aspnetcore_routing_match_status}}')
  ], { w: 6 });

  // ===== 交易 / 撮合
  row('交易与撮合引擎（CryptoSpot.Trading）');
  timeseries('下单速率（按交易对 / 账户类型，每分钟）', [q(`sum by (symbol, account_type) (rate(cryptospot_orders_submitted_total{${J}, ${S}}${RI})) * 60`, '{{symbol}} {{account_type}}')], { stack: true });
  timeseries('下单方向 / 类型（每分钟）', [q(`sum by (side, type) (rate(cryptospot_orders_submitted_total{${J}, ${S}}${RI})) * 60`, '{{side}} {{type}}')], { stack: true });
  timeseries('撮合结果分布（每分钟）', [q(`sum by (outcome) (rate(cryptospot_matchengine_order_duration_seconds_count{${J}, ${S}}${RI})) * 60`, '{{outcome}}')], {
    stack: true, description: 'filled 全部成交 / partially_filled 部分成交 / resting 挂单 / cancelled 市价剩余撤销 / failed 异常'
  });
  timeseries('成交笔数（每分钟）', [q(`sum by (symbol, taker_side) (rate(cryptospot_trades_executed_total{${J}, ${S}}${RI})) * 60`, '{{symbol}} taker={{taker_side}}')], { stack: true });
  timeseries('成交额（计价币 / 分钟）', [q(`sum by (symbol) (rate(cryptospot_trades_notional_total{${J}, ${S}}${RI})) * 60`, '{{symbol}}')], { stack: true, decimals: 2 });
  timeseries('成交量（基础币 / 分钟）', [q(`sum by (symbol) (rate(cryptospot_trades_volume_total{${J}, ${S}}${RI})) * 60`, '{{symbol}}')], { decimals: 4 });
  timeseries('撮合耗时分位（撮合 + 结算 + 持久化）', [
    q(hq(0.5, 'cryptospot_matchengine_order_duration_seconds', '', `${J}, ${S}`), 'P50'),
    q(hq(0.95, 'cryptospot_matchengine_order_duration_seconds', '', `${J}, ${S}`), 'P95'),
    q(hq(0.99, 'cryptospot_matchengine_order_duration_seconds', '', `${J}, ${S}`), 'P99')
  ], { unit: 's' });
  timeseries('撮合耗时 P95（按交易对）', [q(hq(0.95, 'cryptospot_matchengine_order_duration_seconds', 'symbol', `${J}, ${S}`), '{{symbol}}')], { unit: 's' });
  timeseries('队列等待 P99（入队 → 开始处理）', [q(hq(0.99, 'cryptospot_matchengine_queue_wait_seconds', 'request', `${J}, ${S}`), '{{request}}')], { unit: 's' });
  timeseries('撮合队列积压（按交易对）', [q(`sum by (symbol) (cryptospot_matchengine_queue_depth{${J}, ${S}})`, '{{symbol}}')], {
    thresholds: [green(), red(1000)], description: '每个交易对一个 Channel，容量 10000，满则阻塞写入'
  });
  timeseries('拒单 / 撤单（每分钟）', [
    q(`sum by (reason) (rate(cryptospot_orders_rejected_total{${J}}${RI})) * 60`, '拒单 {{reason}}'),
    q(`sum by (reason) (rate(cryptospot_orders_cancelled_total{${J}, ${S}}${RI})) * 60`, '撤单 {{reason}}')
  ]);
  timeseries('撮合失败（5 分钟内次数）', [
    q(`sum by (symbol) (increase(cryptospot_matchengine_settlement_failures_total{${J}}[5m]))`, '结算失败 {{symbol}}'),
    q(`sum by (operation) (increase(cryptospot_matchengine_persist_failures_total{${J}}[5m]))`, '持久化失败 {{operation}}'),
    q(`sum by (request) (increase(cryptospot_matchengine_errors_total{${J}}[5m]))`, '处理异常 {{request}}')
  ], { draw: 'bars', thresholds: [green(), red(1)], description: '任一非 0 都应排查；对应日志见下方「错误日志」' });

  // ===== 订单簿
  row('订单簿（内存盘口）');
  timeseries('最优买价 / 卖价', [q(`max by (symbol, side) (cryptospot_orderbook_best_price{${J}, ${S}})`, '{{symbol}} {{side}}')], { w: 12, decimals: 4 });
  timeseries('买卖价差（基点 bps）', [
    q(`(max by (symbol) (cryptospot_orderbook_best_price{${J}, ${S}, side="sell"}) - max by (symbol) (cryptospot_orderbook_best_price{${J}, ${S}, side="buy"})) / ((max by (symbol) (cryptospot_orderbook_best_price{${J}, ${S}, side="sell"}) + max by (symbol) (cryptospot_orderbook_best_price{${J}, ${S}, side="buy"})) / 2) * 10000`, '{{symbol}}')
  ], { w: 12, decimals: 2, description: '(卖一 - 买一) / 中间价 × 10000；为负表示盘口交叉（应立即撮合，不应长期出现）' });
  timeseries('盘口价位数（单边，≤1000）', [q(`sum by (symbol, side) (cryptospot_orderbook_levels{${J}, ${S}})`, '{{symbol}} {{side}}')], { w: 12 });
  timeseries('盘口挂单总量（基础币，单边，≤1000 档）', [q(`sum by (symbol, side) (cryptospot_orderbook_depth_quantity{${J}, ${S}})`, '{{symbol}} {{side}}')], { w: 12, decimals: 4 });

  // ===== 行情
  row('行情数据源（OKX WebSocket，CryptoSpot.MarketData）');
  timeseries('连接状态', [q(`sum by (cryptospot_endpoint) (cryptospot_marketdata_connections{${J}})`, '{{cryptospot_endpoint}}')], { w: 6, min: 0 });
  timeseries('消息速率', [
    q(`sum by (cryptospot_endpoint) (rate(cryptospot_marketdata_messages_received_total{${J}}${RI}))`, '收到 {{cryptospot_endpoint}}'),
    q(`sum by (cryptospot_endpoint) (rate(cryptospot_marketdata_messages_unreadable_total{${J}}${RI}))`, '不可解析 {{cryptospot_endpoint}}')
  ], { w: 6, unit: 'ops' });
  timeseries('Ticker 收 / 推 · K 线写库', [
    q(`sum(rate(cryptospot_marketdata_tickers_received_total{${J}}${RI}))`, 'ticker 收到'),
    q(`sum(rate(cryptospot_marketdata_tickers_pushed_total{${J}}${RI}))`, 'ticker 推送'),
    q(`sum(rate(cryptospot_marketdata_klines_saved_total{${J}}${RI}))`, 'K 线写库')
  ], { w: 6, unit: 'ops' });
  timeseries('重连 / 队列丢弃（5 分钟）', [
    q(`sum by (cryptospot_endpoint, cryptospot_failure) (increase(cryptospot_marketdata_reconnects_total{${J}}[5m]))`, '重连 {{cryptospot_endpoint}} {{cryptospot_failure}}'),
    q(`sum(increase(cryptospot_marketdata_queue_dropped_total{${J}}[5m]))`, '队列丢弃')
  ], { w: 6, draw: 'bars' });

  // ===== 实时推送
  row('实时推送（SignalR / 撮合事件队列）');
  timeseries('SignalR 在线连接 / 传输方式', [
    q(`sum by (signalr_transport) (signalr_server_active_connections{${J}})`, '{{signalr_transport}}')
  ], { w: 6, description: 'Microsoft.AspNetCore.Http.Connections 内置指标' });
  timeseries('SignalR 连接时长 P50 / P95', [
    q(hq(0.5, 'signalr_server_connection_duration_seconds'), 'P50'),
    q(hq(0.95, 'signalr_server_connection_duration_seconds'), 'P95'),
    q(`sum by (signalr_connection_status) (rate(signalr_server_connection_duration_seconds_count{${J}}${RI}))`, '断开 {{signalr_connection_status}} /s')
  ], { w: 6, unit: 's' });
  timeseries('撮合事件推送队列积压', [q(`sum(cryptospot_realtime_queue_depth{${J}})`, '积压')], { w: 6, thresholds: [green(), orange(5000), red(20000)], description: '容量 50000' });
  timeseries('推送耗时 P50 / P99 · 失败率', [
    q(hq(0.5, 'cryptospot_realtime_push_duration_seconds'), 'P50'),
    q(hq(0.99, 'cryptospot_realtime_push_duration_seconds'), 'P99'),
    q(`sum(rate(cryptospot_realtime_push_duration_seconds_count{${J}, outcome="failure"}${RI}))`, '失败 /s')
  ], { w: 6, unit: 's' });
  timeseries('Hub 方法调用速率（来自链路 spanmetrics）', [
    q(`sum by (span_name) (rate(traces_spanmetrics_calls_total{service="${SERVICE}", span_name=~".*Hub/.*"}${RI}))`, '{{span_name}}')
  ], { w: 12, unit: 'ops', description: 'SignalR ActivitySource Microsoft.AspNetCore.SignalR.Server（.NET 9+）' });
  timeseries('Hub 方法 P95（来自链路 spanmetrics）', [
    q(`histogram_quantile(0.95, sum by (le, span_name) (rate(traces_spanmetrics_latency_bucket{service="${SERVICE}", span_name=~".*Hub/.*"}${RI})))`, '{{span_name}}')
  ], { w: 12, unit: 's' });

  // ===== AI
  row('AI 模型调用（CryptoSpot.Ai，OTel GenAI 语义约定）');
  timeseries('调用速率（按结果）', [
    q(`sum by (gen_ai_request_model, error_type) (rate(gen_ai_client_operation_duration_seconds_count{${J}}${RI}))`, '{{gen_ai_request_model}} {{error_type}}')
  ], { w: 6, unit: 'ops', description: 'error_type 为空表示成功；HTTP 状态码 / timeout / stream_aborted 等为失败' });
  timeseries('调用耗时 P50 / P95', [
    q(hq(0.5, 'gen_ai_client_operation_duration_seconds', 'cryptospot_ai_streaming'), 'P50 stream={{cryptospot_ai_streaming}}'),
    q(hq(0.95, 'gen_ai_client_operation_duration_seconds', 'cryptospot_ai_streaming'), 'P95 stream={{cryptospot_ai_streaming}}')
  ], { w: 6, unit: 's' });
  timeseries('Token 用量（每分钟）', [
    q(`sum by (gen_ai_token_type) (rate(gen_ai_client_token_usage_sum{${J}}${RI})) * 60`, '{{gen_ai_token_type}}')
  ], { w: 6, description: '非流式调用从响应 usage 字段读取' });
  timeseries('熔断 / 跳过 / 全部不可用（5 分钟）', [
    q(`sum by (server_address) (increase(cryptospot_ai_circuit_opened_total{${J}}[5m]))`, '熔断打开 {{server_address}}'),
    q(`sum by (server_address) (increase(cryptospot_ai_endpoint_skipped_total{${J}}[5m]))`, '熔断跳过 {{server_address}}'),
    q(`sum(increase(cryptospot_ai_endpoints_exhausted_total{${J}}[5m]))`, '全部端点不可用')
  ], { w: 6, draw: 'bars' });

  // ===== 风控
  row('风控（CryptoSpot.Risk）');
  timeseries('扫描耗时 P50 / P95', [
    q(hq(0.5, 'cryptospot_risk_scan_duration_seconds'), 'P50'),
    q(hq(0.95, 'cryptospot_risk_scan_duration_seconds'), 'P95'),
    q(`sum(rate(cryptospot_risk_scan_duration_seconds_count{${J}, outcome="failure"}${RI}))`, '失败 /s')
  ], { unit: 's' });
  timeseries('规则命中（去重前，每分钟）', [q(`sum by (event_type, severity) (rate(cryptospot_risk_events_detected_total{${J}}${RI})) * 60`, '{{event_type}} {{severity}}')], { stack: true });
  timeseries('新记录风险事件（去重后，每 5 分钟）', [q(`sum by (event_type, severity) (increase(cryptospot_risk_events_recorded_total{${J}}[5m]))`, '{{event_type}} {{severity}}')], {
    draw: 'bars', stack: true,
    overrides: [
      { matcher: { id: 'byRegexp', options: '.*Critical.*' }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: 'red' } }] },
      { matcher: { id: 'byRegexp', options: '.*High.*' }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: 'orange' } }] }
    ]
  });

  // ===== 健康检查
  row('健康检查');
  stateTimeline('健康状态时间线', `min by (check) (cryptospot_health_status{${J}})`, '{{check}}', {
    w: 16,
    mappings: [{ type: 'value', options: { '0': { text: 'Unhealthy', color: 'red' }, '1': { text: 'Degraded', color: 'orange' }, '2': { text: 'Healthy', color: 'green' } } }]
  });
  timeseries('检查耗时', [q(`max by (check) (rate(cryptospot_health_check_duration_seconds_sum{${J}}${RI}) / rate(cryptospot_health_check_duration_seconds_count{${J}}${RI}))`, '{{check}}')], { w: 8, unit: 's' });

  // ===== 数据库
  row('数据库（EF Core / MySqlConnector）');
  timeseries('EF Core 查询 / SaveChanges', [
    q(`sum(rate(microsoft_entityframeworkcore_queries_total{${J}}${RI}))`, '查询 /s'),
    q(`sum(rate(microsoft_entityframeworkcore_savechanges_total{${J}}${RI}))`, 'SaveChanges /s')
  ], { w: 6, unit: 'ops' });
  timeseries('活跃 DbContext · 编译查询缓存命中率', [
    q(`sum(microsoft_entityframeworkcore_active_dbcontexts{${J}})`, '活跃 DbContext'),
    q(`sum(rate(microsoft_entityframeworkcore_compiled_query_cache_hits_total{${J}}${RI})) / clamp_min(sum(rate(microsoft_entityframeworkcore_compiled_query_cache_hits_total{${J}}${RI})) + sum(rate(microsoft_entityframeworkcore_compiled_query_cache_misses_total{${J}}${RI})), 1e-9) * 100`, '缓存命中率 %')
  ], { w: 6 });
  timeseries('EF 失败（5 分钟）', [
    q(`sum(increase(microsoft_entityframeworkcore_execution_strategy_operation_failures_total{${J}}[5m]))`, '执行策略重试失败'),
    q(`sum(increase(microsoft_entityframeworkcore_optimistic_concurrency_failures_total{${J}}[5m]))`, '乐观并发冲突')
  ], { w: 6, draw: 'bars' });
  timeseries('连接池', [
    q(`sum by (state) (db_client_connections_usage{${J}})`, '{{state}}'),
    q(`max(db_client_connections_max{${J}})`, '上限'),
    q(`sum(db_client_connections_pending_requests{${J}})`, '等待获取连接')
  ], { w: 6, description: 'MySqlConnector 连接池（MinimumPoolSize=10, MaximumPoolSize=200）' });
  timeseries('获取连接等待 / 连接占用时长 P95', [
    q(hq(0.95, 'db_client_connections_wait_time_seconds'), '等待 P95'),
    q(hq(0.95, 'db_client_connections_use_time_seconds'), '占用 P95')
  ], { w: 8, unit: 's' });
  timeseries('SQL 调用速率（spanmetrics）', [
    q(`sum by (span_name) (rate(traces_spanmetrics_calls_total{service="${SERVICE}", span_kind="SPAN_KIND_CLIENT", span_name!~"GET|POST|PUT|DELETE"}${RI}))`, '{{span_name}}')
  ], { w: 8, unit: 'ops', description: 'MySqlConnector / EF Core 客户端 span：Execute、Open、Commit、数据库名等' });
  timeseries('SQL 调用 P95（spanmetrics）', [
    q(`histogram_quantile(0.95, sum by (le, span_name) (rate(traces_spanmetrics_latency_bucket{service="${SERVICE}", span_kind="SPAN_KIND_CLIENT", span_name!~"GET|POST|PUT|DELETE"}${RI})))`, '{{span_name}}')
  ], { w: 8, unit: 's' });

  // ===== 外部依赖
  row('外部依赖（HttpClient：OKX / AI 模型 等）');
  timeseries('出站请求速率（按目标）', [
    q(`sum by (server_address, http_response_status_code) (rate(http_client_request_duration_seconds_count{${J}, ${NOT_OTLP}}${RI}))`, '{{server_address}} {{http_response_status_code}}')
  ], { unit: 'reqps' });
  timeseries('出站延迟 P95（按目标）', [
    q(hq(0.95, 'http_client_request_duration_seconds', 'server_address', `${J}, ${NOT_OTLP}`), '{{server_address}}')
  ], { unit: 's' });
  timeseries('出站失败（按目标 / 错误）', [
    q(`sum by (server_address, error_type, http_response_status_code) (rate(http_client_request_duration_seconds_count{${J}, ${NOT_OTLP}, http_response_status_code=~"4..|5.."}${RI}))`, '{{server_address}} {{http_response_status_code}}'),
    q(`sum by (server_address, error_type) (rate(http_client_request_duration_seconds_count{${J}, ${NOT_OTLP}, error_type!=""}${RI}))`, '{{server_address}} {{error_type}}')
  ], { unit: 'reqps' });
  timeseries('出站并发 / 连接池', [
    q(`sum by (server_address) (http_client_active_requests{${J}, ${NOT_OTLP}})`, '进行中 {{server_address}}'),
    q(`sum by (server_address, http_connection_state) (http_client_open_connections{${J}, ${NOT_OTLP}})`, '连接 {{server_address}} {{http_connection_state}}')
  ]);
  timeseries('连接池排队时间 P95', [q(hq(0.95, 'http_client_request_time_in_queue_seconds', 'server_address', `${J}, ${NOT_OTLP}`), '{{server_address}}')], { unit: 's' });
  timeseries('DNS 解析耗时 P95', [q(hq(0.95, 'dns_lookup_duration_seconds', 'dns_question_name'), '{{dns_question_name}}')], { unit: 's' });

  // ===== 运行时
  row('.NET 运行时与进程');
  timeseries('CPU 使用率', [
    q(`sum by (cpu_mode) (rate(process_cpu_time_seconds_total{${J}}${RI})) / scalar(max(dotnet_process_cpu_count{${J}}))`, '{{cpu_mode}}')
  ], { w: 6, unit: 'percentunit', stack: true, description: '占全部逻辑核的比例' });
  timeseries('内存', [
    q(`sum(process_memory_usage_bytes{${J}})`, '工作集'),
    q(`sum(dotnet_gc_last_collection_memory_committed_size_bytes{${J}})`, 'GC 已提交'),
    q(`sum by (gc_heap_generation) (dotnet_gc_last_collection_heap_size_bytes{${J}})`, '堆 {{gc_heap_generation}}')
  ], { w: 6, unit: 'bytes' });
  timeseries('GC 次数（每秒）/ 暂停占比', [
    q(`sum by (gc_heap_generation) (rate(dotnet_gc_collections_total{${J}}${RI}))`, '{{gc_heap_generation}}'),
    q(`sum(rate(dotnet_gc_pause_time_seconds_total{${J}}${RI}))`, '暂停时间占比')
  ], { w: 6 });
  timeseries('分配速率 / 堆碎片', [
    q(`sum(rate(dotnet_gc_heap_allocated_bytes_total{${J}}${RI}))`, '分配 /s'),
    q(`sum(dotnet_gc_last_collection_heap_fragmentation_size_bytes{${J}})`, '碎片')
  ], { w: 6, unit: 'bytes' });
  timeseries('线程池', [
    q(`sum(dotnet_thread_pool_thread_count{${J}})`, '线程数'),
    q(`sum(dotnet_thread_pool_queue_length{${J}})`, '排队工作项'),
    q(`sum(rate(dotnet_thread_pool_work_item_count_total{${J}}${RI}))`, '完成工作项 /s')
  ], { w: 6, description: '排队工作项持续 > 0 通常意味着线程池饥饿（同步阻塞）' });
  timeseries('锁竞争 / 异常（每秒）', [
    q(`sum(rate(dotnet_monitor_lock_contentions_total{${J}}${RI}))`, '锁竞争'),
    q(`sum by (error_type) (rate(dotnet_exceptions_total{${J}}${RI}))`, '异常 {{error_type}}')
  ], { w: 6, unit: 'ops' });
  timeseries('线程 / 句柄 / 定时器', [
    q(`sum(process_thread_count{${J}})`, 'OS 线程'),
    q(`sum(process_windows_handle_count{${J}})`, '句柄'),
    q(`sum(dotnet_timer_count{${J}})`, '定时器')
  ], { w: 6 });
  timeseries('JIT / 程序集', [
    q(`sum(rate(dotnet_jit_compiled_methods_total{${J}}${RI}))`, 'JIT 方法 /s'),
    q(`sum(dotnet_assembly_count{${J}})`, '已加载程序集')
  ], { w: 6 });
  timeseries('ASP.NET Core 内存池', [
    q(`sum(aspnetcore_memory_pool_pooled_bytes{${J}})`, '池中'),
    q(`sum(rate(aspnetcore_memory_pool_rented_bytes_total{${J}}${RI}))`, '租用 /s'),
    q(`sum(rate(aspnetcore_memory_pool_allocated_bytes_total{${J}}${RI}))`, '新分配 /s')
  ], { w: 12, unit: 'bytes' });
  timeseries('业务 span RED（spanmetrics，INTERNAL）', [
    q(`sum by (span_name) (rate(traces_spanmetrics_calls_total{service="${SERVICE}", span_kind="SPAN_KIND_INTERNAL"}${RI}))`, '{{span_name}} /s'),
    q(`sum by (span_name) (rate(traces_spanmetrics_calls_total{service="${SERVICE}", span_kind="SPAN_KIND_INTERNAL", status_code="STATUS_CODE_ERROR"}${RI}))`, '{{span_name}} 错误 /s')
  ], { w: 12, unit: 'ops', description: 'matchengine.process / risk.scan 等业务 span' });

  // ===== 日志
  row('日志（Loki，ILogger 经 OTLP 导出）');
  lokiTimeseries('日志量（按级别）', [{ expr: `sum by (detected_level) (count_over_time({service_name="${SERVICE}"} [$__auto]))`, legendFormat: '{{detected_level}}' }]);
  lokiTimeseries('警告 / 错误日志量（按类别）', [{ expr: `sum by (scope_name) (count_over_time({service_name="${SERVICE}"} | detected_level=~"warn|error|critical|fatal" [$__auto]))`, legendFormat: '{{scope_name}}' }], { stack: true });
  logs('错误与警告日志', `{service_name="${SERVICE}"} | detected_level=~"warn|error|critical|fatal" |~ "$log_search"`, { h: 10 });
  logs('全部日志（顶部「日志关键字」可过滤）', `{service_name="${SERVICE}"} |~ "$log_search"`, { h: 12 });

  // ===== 链路
  row('链路（Tempo）');
  traces('出错的链路', `{resource.service.name="${SERVICE}" && status=error}`);
  traces('慢请求（> 500ms，HTTP 入口）', `{resource.service.name="${SERVICE}" && kind=server && duration > 500ms}`);
  traces('用户下单链路（HTTP 入口 → 撮合 → SQL）', `{resource.service.name="${SERVICE}" && kind=server} && {name="matchengine.process"}`, { w: 12 });
  traces('慢撮合（> 20ms）', `{resource.service.name="${SERVICE}" && name="matchengine.process" && duration > 20ms}`, { w: 12 });

  return {
    uid: 'cryptospot-overview',
    title: 'CryptoSpot 全链路监控',
    tags: ['cryptospot', 'opentelemetry'],
    timezone: 'browser',
    editable: true,
    graphTooltip: 1,
    refresh: '10s',
    schemaVersion: 39,
    time: { from: 'now-30m', to: 'now' },
    templating: {
      list: [
        {
          name: 'job', label: '服务', type: 'query', datasource: PROM,
          query: { query: 'label_values(target_info{service_namespace="cryptospot"}, job)', refId: 'job' },
          definition: 'label_values(target_info{service_namespace="cryptospot"}, job)',
          refresh: 2, includeAll: true, multi: true, current: { text: 'All', value: '$__all' }, allValue: '.+'
        },
        {
          name: 'symbol', label: '交易对', type: 'query', datasource: PROM,
          query: { query: 'label_values(cryptospot_orders_submitted_total{job=~"$job"}, symbol)', refId: 'symbol' },
          definition: 'label_values(cryptospot_orders_submitted_total{job=~"$job"}, symbol)',
          refresh: 2, includeAll: true, multi: true, current: { text: 'All', value: '$__all' }, allValue: '.+'
        },
        { name: 'log_search', label: '日志关键字', type: 'textbox', query: '', current: { text: '', value: '' } }
      ]
    },
    annotations: {
      list: [
        { builtIn: 1, datasource: { type: 'grafana', uid: '-- Grafana --' }, enable: true, hide: true, iconColor: 'rgba(0, 211, 255, 1)', name: 'Annotations & Alerts', type: 'dashboard' },
        {
          name: '服务重启', datasource: PROM, enable: true, iconColor: 'purple',
          expr: `changes(process_uptime_seconds{${J}}[1m]) > 0 and process_uptime_seconds{${J}} < 90`,
          step: '60s', titleFormat: '服务启动', textFormat: '{{service_instance_id}}'
        }
      ]
    },
    links: [
      { title: 'Explore 链路', type: 'link', url: '/explore?left=' + encodeURIComponent(JSON.stringify({ datasource: TEMPO.uid, queries: [{ refId: 'A', queryType: 'traceql', query: `{resource.service.name="${SERVICE}"}` }] })), targetBlank: true },
      { title: 'Explore 日志', type: 'link', url: '/explore?left=' + encodeURIComponent(JSON.stringify({ datasource: LOKI.uid, queries: [{ refId: 'A', expr: `{service_name="${SERVICE}"}` }] })), targetBlank: true }
    ],
    panels
  };
}

// ---------------------------------------------------------------- 告警规则
function alertRule({ uid, title, expr, op = 'gt', threshold, forDuration = '2m', severity = 'warning', summary, description, noData = 'OK', range = 600 }) {
  return {
    uid,
    title,
    condition: 'C',
    for: forDuration,
    noDataState: noData,
    execErrState: 'Error',
    labels: { severity, service: SERVICE },
    annotations: { summary, description },
    data: [
      { refId: 'A', relativeTimeRange: { from: range, to: 0 }, datasourceUid: PROM.uid, model: { refId: 'A', expr, instant: true, intervalMs: 1000, maxDataPoints: 43200 } },
      { refId: 'B', relativeTimeRange: { from: 0, to: 0 }, datasourceUid: '__expr__', model: { refId: 'B', type: 'reduce', expression: 'A', reducer: 'last', datasource: { type: '__expr__', uid: '__expr__' } } },
      { refId: 'C', relativeTimeRange: { from: 0, to: 0 }, datasourceUid: '__expr__', model: { refId: 'C', type: 'threshold', expression: 'B', conditions: [{ evaluator: { type: op, params: [threshold] } }], datasource: { type: '__expr__', uid: '__expr__' } } }
    ]
  };
}

function buildAlertGroup() {
  const job = `job="${'cryptospot/' + SERVICE}"`;
  const rules = [
    alertRule({ uid: 'cs-health-unhealthy', title: '服务健康检查失败', severity: 'critical', forDuration: '1m',
      expr: `min(cryptospot_health_status{${job}})`, op: 'lt', threshold: 2,
      summary: '健康检查非 Healthy', description: '某项健康检查（database / market-data）为 Degraded 或 Unhealthy，见看板「健康检查」。', noData: 'Alerting' }),
    alertRule({ uid: 'cs-api-5xx', title: 'API 5xx 错误率 > 5%', severity: 'critical',
      expr: `(sum(rate(http_server_request_duration_seconds_count{${job}, http_response_status_code=~"5.."}[5m])) or vector(0)) / clamp_min(sum(rate(http_server_request_duration_seconds_count{${job}}[5m])), 1e-9)`, threshold: 0.05,
      summary: 'API 5xx 比例过高', description: '最近 5 分钟 5xx 占比超过 5%。' }),
    alertRule({ uid: 'cs-api-latency', title: 'API P95 延迟 > 1s', forDuration: '5m',
      expr: `histogram_quantile(0.95, sum by (le) (rate(http_server_request_duration_seconds_bucket{${job}, http_route!~"/health.*|/tradingHub.*"}[5m])))`, threshold: 1,
      summary: 'API 变慢', description: '不含 /health 与 SignalR 的请求 P95 超过 1 秒。' }),
    alertRule({ uid: 'cs-marketdata-down', title: '行情连接断开', severity: 'critical',
      expr: `sum(cryptospot_marketdata_connections{${job}}) or vector(0)`, op: 'lt', threshold: 1,
      summary: 'OKX 行情 WebSocket 无可用连接', description: '行情连接数为 0 持续 2 分钟。' }),
    alertRule({ uid: 'cs-match-backlog', title: '撮合队列积压 > 1000', severity: 'critical', forDuration: '1m',
      expr: `max(cryptospot_matchengine_queue_depth{${job}})`, threshold: 1000,
      summary: '撮合引擎处理不过来', description: '任一交易对撮合队列积压超过 1000（容量 10000）。' }),
    alertRule({ uid: 'cs-match-latency', title: '撮合 P99 > 500ms', forDuration: '5m',
      expr: `histogram_quantile(0.99, sum by (le) (rate(cryptospot_matchengine_order_duration_seconds_bucket{${job}}[5m])))`, threshold: 0.5,
      summary: '撮合变慢', description: '单笔撮合 + 结算 + 持久化 P99 超过 500ms，通常是数据库慢。' }),
    alertRule({ uid: 'cs-match-failures', title: '撮合结算 / 持久化失败', severity: 'critical', forDuration: '0s',
      expr: `(sum(increase(cryptospot_matchengine_settlement_failures_total{${job}}[5m])) or vector(0)) + (sum(increase(cryptospot_matchengine_persist_failures_total{${job}}[5m])) or vector(0)) + (sum(increase(cryptospot_matchengine_errors_total{${job}}[5m])) or vector(0))`, threshold: 0,
      summary: '撮合出现失败', description: '最近 5 分钟有结算失败、持久化失败或处理异常，资金与订单状态可能不一致，请查错误日志。' }),
    alertRule({ uid: 'cs-push-backlog', title: '推送队列积压 > 10000',
      expr: `max(cryptospot_realtime_queue_depth{${job}})`, threshold: 10000,
      summary: 'SignalR 推送跟不上', description: '撮合事件推送队列积压超过 10000（容量 50000），满后会反压撮合。' }),
    alertRule({ uid: 'cs-ai-circuit', title: 'AI 端点熔断', forDuration: '0s',
      expr: `(sum(increase(cryptospot_ai_circuit_opened_total{${job}}[10m])) or vector(0)) + (sum(increase(cryptospot_ai_endpoints_exhausted_total{${job}}[10m])) or vector(0))`, threshold: 0,
      summary: 'AI 模型端点不可用', description: '最近 10 分钟有 AI 端点熔断打开或全部端点不可用。' }),
    alertRule({ uid: 'cs-risk-critical', title: '出现高等级风险事件', forDuration: '0s',
      expr: `sum(increase(cryptospot_risk_events_recorded_total{${job}, severity=~"High|Critical"}[5m])) or vector(0)`, threshold: 0,
      summary: '风控记录了 High/Critical 事件', description: '请到风控页面处理。' }),
    alertRule({ uid: 'cs-db-pool', title: '数据库连接池等待',
      expr: `max(db_client_connections_pending_requests{${job}}) or vector(0)`, threshold: 0,
      summary: '有请求在等待数据库连接', description: '连接池耗尽或连接泄漏，持续 2 分钟。' }),
    alertRule({ uid: 'cs-threadpool', title: '线程池排队 > 100',
      expr: `max(dotnet_thread_pool_queue_length{${job}})`, threshold: 100,
      summary: '线程池饥饿', description: '线程池排队工作项持续超过 100，常见于同步阻塞（.Result / .Wait）。' }),
    alertRule({ uid: 'cs-gc-pause', title: 'GC 暂停占比 > 10%', forDuration: '5m',
      expr: `sum(rate(dotnet_gc_pause_time_seconds_total{${job}}[5m]))`, threshold: 0.1,
      summary: 'GC 压力过大', description: '超过 10% 的时间处于 GC 暂停。' })
  ];
  return { title: 'cryptospot', interval: 60, rules };
}

// ---------------------------------------------------------------- 执行
async function api(method, path, body, headers = {}) {
  const auth = process.env.GRAFANA_TOKEN
    ? `Bearer ${process.env.GRAFANA_TOKEN}`
    : 'Basic ' + Buffer.from(`${process.env.GRAFANA_USER ?? 'admin'}:${process.env.GRAFANA_PASSWORD ?? 'admin'}`).toString('base64');
  const response = await fetch(GRAFANA_URL + path, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: auth, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const textBody = await response.text();
  if (!response.ok && !(method === 'POST' && path === '/api/folders' && response.status === 409)) {
    throw new Error(`${method} ${path} -> ${response.status} ${textBody}`);
  }
  return textBody ? JSON.parse(textBody) : null;
}

const dashboard = buildDashboard();
const alertGroup = buildAlertGroup();

const outIndex = process.argv.indexOf('--out');
if (outIndex > 0) {
  const dir = process.argv[outIndex + 1] ?? 'monitoring';
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'cryptospot-overview.dashboard.json'), JSON.stringify(dashboard, null, 2));
  writeFileSync(join(dir, 'cryptospot.alert-rules.json'), JSON.stringify(alertGroup, null, 2));
  console.log(`已导出到 ${dir}（${dashboard.panels.length} 个面板，${alertGroup.rules.length} 条告警）`);
} else {
  const existing = await api('GET', `/api/folders/${FOLDER.uid}`).catch(() => null);
  if (!existing) await api('POST', '/api/folders', FOLDER);
  const saved = await api('POST', '/api/dashboards/db', { dashboard, folderUid: FOLDER.uid, overwrite: true, message: 'provisioned by grafana-provision.mjs' });
  await api('PUT', `/api/v1/provisioning/folder/${FOLDER.uid}/rule-groups/${alertGroup.title}`, alertGroup, { 'X-Disable-Provenance': 'true' });
  console.log(`看板：${GRAFANA_URL}${saved.url}（${dashboard.panels.length} 个面板）`);
  console.log(`告警：${GRAFANA_URL}/alerting/list（${alertGroup.rules.length} 条，目录 ${FOLDER.title} / 分组 ${alertGroup.title}）`);
}
