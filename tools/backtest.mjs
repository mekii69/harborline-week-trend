// Backtest Harborline Week Trend on recent NYSE sessions (Yahoo 5m bars).
// Simulates the live rules bar-by-bar: trend gate, vol-scaled targets,
// tranche entries, position stops, daily loss stop, nightly flatten.
// Fees/slippage charged per trade so the result is not flattered.
// Run: node tools/backtest.mjs [sessions] [feeBps]
import { LIMITS, UNIVERSE, mppm, signal, targets } from '../node/strategy.mjs';

const SESSIONS_WANTED = Number(process.argv[2] ?? 10);
const FEE_BPS = Number(process.argv[3] ?? 6);

async function fetchCandles(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`
    + '?interval=5m&range=1mo&includePrePost=false';
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo chart HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc.chart?.result?.[0];
  const stamps = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0] ?? {};
  return stamps.map((time, i) => ({ time, close: Number(quote.close?.[i]) }))
    .filter((c) => Number.isFinite(c.close) && c.close > 0);
}

const candlesBySymbol = new Map();
for (const { symbol } of UNIVERSE) candlesBySymbol.set(symbol, await fetchCandles(symbol));

// Align on SPY bar times; group bars into NYSE days (UTC date of the bar).
const spy = candlesBySymbol.get('SPY');
const byTime = new Map(UNIVERSE.map((u) => [u.symbol,
  new Map(candlesBySymbol.get(u.symbol).map((c) => [c.time, c.close]))]));
const days = new Map();
for (const bar of spy) {
  const date = new Date(bar.time * 1000).toISOString().slice(0, 10);
  if (!days.has(date)) days.set(date, []);
  days.get(date).push(bar.time);
}
const dayList = [...days.entries()].filter(([, times]) => times.length >= 40).slice(-SESSIONS_WANTED);

let equity = 100000;
let peak = equity;
let maxDrawdown = 0;
let trades = 0;
let fees = 0;
const dailyReturns = [];
const history = new Map(UNIVERSE.map((u) => [u.symbol, []]));

for (const [date, times] of dayList) {
  const dayStart = equity;
  const positions = new Map(); // symbol -> { qty, avgCost }
  const lastEntryBar = new Map();
  const buysToday = new Map();
  let halted = false;
  const sessionCloses = new Map(UNIVERSE.map((u) => [u.symbol, []]));

  const equityNow = (prices) => {
    let value = equity;
    for (const [symbol, pos] of positions) value += pos.qty * (prices.get(symbol) ?? pos.avgCost);
    return value;
  };
  const trade = (symbol, deltaUsd, price) => {
    const fee = Math.abs(deltaUsd) * FEE_BPS / 10000;
    fees += fee;
    equity -= fee;
    trades += 1;
    const pos = positions.get(symbol) ?? { qty: 0, avgCost: 0 };
    if (deltaUsd > 0) {
      const qty = deltaUsd / price;
      pos.avgCost = (pos.qty * pos.avgCost + deltaUsd) / (pos.qty + qty);
      pos.qty += qty;
      equity -= deltaUsd;
    } else {
      const qty = Math.min(pos.qty, Math.abs(deltaUsd) / price);
      pos.qty -= qty;
      equity += qty * price;
      if (pos.qty < 1e-9) { pos.qty = 0; pos.avgCost = 0; }
    }
    positions.set(symbol, pos);
  };

  times.forEach((time, barIdx) => {
    const prices = new Map();
    for (const { symbol } of UNIVERSE) {
      const price = byTime.get(symbol).get(time) ?? history.get(symbol).at(-1);
      prices.set(symbol, price);
      history.get(symbol).push(price);
      sessionCloses.get(symbol).push(price);
    }
    const minsToClose = (times.length - 1 - barIdx) * 5;
    const nowEquity = equityNow(prices);
    peak = Math.max(peak, nowEquity);
    maxDrawdown = Math.max(maxDrawdown, 1 - nowEquity / peak);
    if (nowEquity / dayStart - 1 <= LIMITS.dailyLossStop) halted = true;

    const flatten = minsToClose <= 20 || halted;
    const canEnter = barIdx >= 2 && minsToClose > 45 && !halted;
    const signals = new Map(UNIVERSE.map((u) => [u.symbol,
      signal(history.get(u.symbol), sessionCloses.get(u.symbol))]));
    const targetMap = canEnter ? targets(nowEquity, signals)
      : new Map(UNIVERSE.map((u) => [u.symbol, 0]));

    for (const { symbol } of UNIVERSE) {
      const pos = positions.get(symbol) ?? { qty: 0, avgCost: 0 };
      const price = prices.get(symbol);
      const posUsd = pos.qty * price;
      const stopped = pos.qty > 0 && pos.avgCost > 0 && price / pos.avgCost - 1 <= LIMITS.positionStop;
      if (flatten || stopped || (signals.get(symbol).exit && pos.qty > 0)) {
        if (pos.qty > 0) trade(symbol, -posUsd, price);
        continue;
      }
      if (!canEnter) continue;
      const target = targetMap.get(symbol) ?? 0;
      const delta = target - posUsd;
      if (delta > LIMITS.minTradeUsd && delta > LIMITS.rebalanceBand * Math.max(target, 1)) {
        const isFirst = posUsd < LIMITS.minTradeUsd;
        if (!isFirst && barIdx - (lastEntryBar.get(symbol) ?? -99) < 2) continue;
        const notional = isFirst ? Math.min(delta, target * LIMITS.tranche1) : delta;
        if (notional >= LIMITS.minTradeUsd && (buysToday.get(symbol) ?? 0) < 2) {
          buysToday.set(symbol, (buysToday.get(symbol) ?? 0) + 1);
          trade(symbol, notional, price);
          lastEntryBar.set(symbol, barIdx);
        }
      }
      // No trims: fluctuating targets churned 514 trades/10 sessions in
      // testing; positions leave only via exit/stop/flatten/halt.
    }
  });

  // Nightly flatten left everything in cash; equity is the day close.
  const dayReturn = equity / dayStart - 1;
  dailyReturns.push(dayReturn);
  const bh = UNIVERSE.map((u) => {
    const closes = sessionCloses.get(u.symbol);
    return `${u.symbol} ${((closes.at(-1) / closes[0] - 1) * 100).toFixed(2)}%`;
  }).join(' ');
  console.log(`${date} strategy ${(dayReturn * 100).toFixed(3)}%  equity $${equity.toFixed(2)}  | buy&hold ${bh}`);
}

console.log(`\nsessions=${dayList.length} trades=${trades} fees=$${fees.toFixed(2)} (${FEE_BPS}bps/trade)`);
console.log(`total return ${((equity / 100000 - 1) * 100).toFixed(3)}%  max drawdown ${(maxDrawdown * 100).toFixed(3)}%`);
console.log(`MPPM gamma=10 (annualised, these day-splits): ${mppm(dailyReturns, 10).toFixed(4)}`);
console.log(`MPPM gamma=3: ${mppm(dailyReturns, 3).toFixed(4)}  (cash par = 0)`);
