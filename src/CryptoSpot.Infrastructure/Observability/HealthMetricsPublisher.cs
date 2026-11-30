using Microsoft.Extensions.Diagnostics.HealthChecks;

namespace CryptoSpot.Infrastructure.Observability;

/// <summary>
/// 周期性把健康检查结果写成指标（cryptospot.health.status / cryptospot.health.check.duration），
/// 用于看板与告警，无需外部轮询 /health。
/// </summary>
public sealed class HealthMetricsPublisher : IHealthCheckPublisher
{
    private readonly CryptoSpotMetrics _metrics;

    public HealthMetricsPublisher(CryptoSpotMetrics metrics)
    {
        _metrics = metrics;
    }

    public Task PublishAsync(HealthReport report, CancellationToken cancellationToken)
    {
        foreach (var (name, entry) in report.Entries)
            _metrics.HealthReported(name, ToValue(entry.Status), entry.Duration.TotalSeconds);
        _metrics.HealthReported("overall", ToValue(report.Status), report.TotalDuration.TotalSeconds);
        return Task.CompletedTask;
    }

    private static int ToValue(HealthStatus status) => status switch
    {
        HealthStatus.Healthy => 2,
        HealthStatus.Degraded => 1,
        _ => 0
    };
}
