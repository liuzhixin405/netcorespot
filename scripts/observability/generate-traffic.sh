#!/usr/bin/env bash
# 给本地 API 造一些真实业务流量，便于在 Grafana 中验收监控（下单 / 成交 / 撤单 / 拒单 / 查询）。
# 认证接口（login/register）有 auth 策略限流 5 次/分钟；本脚本只登录一次，每轮约 8 个请求、间隔 12 秒（约 40 次/分钟），不影响前端使用。
# 用法：scripts/observability/generate-traffic.sh [轮数，默认 30]
set -euo pipefail

API="${API_URL:-http://localhost:5000}"
ROUNDS="${1:-30}"
USER_NAME="${TRAFFIC_USER:-test_user_1}"
PASSWORD="${TRAFFIC_PASSWORD:-test123}"
SYMBOLS=(BTCUSDT ETHUSDT SOLUSDT DOGEUSDT)

token=$(curl -fsS -X POST "$API/api/auth/login" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$USER_NAME\",\"password\":\"$PASSWORD\"}" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p' || true)
[ -n "$token" ] || { echo "登录失败：$USER_NAME" >&2; exit 1; }
auth=(-H "Authorization: Bearer $token" -H 'Content-Type: application/json')

order() { curl -sS -o /dev/null -w '%{http_code}' -X POST "$API/api/trading/orders" "${auth[@]}" -d "$1" || true; }

for ((i = 1; i <= ROUNDS; i++)); do
  symbol=${SYMBOLS[$((i % ${#SYMBOLS[@]}))]}
  # 数量与做市商单档深度相当（做市商每档约 0.0375~0.0625 个基础币，见 docs/OBSERVABILITY_DESIGN.md 11.2），避免一笔市价单吃空低价币盘口
  qty=$([ "$symbol" = BTCUSDT ] && echo 0.0001 || { [ "$symbol" = ETHUSDT ] && echo 0.002 || { [ "$symbol" = SOLUSDT ] && echo 0.02 || echo 0.03; }; })

  # 市价买 + 市价卖：吃做市商挂单，产生成交
  b=$(order "{\"symbol\":\"$symbol\",\"side\":\"buy\",\"type\":\"market\",\"quantity\":$qty}")
  s=$(order "{\"symbol\":\"$symbol\",\"side\":\"sell\",\"type\":\"market\",\"quantity\":$qty}")

  # 远离盘口的限价单，随后撤单
  resp=$(curl -sS -X POST "$API/api/trading/orders" "${auth[@]}" \
    -d "{\"symbol\":\"$symbol\",\"side\":\"buy\",\"type\":\"limit\",\"quantity\":$qty,\"price\":0.01}" || true)
  id=$(printf '%s' "$resp" | sed -n 's/.*"data":{"id":"\{0,1\}\([0-9]*\).*/\1/p')
  c=skip
  if [ -n "$id" ]; then
    sleep 1
    c=$(curl -sS -o /dev/null -w '%{http_code}' -X DELETE "$API/api/trading/orders/$id" "${auth[@]}" || true)
  fi

  # 一个不存在的交易对：产生拒单（invalid_argument）
  r=$(order '{"symbol":"NOPEUSDT","side":"buy","type":"market","quantity":1}')

  # 查询类接口
  curl -sS -o /dev/null "$API/api/trading/pairs" || true
  curl -sS -o /dev/null "$API/api/trading/orders/open" "${auth[@]}" || true
  curl -sS -o /dev/null "$API/api/trading/klines/$symbol?timeFrame=1m&limit=100" || true

  echo "[$i/$ROUNDS] $symbol 市价买=$b 市价卖=$s 限价单=${id:-失败} 撤单=$c 非法交易对=$r"
  sleep 12
done
