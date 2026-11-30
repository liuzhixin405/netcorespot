using System.Diagnostics;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using CryptoSpot.Application.Abstractions.Services.Ai;
using CryptoSpot.Infrastructure.Observability;
using Microsoft.Extensions.Options;
using System.Collections.Concurrent;

namespace CryptoSpot.Infrastructure.Ai;

public sealed class OpenAiCompatAiModel : IAiModel
{
    private readonly HttpClient _httpClient;
    private readonly IOptionsMonitor<AiOptions> _options;
    private readonly CryptoSpotMetrics _metrics;
    // 进程级共享：本类型通过 typed HttpClient 按请求创建实例，实例字段会让熔断状态每次请求都被重置
    private static readonly ConcurrentDictionary<string, CircuitState> _circuits = new();
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };

    public OpenAiCompatAiModel(HttpClient httpClient, IOptionsMonitor<AiOptions> options, CryptoSpotMetrics metrics)
    {
        _httpClient = httpClient;
        _options = options;
        _metrics = metrics;
    }

    public string ModelId => _options.CurrentValue.Model;

    public async Task<AiChatResponse> ChatAsync(AiChatRequest request, CancellationToken cancellationToken = default)
    {
        foreach (var endpoint in Endpoints())
        {
            var server = ServerAddress(endpoint);
            if (IsOpen(endpoint))
            {
                _metrics.AiEndpointSkipped(server);
                continue;
            }
            var startedAt = Stopwatch.GetTimestamp();
            try
            {
                var result = await SendChatAsync(endpoint, request, cancellationToken);
                _metrics.AiOperation(endpoint.Model, server, false, Stopwatch.GetElapsedTime(startedAt).TotalSeconds, null);
                RecordSuccess(endpoint);
                return result;
            }
            catch (HttpRequestException ex)
            {
                _metrics.AiOperation(endpoint.Model, server, false, Stopwatch.GetElapsedTime(startedAt).TotalSeconds,
                    ex.StatusCode is { } status ? ((int)status).ToString() : nameof(HttpRequestException));
                RecordFailure(endpoint);
            }
            catch (TaskCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                _metrics.AiOperation(endpoint.Model, server, false, Stopwatch.GetElapsedTime(startedAt).TotalSeconds, "timeout");
                RecordFailure(endpoint);
            }
            catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
            {
                // 200 但返回错误 JSON / choices 为空等也视为该端点失败，计入熔断并尝试备用端点
                _metrics.AiOperation(endpoint.Model, server, false, Stopwatch.GetElapsedTime(startedAt).TotalSeconds,
                    ex.GetType().Name);
                RecordFailure(endpoint);
            }
            catch (Exception ex)
            {
                _metrics.AiOperation(endpoint.Model, server, false, Stopwatch.GetElapsedTime(startedAt).TotalSeconds,
                    ex is OperationCanceledException ? "cancelled" : ex.GetType().Name);
                throw;
            }
        }
        _metrics.AiEndpointsExhausted();
        throw new HttpRequestException("All configured AI model endpoints are unavailable.");
    }

    private async Task<AiChatResponse> SendChatAsync(AiModelEndpoint endpoint, AiChatRequest request, CancellationToken cancellationToken)
    {
        var options = _options.CurrentValue;
        using var timeoutCts = CreateTimeoutTokenSource(cancellationToken);
        using var message = new HttpRequestMessage(HttpMethod.Post, $"{endpoint.BaseUrl.TrimEnd('/')}/chat/completions")
        {
            Content = JsonContent.Create(new
            {
                model = endpoint.Model,
                messages = request.Messages.Select(message => new
                {
                    role = message.Role, content = message.Content, tool_call_id = message.ToolCallId,
                    tool_calls = message.ToolCalls?.Select(call => new { id = call.Id, type = "function", function = new { name = call.Name, arguments = call.ArgumentsJson } })
                }),
                tools = request.Tools?.Select(tool => new { type = "function", function = new { name = tool.Name, description = tool.Description, parameters = JsonSerializer.Deserialize<JsonElement>(tool.ParametersJsonSchema) } }),
                temperature = request.Temperature,
                max_tokens = request.MaxTokens,
                chat_template_kwargs = options.DisableThinking ? new { enable_thinking = false } : null,
                stream = false
            }, options: JsonOptions)
        };
        if (!string.IsNullOrWhiteSpace(endpoint.ApiKey))
            message.Headers.Authorization = new AuthenticationHeaderValue("Bearer", endpoint.ApiKey);
        using var response = await _httpClient.SendAsync(message, timeoutCts.Token);
        response.EnsureSuccessStatusCode();

        await using var body = await response.Content.ReadAsStreamAsync(timeoutCts.Token);
        using var document = await JsonDocument.ParseAsync(body, cancellationToken: timeoutCts.Token);
        var choices = document.RootElement.GetProperty("choices");
        if (choices.GetArrayLength() == 0)
            throw new InvalidOperationException("The AI provider returned no choices.");

        var responseMessage = choices[0].GetProperty("message");
        var content = responseMessage.TryGetProperty("content", out var contentElement) && contentElement.ValueKind == JsonValueKind.String
            ? contentElement.GetString()
            : null;
        var toolCalls = responseMessage.TryGetProperty("tool_calls", out var callsElement)
            ? callsElement.EnumerateArray().Select(call => new AiToolCall(
                call.GetProperty("id").GetString() ?? throw new InvalidOperationException("AI tool call ID is missing."),
                call.GetProperty("function").GetProperty("name").GetString() ?? throw new InvalidOperationException("AI tool name is missing."),
                call.GetProperty("function").GetProperty("arguments").GetString() ?? "{}")).ToArray()
            : Array.Empty<AiToolCall>();
        if (string.IsNullOrWhiteSpace(content) && toolCalls.Length == 0)
            throw new InvalidOperationException("The AI provider returned an empty response.");

        var finishReason = choices[0].TryGetProperty("finish_reason", out var finishElement)
            ? finishElement.GetString()
            : null;
        if (document.RootElement.TryGetProperty("usage", out var usage) && usage.ValueKind == JsonValueKind.Object)
        {
            _metrics.AiTokens(endpoint.Model, ServerAddress(endpoint),
                usage.TryGetProperty("prompt_tokens", out var input) && input.TryGetInt64(out var inputTokens) ? inputTokens : 0,
                usage.TryGetProperty("completion_tokens", out var output) && output.TryGetInt64(out var outputTokens) ? outputTokens : 0);
        }
        return new AiChatResponse(content ?? string.Empty, toolCalls, finishReason);
    }

    private static string ServerAddress(AiModelEndpoint endpoint) =>
        Uri.TryCreate(endpoint.BaseUrl, UriKind.Absolute, out var uri) ? uri.Host : "unknown";

    private IEnumerable<AiModelEndpoint> Endpoints()
    {
        var options = _options.CurrentValue;
        yield return new AiModelEndpoint { BaseUrl = options.BaseUrl, ApiKey = options.ApiKey, Model = options.Model };
        foreach (var endpoint in options.FallbackModels.Where(value =>
                     !string.IsNullOrWhiteSpace(value.BaseUrl) && !string.IsNullOrWhiteSpace(value.Model)))
            yield return endpoint;
    }

    private bool IsOpen(AiModelEndpoint endpoint) =>
        _circuits.TryGetValue(endpoint.BaseUrl, out var state) &&
        state.OpenUntil > DateTimeOffset.UtcNow;

    private void RecordSuccess(AiModelEndpoint endpoint) => _circuits.TryRemove(endpoint.BaseUrl, out _);

    private void RecordFailure(AiModelEndpoint endpoint)
    {
        var wasOpen = IsOpen(endpoint);
        _circuits.AddOrUpdate(endpoint.BaseUrl,
            _ => new CircuitState(1, DateTimeOffset.MinValue),
            (_, state) =>
            {
                var failures = state.Failures + 1;
                var options = _options.CurrentValue;
                return failures >= options.CircuitBreakerFailureThreshold
                    ? new CircuitState(failures, DateTimeOffset.UtcNow.AddSeconds(options.CircuitBreakerCooldownSeconds))
                    : new CircuitState(failures, state.OpenUntil);
            });
        if (!wasOpen && IsOpen(endpoint))
            _metrics.AiCircuitOpened(ServerAddress(endpoint));
    }

    private CancellationTokenSource CreateTimeoutTokenSource(CancellationToken cancellationToken)
    {
        var timeoutSeconds = Math.Max(1, _options.CurrentValue.TimeoutSeconds);
        var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
        return timeoutCts;
    }

    private sealed record CircuitState(int Failures, DateTimeOffset OpenUntil);

    public async IAsyncEnumerable<AiChatChunk> ChatStreamAsync(
        AiChatRequest request,
        [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        foreach (var endpoint in Endpoints())
        {
            var server = ServerAddress(endpoint);
            if (IsOpen(endpoint))
            {
                _metrics.AiEndpointSkipped(server);
                continue;
            }

            IAsyncEnumerable<AiChatChunk> stream;
            try
            {
                stream = SendChatStreamAsync(endpoint, request, cancellationToken);
            }
            catch (HttpRequestException)
            {
                RecordFailure(endpoint);
                continue;
            }
            catch (TaskCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                RecordFailure(endpoint);
                continue;
            }

            // 迭代器内 yield 不能放进带 catch 的 try，这里只用 finally 记录耗时与是否完整结束
            var startedAt = Stopwatch.GetTimestamp();
            var completed = false;
            try
            {
                await foreach (var chunk in stream.WithCancellation(cancellationToken))
                    yield return chunk;
                completed = true;
            }
            finally
            {
                _metrics.AiOperation(endpoint.Model, server, true, Stopwatch.GetElapsedTime(startedAt).TotalSeconds,
                    completed ? null : "stream_aborted");
            }
            RecordSuccess(endpoint);
            yield break;
        }

        _metrics.AiEndpointsExhausted();
        throw new HttpRequestException("All configured AI model endpoints are unavailable.");
    }

    private async IAsyncEnumerable<AiChatChunk> SendChatStreamAsync(
        AiModelEndpoint endpoint,
        AiChatRequest request,
        [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        using var timeoutCts = CreateTimeoutTokenSource(cancellationToken);
        var options = _options.CurrentValue;
        using var message = new HttpRequestMessage(HttpMethod.Post, $"{endpoint.BaseUrl.TrimEnd('/')}/chat/completions")
        {
            Content = JsonContent.Create(new
            {
                model = endpoint.Model,
                messages = request.Messages.Select(value => new { role = value.Role, content = value.Content }),
                temperature = request.Temperature,
                max_tokens = request.MaxTokens,
                chat_template_kwargs = options.DisableThinking ? new { enable_thinking = false } : null,
                stream = true
            }, options: JsonOptions)
        };
        if (!string.IsNullOrWhiteSpace(endpoint.ApiKey))
            message.Headers.Authorization = new AuthenticationHeaderValue("Bearer", endpoint.ApiKey);
        using var response = await _httpClient.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, timeoutCts.Token);
        response.EnsureSuccessStatusCode();
        await using var stream = await response.Content.ReadAsStreamAsync(timeoutCts.Token);
        using var reader = new StreamReader(stream, Encoding.UTF8);
        var toolCalls = new Dictionary<int, StreamingToolCall>();
        while (await reader.ReadLineAsync(timeoutCts.Token) is { } line)
        {
            if (!line.StartsWith("data: ", StringComparison.Ordinal))
                continue;
            var data = line[6..];
            if (data == "[DONE]")
                yield break;

            using var document = JsonDocument.Parse(data);
            var choice = document.RootElement.GetProperty("choices")[0];
            var delta = choice.TryGetProperty("delta", out var deltaElement) &&
                deltaElement.TryGetProperty("content", out var contentElement)
                ? contentElement.GetString()
                : null;
            var finishReason = choice.TryGetProperty("finish_reason", out var finishElement)
                ? finishElement.GetString()
                : null;
            if (choice.TryGetProperty("delta", out deltaElement) &&
                deltaElement.TryGetProperty("tool_calls", out var toolCallsElement))
            {
                foreach (var toolCall in toolCallsElement.EnumerateArray())
                {
                    var index = toolCall.GetProperty("index").GetInt32();
                    if (!toolCalls.TryGetValue(index, out var accumulated))
                    {
                        accumulated = new StreamingToolCall();
                        toolCalls[index] = accumulated;
                    }
                    if (toolCall.TryGetProperty("id", out var id))
                        accumulated.Id = id.GetString() ?? accumulated.Id;
                    if (toolCall.TryGetProperty("function", out var function))
                    {
                        if (function.TryGetProperty("name", out var name))
                            accumulated.Name = name.GetString() ?? accumulated.Name;
                        if (function.TryGetProperty("arguments", out var arguments))
                            accumulated.Arguments.Append(arguments.GetString());
                    }
                }
            }
            var completedCalls = finishReason == "tool_calls"
                ? toolCalls.OrderBy(value => value.Key).Select(value => new AiToolCall(
                    value.Value.Id ?? throw new InvalidOperationException("Streamed tool call ID is missing."),
                    value.Value.Name ?? throw new InvalidOperationException("Streamed tool name is missing."),
                    value.Value.Arguments.ToString())).ToArray()
                : null;
            if (delta is not null || finishReason is not null)
                yield return new AiChatChunk(delta, completedCalls, finishReason);
        }
    }

    private sealed class StreamingToolCall
    {
        public string? Id { get; set; }
        public string? Name { get; set; }
        public StringBuilder Arguments { get; } = new();
    }
}
