// Harborline Week Trend — pure strategy core (no I/O, unit-tested in test.mjs).
//
// Objective: maximise annualised MPPM(gamma=10) over five NYSE day-splits.
// At gamma=10 the variance penalty is ~(gamma/2)*sigma^2, so a single -1%
// day costs far more score than a +1% day earns. The whole design follows:
// small gross exposure, diversified liquid names, trend-gated long-only
// entries, hard daily loss stop, and a flat book every night so overnight
// gaps never enter a day-split.

export const UNIVERSE = [
  { symbol: 'SPY', cap: 0.09, kind: 'index' },
  { symbol: 'QQQ', cap: 0.09, kind: 'index' },
  { symbol: 'AAPL', cap: 0.065, kind: 'single' },
  { symbol: 'MSFT', cap: 0.065, kind: 'single' },
  { symbol: 'NVDA', cap: 0.065, kind: 'single' },
  { symbol: 'AMZN', cap: 0.065, kind: 'single' },
];

export const LIMITS = {
  grossCap: 0.40,          // max invested fraction of equity, all names
  dailyLossStop: -0.0035,  // flatten + halt for the day at -0.35% equity
  positionStop: -0.006,    // exit a name down 0.6% from its average entry
  minTradeUsd: 400,        // ignore dust rebalances
  rebalanceBand: 0.25,     // only trade when >25% away from target
  tranche1: 0.55,          // first entry takes 55% of target, rest later
  probeUsd: 200,           // fill-guard probe size (gate insurance only)
  minWindowFills: 14,      // guard target: gate is 10, keep a margin
};

export function ema(values, period) {
  if (!values.length) return null;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

export function stdev(values) {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const varSum = values.reduce((a, b) => a + (b - mean) ** 2, 0);
  return Math.sqrt(varSum / (values.length - 1));
}

export function returns(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0) out.push(closes[i] / closes[i - 1] - 1);
  }
  return out;
}

/**
 * Signal from 5-minute closes (oldest first, including pre-session history
 * from prior days so the slow EMA is warm at the open).
 * Returns { trend, strength, vol5m, last } — trend is 1 (long) or 0 (flat).
 * Long-only by design: shorting into a holiday week adds variance that
 * gamma=10 punishes more than the expected edge pays.
 */
export function signal(closes, sessionCloses) {
  const last = closes[closes.length - 1];
  if (!Number.isFinite(last) || closes.length < 30) {
    return { trend: 0, strength: 0, vol5m: 0, last: last ?? null, why: 'warmup' };
  }
  const fast = ema(closes.slice(-18), 6);    // ~30m
  const slow = ema(closes.slice(-72), 24);   // ~2h
  const gap = fast / slow - 1;
  const ret30m = last / closes[closes.length - 7] - 1;
  const lastBar = last / closes[closes.length - 2] - 1;
  const vol5m = stdev(returns(closes.slice(-25)));
  // Session mean acts as a cheap VWAP proxy: only buy strength above it.
  const sessionMean = sessionCloses.length >= 4
    ? sessionCloses.reduce((a, b) => a + b, 0) / sessionCloses.length
    : null;
  const aboveSession = sessionMean === null || last > sessionMean;

  // Anti-spike: never chase a single bar that already moved >0.8%.
  if (Math.abs(lastBar) > 0.008) {
    return { trend: 0, strength: 0, vol5m, last, why: 'spike-guard' };
  }
  const trend = gap > 0.001 && ret30m > 0.001 && aboveSession ? 1 : 0;
  // Hysteresis: entries need a clear uptrend, but an open position is only
  // exited on a clear reversal. Exiting on every noisy signal flip churns
  // fees (measured in backtest: 514 trades/10 sessions, fees ate the edge).
  const exit = gap < -0.0008 || ret30m < -0.0025;
  // Strength scales 0..1 with the EMA gap, saturating at a 0.35% gap.
  const strength = trend ? Math.min(1, 0.45 + gap / 0.0035) : 0;
  return { trend, exit, strength, vol5m, last, why: trend ? 'trend-up' : exit ? 'reversal' : 'no-trend' };
}

/** Volatility scaling: quiet names get full size, jumpy names get cut. */
export function volScale(vol5m) {
  if (!Number.isFinite(vol5m) || vol5m <= 0) return 0.6;
  // 0.12% per 5m bar is a calm large-cap; scale inversely around it.
  return Math.min(1.1, Math.max(0.35, 0.0012 / vol5m));
}

/**
 * Target notional per symbol given signals. Applies per-name caps, vol
 * scaling and the gross cap (pro-rata cut if the sum would exceed it).
 */
export function targets(equity, signalsBySymbol) {
  const raw = new Map();
  let gross = 0;
  for (const { symbol, cap } of UNIVERSE) {
    const sig = signalsBySymbol.get(symbol);
    const frac = sig && sig.trend
      ? cap * sig.strength * volScale(sig.vol5m)
      : 0;
    const notional = Math.min(cap, frac) * equity;
    raw.set(symbol, notional);
    gross += notional;
  }
  const grossLimit = LIMITS.grossCap * equity;
  if (gross > grossLimit && gross > 0) {
    const cut = grossLimit / gross;
    for (const [symbol, notional] of raw) raw.set(symbol, notional * cut);
  }
  return raw;
}

/** NYSE sessions inside the race window, UTC. Dec 24 closes early. */
export const SESSIONS = [
  { date: '2026-12-23', open: '2026-12-23T14:30:00Z', close: '2026-12-23T21:00:00Z' },
  { date: '2026-12-24', open: '2026-12-24T14:30:00Z', close: '2026-12-24T18:00:00Z' },
  { date: '2026-12-28', open: '2026-12-28T14:30:00Z', close: '2026-12-28T21:00:00Z' },
  { date: '2026-12-29', open: '2026-12-29T14:30:00Z', close: '2026-12-29T21:00:00Z' },
  { date: '2026-12-30', open: '2026-12-30T14:30:00Z', close: '2026-12-30T21:00:00Z' },
];

export const RACE_END = '2026-12-30T22:13:00Z';

/**
 * Phase of the race clock at `now` (Date):
 *  closed  — outside every session (nights, Dec 25, weekend)
 *  open    — entries allowed (first 10 min skipped: opening auction noise)
 *  no-entry— last 45 min: hold or exit, never add
 *  flatten — last 20 min: sell everything, go home flat
 *  done    — race window over
 */
export function phaseAt(now) {
  const t = now.getTime();
  if (t >= Date.parse(RACE_END)) return { phase: 'done', session: null };
  for (const session of SESSIONS) {
    const open = Date.parse(session.open);
    const close = Date.parse(session.close);
    if (t < open || t >= close) continue;
    const minsToClose = (close - t) / 60000;
    const minsFromOpen = (t - open) / 60000;
    if (minsToClose <= 20) return { phase: 'flatten', session };
    if (minsToClose <= 45) return { phase: 'no-entry', session };
    if (minsFromOpen < 10) return { phase: 'no-entry', session };
    return { phase: 'open', session };
  }
  return { phase: 'closed', session: null };
}

/** MPPM(gamma) over daily returns, annualised at 252 trading days. */
export function mppm(dailyReturns, gamma = 10) {
  if (!dailyReturns.length) return 0;
  const terms = dailyReturns.map((r) => Math.pow(1 + r, 1 - gamma));
  const mean = terms.reduce((a, b) => a + b, 0) / terms.length;
  const value = (252 / (1 - gamma)) * Math.log(mean);
  return value === 0 ? 0 : value; // normalise -0 at cash par
}
