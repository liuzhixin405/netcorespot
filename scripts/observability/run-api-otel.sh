#!/usr/bin/env bash
# 以 OpenTelemetry .NET 自动插桩（外部注入，代码零 OTel 依赖）启动 CryptoSpot.API。
# 依据: https://github.com/open-telemetry/opentelemetry-dotnet-instrumentation/blob/main/docs/config.md
#
# 用法（Git Bash）：
#   scripts/observability/run-api-otel.sh                 # 构建并启动
#   NO_BUILD=1 scripts/observability/run-api-otel.sh      # 跳过构建
# 可覆盖的环境变量：OTEL_EXPORTER_OTLP_ENDPOINT、OTEL_DOTNET_AUTO_HOME、OTEL_AUTO_VERSION、
#   OTEL_AUTO_SHA256（改版本时需同时提供）、ASPNETCORE_URLS、ConnectionStrings__DefaultConnection 等。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
API_DIR="$ROOT/src/CryptoSpot.API"
DEFAULT_OTEL_AUTO_VERSION="v1.20.0"
DEFAULT_OTEL_AUTO_SHA256="ef0acee7777a86e963ba01a055a4adba9c772adddb13b9781ba0c34fb22b0af5"
OTEL_AUTO_VERSION="${OTEL_AUTO_VERSION:-$DEFAULT_OTEL_AUTO_VERSION}"
OTEL_AUTO_SHA256="${OTEL_AUTO_SHA256:-$DEFAULT_OTEL_AUTO_SHA256}"
CONFIGURATION="${CONFIGURATION:-Debug}"
export OTEL_DOTNET_AUTO_HOME="${OTEL_DOTNET_AUTO_HOME:-$ROOT/.local/otel-dotnet-auto}"

# 内置校验和只对应 v1.20.0；改用其它版本时需同时提供 OTEL_AUTO_SHA256（见官方 release 的 checksums.txt）
if [ "$OTEL_AUTO_VERSION" != "$DEFAULT_OTEL_AUTO_VERSION" ] && [ "$OTEL_AUTO_SHA256" = "$DEFAULT_OTEL_AUTO_SHA256" ]; then
  echo "OTEL_AUTO_VERSION=$OTEL_AUTO_VERSION 与内置校验和（对应 $DEFAULT_OTEL_AUTO_VERSION）不匹配，请同时设置 OTEL_AUTO_SHA256" >&2
  exit 1
fi

# 1. 首次运行时下载官方 Windows 发行包并校验 SHA256
if [ ! -f "$OTEL_DOTNET_AUTO_HOME/instrument.sh" ]; then
  mkdir -p "$OTEL_DOTNET_AUTO_HOME"
  zip="$OTEL_DOTNET_AUTO_HOME/../otel-dotnet-auto-$OTEL_AUTO_VERSION.zip"
  curl -fsSL -o "$zip" \
    "https://github.com/open-telemetry/opentelemetry-dotnet-instrumentation/releases/download/$OTEL_AUTO_VERSION/opentelemetry-dotnet-instrumentation-windows.zip"
  echo "$OTEL_AUTO_SHA256 *$zip" | sha256sum -c -
  unzip -q -o "$zip" -d "$OTEL_DOTNET_AUTO_HOME"
fi

# 2. 构建（构建进程本身不注入）
if [ "${NO_BUILD:-0}" != "1" ]; then
  dotnet build "$API_DIR/CryptoSpot.API.csproj" -c "$CONFIGURATION" -nologo -v q
fi
API_DLL="$(ls -t "$API_DIR"/bin/"$CONFIGURATION"/*/CryptoSpot.API.dll 2>/dev/null | head -n1 || true)"
[ -n "$API_DLL" ] || { echo "未找到 $API_DIR/bin/$CONFIGURATION/*/CryptoSpot.API.dll，请先构建" >&2; exit 1; }

# 3. 资源与导出（本地 grafana/otel-lgtm：OTLP HTTP 4318）
export OTEL_SERVICE_NAME="${OTEL_SERVICE_NAME:-cryptospot-api}"
export OTEL_RESOURCE_ATTRIBUTES="${OTEL_RESOURCE_ATTRIBUTES:-service.namespace=cryptospot,deployment.environment.name=local,service.version=$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo dev)}"
export OTEL_EXPORTER_OTLP_ENDPOINT="${OTEL_EXPORTER_OTLP_ENDPOINT:-http://localhost:4318}"
export OTEL_EXPORTER_OTLP_PROTOCOL="${OTEL_EXPORTER_OTLP_PROTOCOL:-http/protobuf}"
export OTEL_METRIC_EXPORT_INTERVAL="${OTEL_METRIC_EXPORT_INTERVAL:-10000}"
export OTEL_DOTNET_AUTO_LOGS_INCLUDE_FORMATTED_MESSAGE=true
export OTEL_DOTNET_AUTO_LOG_DIRECTORY="${OTEL_DOTNET_AUTO_LOG_DIRECTORY:-$ROOT/.local/otel-logs}"

# 4. 额外采集的 Meter / ActivitySource
#    ASPNETCORE / HTTPCLIENT / NETRUNTIME / PROCESS 指标、ASPNETCORE / HTTPCLIENT / ENTITYFRAMEWORKCORE /
#    MYSQLCONNECTOR 链路、ILOGGER 日志均由自动插桩默认开启，这里只补它不默认订阅的框架 Meter 与业务 Meter。
export OTEL_DOTNET_AUTO_METRICS_ADDITIONAL_SOURCES="${OTEL_DOTNET_AUTO_METRICS_ADDITIONAL_SOURCES:-CryptoSpot.*,Microsoft.AspNetCore.Hosting,Microsoft.AspNetCore.Server.Kestrel,Microsoft.AspNetCore.Http.Connections,Microsoft.AspNetCore.Routing,Microsoft.AspNetCore.Diagnostics,Microsoft.AspNetCore.RateLimiting,Microsoft.AspNetCore.Authentication,Microsoft.AspNetCore.Authorization,Microsoft.AspNetCore.MemoryPool,Microsoft.EntityFrameworkCore,MySqlConnector,Polly,System.Net.NameResolution,System.Net.Http}"
export OTEL_DOTNET_AUTO_TRACES_ADDITIONAL_SOURCES="${OTEL_DOTNET_AUTO_TRACES_ADDITIONAL_SOURCES:-CryptoSpot.*,Microsoft.AspNetCore.SignalR.Server}"

# 5. 注入并启动（instrument.sh 设置 DOTNET_STARTUP_HOOKS 与 CLR Profiler 环境变量）
export ASPNETCORE_ENVIRONMENT="${ASPNETCORE_ENVIRONMENT:-Development}"
export ASPNETCORE_URLS="${ASPNETCORE_URLS:-http://localhost:5000}"
cd "$API_DIR"
exec "$OTEL_DOTNET_AUTO_HOME/instrument.sh" dotnet "$API_DLL"
