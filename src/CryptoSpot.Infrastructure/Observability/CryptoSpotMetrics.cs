using System.Diagnostics;
using System.Diagnostics.Metrics;
using CryptoSpot.Domain.Entities;

namespace CryptoSpot.Infrastructure.Observability;

/// <summary>
/// 业务链路追踪源。只依赖 BCL（System.Diagnostics），由外部注入的 OpenTelemetry 自动插桩订阅
/// （OTEL_DOTNET_AUTO_TRACES_ADDITIONAL_SOURCES=CryptoSpot.*）。
/// </summary>
public static class CryptoSpotActivitySources
{
    public const string MatchEngineName = "CryptoSpot.MatchEngine";
    public const string RiskName = "CryptoSpot.Risk";

    public static readonly ActivitySource MatchEngine = new(MatchEngineName);
    public static readonly ActivitySource Risk = new(RiskName);
}

/// <summary>
/// 业务指标。只依赖 BCL（System.Diagnostics.Metrics），由外部注入的 OpenTelemetry 自动插桩订阅
/// （OTEL_DOTNET_AUTO_METRICS_ADDITIONAL_SOURCES=CryptoSpot.*）。未注入时记录调用几乎零开销。
/// </summary>
public sealed class CryptoSpotMetrics
{
    public const string TradingMeterName = "CryptoSpot.Trading";
    public const string RealtimeMeterName = "CryptoSpot.Realtime";
    public const string RiskMeterName = "CryptoSpot.Risk";
    public const string AiMeterName = "CryptoSpot.Ai";
    public const string HealthMeterName = "CryptoSpot.Health";

