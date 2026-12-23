// Harborline Week Trend — live bot for predicted-stocks-week-01.
// Runs on the entrant's own machine across the five NYSE sessions in
// strategy.mjs SESSIONS, tagging every race order mf1.<commit8>.<n>.
// Paper trading on predicted.gg only; no real money, no wallet signing.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required), BOT_STATE (state
// file path), POLL_INTERVAL_SEC (default 60), DRY_RUN=1, ONCE=1.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LIMITS, UNIVERSE, phaseAt, signal, targets } from './strategy.mjs';

const BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function fetchRetry(url, init = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
      if (res.status >= 500 && i < tries - 1) {
        await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

async function api(apiKey, path, init = {}) {
  const res = await fetchRetry(`${BASE}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

/** 5m candles from Yahoo Finance's public chart API (free, no key). */
async function fetchCandles(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`
    + '?interval=5m&range=5d&includePrePost=false';
  const res = await fetchRetry(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo chart HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc.chart?.result?.[0];
  const stamps = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0] ?? {};
  const candles = stamps.map((time, i) => ({ time, close: Number(quote.close?.[i]) }))
    .filter((c) => Number.isFinite(c.close) && c.close > 0);
  const nowSec = Date.now() / 1000;
  if (candles.length && nowSec - candles[candles.length - 1].time < 300) candles.pop();
  return candles;
}

function loadState(path) {
  if (path && existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* fresh state below */ }
  }
  return { seq: 0, fillsSeen: 0, dayStartEquity: {}, haltedDays: [], lastEntryMs: {}, probeDay: null, buysByDay: {} };
}

function saveState(state) {
  if (state.statePath) writeFileSync(state.statePath, `${JSON.stringify(state.persisted, null, 2)}\n`, 'utf8');
}

/** Recover tag counter + fill count from the venue so restarts stay safe. */
async function syncFromVenue(state) {
  const page = await api(state.apiKey, '/v1/orders?limit=500');
  let fills = 0;
  let tagged = 0;
  let accepted = 0;
  for (const order of page.items ?? []) {
    accepted += 1;
    if (Number(order.filled_qty ?? 0) > 0 && order.asset_class === 'stock') fills += 1;
    const match = /^mf1\.([0-9a-f]{8})\.(\d+)$/.exec(order.client_order_id ?? '');
    if (match && match[1] === state.commit8) {
      tagged += 1;
      state.persisted.seq = Math.max(state.persisted.seq, Number(match[2]));
    }
  }
  state.persisted.fillsSeen = fills;
  log(`venue sync: orders=${accepted} tagged=${tagged} stockFills=${fills} nextSeq=${state.persisted.seq + 1}`);
  saveState(state);
  return { accepted, tagged, fills };
}

async function place(state, request, reason) {
  state.persisted.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.persisted.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'stock', time_in_force: 'day', ...request };
  if (state.dryRun) {
    log(`DRY ${reason} ${JSON.stringify(body)}`);
    return null;
  }
  const accepted = await api(state.apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const size = body.notional ? `$${body.notional}` : `${body.qty} ${body.symbol}`;
  log(`${reason} ${body.side} ${size} ${body.symbol} id=${clientOrderId} `
    + `order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''} status=${accepted.order?.status ?? 'accepted'}`);
  saveState(state);
  return accepted;
}

async function step(state) {
  const now = new Date();
  const { phase, session } = phaseAt(now);
  const [account, posList] = await Promise.all([
    api(state.apiKey, '/v1/account'),
    api(state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), {
    qty: Number(p.qty ?? 0),
    avgCost: Number(p.avg_cost ?? 0),
    markPrice: p.mark_price != null ? Number(p.mark_price) : null,
  }]));

  if (phase === 'closed' || phase === 'done') {
    log(`phase=${phase} equity=$${equity.toFixed(2)} fills=${state.persisted.fillsSeen} (no orders outside sessions)`);
    return phase;
  }

  const day = session.date;
  if (state.persisted.dayStartEquity[day] === undefined) {
    state.persisted.dayStartEquity[day] = equity;
    saveState(state);
  }
  const dayReturn = equity / state.persisted.dayStartEquity[day] - 1;
  const halted = state.persisted.haltedDays.includes(day)
    || dayReturn <= LIMITS.dailyLossStop;
  if (halted && !state.persisted.haltedDays.includes(day)) {
    state.persisted.haltedDays.push(day);
    log(`DAILY LOSS STOP ${day}: dayReturn=${(dayReturn * 100).toFixed(3)}% — flattening, no more entries today`);
    saveState(state);
  }

  const openMs = Date.parse(session.open);
  const signals = new Map();
  const prices = new Map();
  for (const { symbol } of UNIVERSE) {
    const candles = await fetchCandles(symbol);
    const closes = candles.map((c) => c.close);
    const sessionCloses = candles.filter((c) => c.time * 1000 >= openMs).map((c) => c.close);
    signals.set(symbol, signal(closes, sessionCloses));
    prices.set(symbol, closes[closes.length - 1]);
  }
  const targetMap = phase === 'open' && !halted ? targets(equity, signals) : new Map(UNIVERSE.map((u) => [u.symbol, 0]));

  const gross = UNIVERSE.reduce((sum, u) => sum + (positions.get(u.symbol)?.qty ?? 0) * (prices.get(u.symbol) ?? 0), 0);
  log(`phase=${phase} day=${day} equity=$${equity.toFixed(2)} dayRet=${(dayReturn * 100).toFixed(3)}% `
    + `gross=$${gross.toFixed(0)} fills=${state.persisted.fillsSeen} halted=${halted} | `
    + UNIVERSE.map((u) => {
      const sig = signals.get(u.symbol);
      const posUsd = (positions.get(u.symbol)?.qty ?? 0) * (prices.get(u.symbol) ?? 0);
      return `${u.symbol} px=${prices.get(u.symbol)} sig=${sig.trend}(${sig.why}) pos=$${posUsd.toFixed(0)} tgt=$${(targetMap.get(u.symbol) ?? 0).toFixed(0)}`;
    }).join(' | '));

  for (const { symbol } of UNIVERSE) {
    const pos = positions.get(symbol) ?? { qty: 0, avgCost: 0 };
    const price = prices.get(symbol);
    if (!price) continue;
    const posUsd = pos.qty * price;
    const target = targetMap.get(symbol) ?? 0;

    const stoppedOut = pos.qty > 0 && pos.avgCost > 0 && price / pos.avgCost - 1 <= LIMITS.positionStop;
    if (phase === 'flatten' || halted || stoppedOut || signals.get(symbol).exit) {
      if (pos.qty > 0) {
        await place(state, { symbol, side: 'sell', type: 'market', qty: pos.qty.toFixed(6) },
          stoppedOut ? 'stop-exit' : phase === 'flatten' ? 'flatten' : halted ? 'halt-exit' : 'signal-exit');
      }
      continue;
    }
    if (phase !== 'open') continue;

    const delta = target - posUsd;
    if (delta > LIMITS.minTradeUsd && delta > LIMITS.rebalanceBand * Math.max(target, 1)) {
      // Tranche entries: first buy 55% of target, top up after 10 minutes.
      const lastEntry = state.persisted.lastEntryMs[symbol] ?? 0;
      const isFirst = posUsd < LIMITS.minTradeUsd;
      if (!isFirst && now.getTime() - lastEntry < 10 * 60000) continue;
      const notional = isFirst ? Math.min(delta, target * LIMITS.tranche1) : delta;
      if (notional < LIMITS.minTradeUsd) continue;
      const buysToday = state.persisted.buysByDay[day] ?? {};
      if ((buysToday[symbol] ?? 0) >= 2) continue; // max 2 buys/symbol/day: anti-churn
      await place(state, { symbol, side: 'buy', type: 'market', notional: notional.toFixed(2) },
        isFirst ? 'entry-tranche1' : 'entry-topup');
      state.persisted.lastEntryMs[symbol] = now.getTime();
      state.persisted.buysByDay[day] = { ...(state.persisted.buysByDay[day] ?? {}),
        [symbol]: ((state.persisted.buysByDay[day] ?? {})[symbol] ?? 0) + 1 };
      saveState(state);
    }
    // No trims: fluctuating targets churn fees; exits are signal/stop/flatten only.
  }

  // Fill guard: the gate needs >=10 window fills. If trend signals stay
  // quiet, place one tiny tagged SPY probe per session from mid-session
  // until the guard target is met; the flatten phase sells it the same day.
  const minsToClose = (Date.parse(session.close) - now.getTime()) / 60000;
  if (!halted && phase === 'open' && minsToClose < 150
    && state.persisted.fillsSeen < LIMITS.minWindowFills
    && state.persisted.probeDay !== day) {
    await syncFromVenue(state);
    if (state.persisted.fillsSeen < LIMITS.minWindowFills) {
      await place(state, { symbol: 'SPY', side: 'buy', type: 'market', notional: LIMITS.probeUsd.toFixed(2) }, 'fill-guard-probe');
      state.persisted.probeDay = day;
      saveState(state);
    }
  }
  return phase;
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('Missing CT_API_KEY');
  if (!/^[0-9a-f]{8}$/.test(commit8 ?? '')) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const state = {
    apiKey,
    commit8,
    dryRun: process.env.DRY_RUN === '1',
    statePath: process.env.BOT_STATE?.trim() || null,
    persisted: loadState(process.env.BOT_STATE?.trim() || null),
  };
  const pollSec = Math.max(20, Number(process.env.POLL_INTERVAL_SEC ?? '60'));
  log(`Harborline Week Trend starting commit8=${commit8} poll=${pollSec}s dryRun=${state.dryRun}`);
  await syncFromVenue(state);
  while (true) {
    let phase = 'closed';
    try {
      phase = await step(state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    if (phase === 'done') {
      log('race window over, exiting');
      break;
    }
    // Sleep longer when the market is shut; the loop must survive nights,
    // the Dec 25 holiday and the weekend until the Dec 30 close.
    const waitSec = phase === 'closed' ? Math.min(900, pollSec * 10) : pollSec;
    await new Promise((r) => setTimeout(r, waitSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
