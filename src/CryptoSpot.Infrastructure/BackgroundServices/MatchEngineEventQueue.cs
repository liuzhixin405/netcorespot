using System.Diagnostics;
using System.Threading.Channels;
using CryptoSpot.Application.Abstractions.Services.RealTime;
using CryptoSpot.Infrastructure.Observability;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace CryptoSpot.Infrastructure.BackgroundServices;

public sealed class MatchEngineEventQueue : BackgroundService, IMatchEngineEventQueue
{
    private readonly Channel<Func<IRealTimeDataPushService, CancellationToken, Task>> _channel;
    private readonly IRealTimeDataPushService _pushService;
    private readonly ILogger<MatchEngineEventQueue> _logger;
    private readonly CryptoSpotMetrics _metrics;

    public MatchEngineEventQueue(
        IRealTimeDataPushService pushService,
        ILogger<MatchEngineEventQueue> logger,
        CryptoSpotMetrics metrics)
    {
        _pushService = pushService;
        _logger = logger;
        _metrics = metrics;
        _channel = Channel.CreateBounded<Func<IRealTimeDataPushService, CancellationToken, Task>>(
            new BoundedChannelOptions(50_000)
            {
                FullMode = BoundedChannelFullMode.Wait,
                SingleReader = true,
                SingleWriter = false
            });
        metrics.RealtimeMeter.CreateObservableGauge("cryptospot.realtime.queue.depth",
            () => _channel.Reader.Count, "{event}", "撮合事件推送队列积压（容量 50000）");
    }

    public ValueTask EnqueueAsync(
        Func<IRealTimeDataPushService, CancellationToken, Task> pushWork,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(pushWork);
        return _channel.Writer.WriteAsync(pushWork, cancellationToken);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await foreach (var pushWork in _channel.Reader.ReadAllAsync(stoppingToken))
        {
            var startedAt = Stopwatch.GetTimestamp();
            try
            {
                await pushWork(_pushService, stoppingToken);
                _metrics.PushCompleted(Stopwatch.GetElapsedTime(startedAt).TotalSeconds, success: true);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _metrics.PushCompleted(Stopwatch.GetElapsedTime(startedAt).TotalSeconds, success: false);
                _logger.LogWarning(ex, "Failed to process match engine push event");
            }
        }
    }
}