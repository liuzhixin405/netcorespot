import React, { useEffect, useMemo, useState } from 'react';
import styled from 'styled-components';
import { Layers, Wifi, WifiOff } from 'lucide-react';
import { useSignalRPriceData } from '../../hooks/useSignalRPriceData';
import { useSignalROrderBook, OrderBookLevel } from '../../hooks/useSignalROrderBook';
import { useSignalRTicker } from '../../hooks/useSignalRTicker';
import { tradingApi } from '../../api/trading';

const Container = styled.div`
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: #111823;
`;

const Header = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 10px;
  border-bottom: 1px solid rgba(87, 100, 122, 0.34);
`;

const Title = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  color: #f0f6fc;
  font-size: 13px;
  font-weight: 800;
`;

const Status = styled.div<{ connected: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 700;
  color: ${({ connected }) => (connected ? '#3fb950' : '#8b949e')};
`;

const HeaderRow = styled.div`
  display: grid;
  grid-template-columns: 1.1fr 0.95fr 1fr;
  gap: 8px;
  padding: 4px 10px;
  color: #6e7681;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.04em;
  border-bottom: 1px solid rgba(87, 100, 122, 0.24);
`;

const Content = styled.div`
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-rows: 1fr auto 1fr;
  overflow: hidden;
`;

const BookSide = styled.div`
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
`;

const PriceRow = styled.div<{ side: 'buy' | 'sell' }>`
  position: relative;
  display: grid;
  grid-template-columns: 1.1fr 0.95fr 1fr;
  gap: 8px;
  align-items: center;
  height: 20px;
  padding: 0 10px;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  overflow: hidden;

  &:hover {
    background: rgba(88, 166, 255, 0.08);
  }
`;

const DepthBar = styled.div<{ side: 'buy' | 'sell'; percentage: number }>`
  position: absolute;
  inset: 2px 0 2px auto;
  width: ${({ percentage }) => percentage}%;
  border-radius: 5px 0 0 5px;
  background: ${({ side }) =>
    side === 'buy'
      ? 'linear-gradient(90deg, rgba(63, 185, 80, 0.02), rgba(63, 185, 80, 0.2))'
      : 'linear-gradient(90deg, rgba(248, 81, 73, 0.02), rgba(248, 81, 73, 0.2))'};
`;

const PriceCell = styled.div<{ side: 'buy' | 'sell' }>`
  position: relative;
  z-index: 1;
  color: ${({ side }) => (side === 'buy' ? '#3fb950' : '#f85149')};
  font-weight: 800;
`;

const AmountCell = styled.div`
  position: relative;
  z-index: 1;
  color: #d0d7de;
  text-align: right;
`;

const TotalCell = styled.div`
  position: relative;
  z-index: 1;
  color: #8b949e;
  text-align: right;
`;

const CurrentPrice = styled.div<{ positive: boolean }>`
  display: grid;
  gap: 2px;
  place-items: center;
  padding: 6px 10px;
  border-block: 1px solid rgba(87, 100, 122, 0.34);
  background:
    linear-gradient(90deg, rgba(248, 81, 73, 0.08), transparent 35%, transparent 65%, rgba(63, 185, 80, 0.08)),
    #0d131d;
`;

const PriceValue = styled.div<{ positive: boolean }>`
  color: ${({ positive }) => (positive ? '#3fb950' : '#f85149')};
  font-size: 16px;
  line-height: 1;
  font-weight: 900;
  font-variant-numeric: tabular-nums;
`;

const SpreadValue = styled.div`
  color: #8b949e;
  font-size: 11px;
  font-weight: 700;
`;

const EmptyState = styled.div`
  height: 100%;
  display: grid;
  place-items: center;
  color: #8b949e;
  font-size: 12px;
  text-align: center;
  padding: 20px;
`;

interface OrderBookProps {
  symbol: string;
}

// 优先用交易对自身的 PricePrecision（后端 LocalMarketCatalog 维护：BTC/ETH 2 位、SOL/DOT/LINK 3 位、XRP/ADA 4 位、DOGE 5 位），
// 接口不可用时按交易对兜底，避免低价币相邻档位显示成同一个价格
const inferPriceDecimals = (symbol: string): number => {
  const base = symbol.replace(/USDT$/i, '');
  if (base === 'DOGE') return 5;
  if (base === 'XRP' || base === 'ADA') return 4;
  if (base === 'SOL' || base === 'DOT' || base === 'LINK') return 3;
  return 2;
};
const formatPrice = (value: number, decimals: number) =>
  value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
const formatQty = (value: number) => value >= 1 ? value.toFixed(4) : value.toFixed(8);

interface BookRowsProps {
  orders: OrderBookLevel[];
  side: 'buy' | 'sell';
  maxTotal: number;
  priceDecimals: number;
  rows?: number;
}

const BookRows = React.memo(({ orders, side, maxTotal, priceDecimals, rows = 10 }: BookRowsProps) => {
  // 固定渲染 10 行，用行号作为 key：价格/数量变化时只更新单元格，
  // 不让 React 因价格 key 变化而整行卸载重建，避免盘口看起来整体刷新。
  const levels = Array.from({ length: rows }, (_, index) => orders[index] ?? null);
  const fixedRows = side === 'sell' ? levels.reverse() : levels;

  return (
    <>
      {fixedRows.map((order, index) => (
        <PriceRow key={`${side}-${index}`} side={side}>
          {order ? (
            <>
              <DepthBar side={side} percentage={Math.min(100, order.total / maxTotal * 100)} />
              <PriceCell side={side}>{formatPrice(order.price, priceDecimals)}</PriceCell>
              <AmountCell>{formatQty(order.amount)}</AmountCell>
              <TotalCell>{formatQty(order.total)}</TotalCell>
            </>
          ) : (
            <>
              <PriceCell side={side}>&nbsp;</PriceCell>
              <AmountCell>&nbsp;</AmountCell>
              <TotalCell>&nbsp;</TotalCell>
            </>
          )}
        </PriceRow>
      ))}
    </>
  );
});

interface CurrentPricePanelProps {
  symbol: string;
  buyOrders: OrderBookLevel[];
  sellOrders: OrderBookLevel[];
  priceDecimals: number;
}

const CurrentPricePanel = React.memo(({ symbol, buyOrders, sellOrders, priceDecimals }: CurrentPricePanelProps) => {
  const symbols = useMemo(() => [symbol], [symbol]);
  const { priceData } = useSignalRPriceData(symbols);
  const { tickerData } = useSignalRTicker(symbol);

  const currentPrice = useMemo(() => {
    const basePrice = priceData[symbol]?.price || 0;
    if (tickerData?.lastPrice && tickerData.lastPrice > 0) return tickerData.lastPrice;
    if (tickerData?.midPrice && tickerData.midPrice > 0) return tickerData.midPrice;
    if (basePrice > 0) return basePrice;
    if (buyOrders.length > 0 && sellOrders.length > 0) return (buyOrders[0].price + sellOrders[0].price) / 2;
    return buyOrders[0]?.price || sellOrders[0]?.price || 0;
  }, [buyOrders, priceData, sellOrders, symbol, tickerData]);

  const spread = sellOrders[0] && buyOrders[0] ? sellOrders[0].price - buyOrders[0].price : 0;
  const positive = true;

  return (
    <CurrentPrice positive={positive}>
      <PriceValue positive={positive}>{currentPrice > 0 ? formatPrice(currentPrice, priceDecimals) : '--'}</PriceValue>
      <SpreadValue>Spread {spread > 0 ? formatPrice(spread, priceDecimals) : '--'}</SpreadValue>
    </CurrentPrice>
  );
});

const OrderBook: React.FC<OrderBookProps> = React.memo(({ symbol }) => {
  const [paused, setPaused] = useState(false);
  const [priceDecimals, setPriceDecimals] = useState<number>(() => inferPriceDecimals(symbol));
  const { orderBookData, loading, error, isConnected } = useSignalROrderBook(symbol, 10, paused);

  // 用后端交易对的 PricePrecision 决定盘口价格小数位；接口不可用时回退到按交易对推断
  useEffect(() => {
    let cancelled = false;
    tradingApi.getTradingPairs()
      .then(pairs => {
        if (cancelled) return;
        const pair = pairs.find(item => item.symbol === symbol);
        setPriceDecimals(pair?.pricePrecision ?? inferPriceDecimals(symbol));
      })
      .catch(() => {
        if (!cancelled) setPriceDecimals(inferPriceDecimals(symbol));
      });
    return () => { cancelled = true; };
  }, [symbol]);

  const { buyOrders, sellOrders } = useMemo(() => {
    if (!orderBookData) return { buyOrders: [], sellOrders: [] };
    return {
      buyOrders: (orderBookData.bids || []).slice(0, 10),
      sellOrders: (orderBookData.asks || []).slice(0, 10),
    };
  }, [orderBookData]);

  const maxTotal = Math.max(
    ...buyOrders.map(order => order.total),
    ...sellOrders.map(order => order.total),
    1
  );
  const hasData = buyOrders.length > 0 || sellOrders.length > 0;

  return (
    <Container>
      <Header>
        <Title>
          <Layers size={16} />
          盘口深度
        </Title>
        <Status connected={isConnected}>
          {isConnected ? <Wifi size={13} /> : <WifiOff size={13} />}
          {paused ? '已暂停' : isConnected ? '实时' : '等待'}
        </Status>
      </Header>

      <HeaderRow>
        <div>价格(USDT)</div>
        <div style={{ textAlign: 'right' }}>数量</div>
        <div style={{ textAlign: 'right' }}>累计</div>
      </HeaderRow>

      <Content
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
      >
        {hasData ? (
          <>
            <BookSide>
              <BookRows orders={sellOrders} side="sell" maxTotal={maxTotal} priceDecimals={priceDecimals} />
            </BookSide>
            <CurrentPricePanel symbol={symbol} buyOrders={buyOrders} sellOrders={sellOrders} priceDecimals={priceDecimals} />
            <BookSide>
              <BookRows orders={buyOrders} side="buy" maxTotal={maxTotal} priceDecimals={priceDecimals} />
            </BookSide>
          </>
        ) : (
          <EmptyState>
            {loading ? '正在加载盘口数据...' : error ? '盘口连接失败' : '等待盘口数据...'}
          </EmptyState>
        )}
      </Content>
    </Container>
  );
});

export default OrderBook;