    // 撮合在微秒~毫秒级，排队/推送可能到秒级
    private static readonly double[] FastSecondsBuckets =
        [0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
    // OTel GenAI 语义约定推荐的 gen_ai.client.operation.duration 桶
    private static readonly double[] AiSecondsBuckets =
        [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92];
    // OTel GenAI 语义约定推荐的 gen_ai.client.token.usage 桶
    private static readonly long[] TokenBuckets =
        [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576];
    private static readonly double[] ScanSecondsBuckets =
        [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

    private readonly Counter<long> _ordersSubmitted;
    private readonly Counter<long> _ordersRejected;
    private readonly Counter<long> _ordersCancelled;
    private readonly Histogram<double> _queueWait;
    private readonly Histogram<double> _orderProcessDuration;
    private readonly Counter<long> _tradesExecuted;
    private readonly Counter<double> _tradeVolume;
    private readonly Counter<double> _tradeNotional;
    private readonly Counter<long> _settlementFailures;
    private readonly Counter<long> _persistFailures;
    private readonly Counter<long> _processingErrors;

    private readonly Histogram<double> _pushDuration;

    private readonly Histogram<double> _riskScanDuration;
    private readonly Counter<long> _riskEventsDetected;
    private readonly Counter<long> _riskEventsRecorded;

    private readonly Histogram<double> _aiOperationDuration;
    private readonly Histogram<long> _aiTokenUsage;
    private readonly Counter<long> _aiCircuitOpened;
    private readonly Counter<long> _aiEndpointSkipped;
    private readonly Counter<long> _aiExhausted;

    private readonly Gauge<int> _healthStatus;
    private readonly Histogram<double> _healthCheckDuration;

    public CryptoSpotMetrics(IMeterFactory meterFactory)
    {
        TradingMeter = meterFactory.Create(TradingMeterName);
        RealtimeMeter = meterFactory.Create(RealtimeMeterName);
        var risk = meterFactory.Create(RiskMeterName);
        var ai = meterFactory.Create(AiMeterName);
        var health = meterFactory.Create(HealthMeterName);

        _ordersSubmitted = TradingMeter.CreateCounter<long>("cryptospot.orders.submitted", "{order}",
            "进入撮合引擎的订单数");
        _ordersRejected = TradingMeter.CreateCounter<long>("cryptospot.orders.rejected", "{order}",
            "下单被拒绝数（按原因）");
        _ordersCancelled = TradingMeter.CreateCounter<long>("cryptospot.orders.cancelled", "{order}",
            "撤单数（用户撤单 / 市价单剩余自动撤销）");
        _queueWait = TradingMeter.CreateHistogram<double>("cryptospot.matchengine.queue.wait", "s",
            "请求在撮合队列中的等待时间", advice: new InstrumentAdvice<double> { HistogramBucketBoundaries = FastSecondsBuckets });
        _orderProcessDuration = TradingMeter.CreateHistogram<double>("cryptospot.matchengine.order.duration", "s",
            "单笔订单撮合 + 结算 + 持久化耗时", advice: new InstrumentAdvice<double> { HistogramBucketBoundaries = FastSecondsBuckets });
        _tradesExecuted = TradingMeter.CreateCounter<long>("cryptospot.trades.executed", "{trade}", "成交笔数");
        _tradeVolume = TradingMeter.CreateCounter<double>("cryptospot.trades.volume", "{base_asset}", "成交量（基础币）");
        _tradeNotional = TradingMeter.CreateCounter<double>("cryptospot.trades.notional", "{quote_asset}", "成交额（计价币）");
        _settlementFailures = TradingMeter.CreateCounter<long>("cryptospot.matchengine.settlement.failures", "{failure}",
            "内存结算失败次数（会终止本次撮合）");
        _persistFailures = TradingMeter.CreateCounter<long>("cryptospot.matchengine.persist.failures", "{failure}",
            "撮合结果持久化失败次数（按操作）");
        _processingErrors = TradingMeter.CreateCounter<long>("cryptospot.matchengine.errors", "{error}",
            "撮合请求处理异常次数");

        _pushDuration = RealtimeMeter.CreateHistogram<double>("cryptospot.realtime.push.duration", "s",
            "撮合事件推送（SignalR）耗时", advice: new InstrumentAdvice<double> { HistogramBucketBoundaries = FastSecondsBuckets });

        _riskScanDuration = risk.CreateHistogram<double>("cryptospot.risk.scan.duration", "s",
            "风控扫描一轮耗时", advice: new InstrumentAdvice<double> { HistogramBucketBoundaries = ScanSecondsBuckets });
        _riskEventsDetected = risk.CreateCounter<long>("cryptospot.risk.events.detected", "{event}",
            "风控规则命中次数（去重前）");
        _riskEventsRecorded = risk.CreateCounter<long>("cryptospot.risk.events.recorded", "{event}",
            "新记录的风险事件数（去重后）");

        _aiOperationDuration = ai.CreateHistogram<double>("gen_ai.client.operation.duration", "s",
            "GenAI 调用耗时（含流式读取）", advice: new InstrumentAdvice<double> { HistogramBucketBoundaries = AiSecondsBuckets });
        _aiTokenUsage = ai.CreateHistogram<long>("gen_ai.client.token.usage", "{token}",
            "GenAI 调用 token 用量", advice: new InstrumentAdvice<long> { HistogramBucketBoundaries = TokenBuckets });
        _aiCircuitOpened = ai.CreateCounter<long>("cryptospot.ai.circuit.opened", "{event}", "AI 端点熔断打开次数");
        _aiEndpointSkipped = ai.CreateCounter<long>("cryptospot.ai.endpoint.skipped", "{request}",
            "因熔断打开而跳过的 AI 端点调用");
        _aiExhausted = ai.CreateCounter<long>("cryptospot.ai.endpoints.exhausted", "{request}",
            "所有 AI 端点均不可用的请求数");

        _healthStatus = health.CreateGauge<int>("cryptospot.health.status", "{status}",
            "健康检查状态：2=Healthy 1=Degraded 0=Unhealthy");
        _healthCheckDuration = health.CreateHistogram<double>("cryptospot.health.check.duration", "s",
            "单项健康检查耗时", advice: new InstrumentAdvice<double> { HistogramBucketBoundaries = ScanSecondsBuckets });
    }

    /// <summary>撮合相关的可观测 Gauge 由引擎注册到此 Meter。</summary>
    public Meter TradingMeter { get; }

    /// <summary>实时推送队列的可观测 Gauge 注册到此 Meter。</summary>
    public Meter RealtimeMeter { get; }

    // ---------- 交易 / 撮合 ----------

    public void OrderSubmitted(string symbol, Order order, bool isMarketMaker) =>
        _ordersSubmitted.Add(1,
            new("symbol", symbol),
            new("side", SideTag(order.Side)),
            new("type", TypeTag(order.Type)),
            new("account.type", AccountTag(isMarketMaker)));

    public void OrderRejected(string symbol, string reason) =>
        _ordersRejected.Add(1, new("symbol", symbol), new("reason", reason));

    public void OrderCancelled(string symbol, string reason) =>
        _ordersCancelled.Add(1, new("symbol", symbol), new("reason", reason));

    public void QueueWait(string symbol, string request, double seconds) =>
        _queueWait.Record(seconds, new("symbol", symbol), new("request", request));

    public void OrderProcessed(string symbol, Order order, string outcome, double seconds) =>
        _orderProcessDuration.Record(seconds,
            new("symbol", symbol),
            new("type", TypeTag(order.Type)),
            new("outcome", outcome));

    public void TradeExecuted(string symbol, OrderSide takerSide, decimal quantity, decimal price)
    {
        var symbolTag = new KeyValuePair<string, object?>("symbol", symbol);
        _tradesExecuted.Add(1, symbolTag, new("taker.side", SideTag(takerSide)));
        _tradeVolume.Add((double)quantity, symbolTag);
        _tradeNotional.Add((double)(quantity * price), symbolTag);
    }

    public void SettlementFailed(string symbol) => _settlementFailures.Add(1, new KeyValuePair<string, object?>("symbol", symbol));

    public void PersistFailed(string operation) => _persistFailures.Add(1, new KeyValuePair<string, object?>("operation", operation));

    public void ProcessingError(string symbol, string request) =>
        _processingErrors.Add(1, new("symbol", symbol), new("request", request));

    // ---------- 实时推送 ----------

    public void PushCompleted(double seconds, bool success) =>
        _pushDuration.Record(seconds, new KeyValuePair<string, object?>("outcome", success ? "success" : "failure"));

    // ---------- 风控 ----------

    public void RiskScanCompleted(double seconds, bool success) =>
        _riskScanDuration.Record(seconds, new KeyValuePair<string, object?>("outcome", success ? "success" : "failure"));

    public void RiskEventDetected(RiskEventType type, RiskSeverity severity) =>
        _riskEventsDetected.Add(1, new("event.type", type.ToString()), new("severity", severity.ToString()));

    public void RiskEventRecorded(RiskEventType type, RiskSeverity severity) =>
        _riskEventsRecorded.Add(1, new("event.type", type.ToString()), new("severity", severity.ToString()));

    // ---------- AI（字段名遵循 OTel GenAI 语义约定） ----------

    public void AiOperation(string model, string serverAddress, bool streaming, double seconds, string? errorType)
    {
        var tags = new TagList
        {
            { "gen_ai.operation.name", "chat" },
            { "gen_ai.request.model", model },
            { "server.address", serverAddress },
            { "cryptospot.ai.streaming", streaming }
        };
        if (errorType is not null)
            tags.Add("error.type", errorType);
        _aiOperationDuration.Record(seconds, tags);
    }

    public void AiTokens(string model, string serverAddress, long inputTokens, long outputTokens)
    {
        if (inputTokens > 0)
            _aiTokenUsage.Record(inputTokens,
                new("gen_ai.operation.name", "chat"), new("gen_ai.request.model", model),
                new("server.address", serverAddress), new("gen_ai.token.type", "input"));
        if (outputTokens > 0)
            _aiTokenUsage.Record(outputTokens,
                new("gen_ai.operation.name", "chat"), new("gen_ai.request.model", model),
                new("server.address", serverAddress), new("gen_ai.token.type", "output"));
    }

    public void AiCircuitOpened(string serverAddress) =>
        _aiCircuitOpened.Add(1, new KeyValuePair<string, object?>("server.address", serverAddress));

    public void AiEndpointSkipped(string serverAddress) =>
        _aiEndpointSkipped.Add(1, new KeyValuePair<string, object?>("server.address", serverAddress));

    public void AiEndpointsExhausted() => _aiExhausted.Add(1);

    // ---------- 健康检查 ----------

    public void HealthReported(string check, int status, double seconds)
    {
        var tag = new KeyValuePair<string, object?>("check", check);
        _healthStatus.Record(status, tag);
        _healthCheckDuration.Record(seconds, tag);
    }

    public static string SideTag(OrderSide side) => side == OrderSide.Buy ? "buy" : "sell";

    public static string TypeTag(OrderType type) => type == OrderType.Limit ? "limit" : "market";

    public static string AccountTag(bool isMarketMaker) => isMarketMaker ? "market_maker" : "user";
}
