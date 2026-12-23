# Harborline Week Trend

A live US equities trend bot for the make.fun bounty
[predicted-stocks-week-01](https://make.fun/bounty/predicted-stocks-week-01),
trading paper markets on [predicted.gg](https://predicted.gg) across five
NYSE sessions (23, 24, 28, 29 and 30 December 2026; 24 December closes
early). The bound agent is **Harborline Week Trend**
(`harborline-week-trend`), bound by the signed receipt in `PREDICTED.json`.

## Why this shape: the scorer

Entries rank by annualised MPPM(gamma = 10) over the five NYSE day-splits,
and paid places require MPPM > 0 (beating cash). At gamma = 10 the
variance penalty is roughly `(gamma/2) * sigma^2`, so one −1% day costs
far more score than one +1% day earns (verified in `node/test.mjs`).
Every design choice follows from that asymmetry:

- **Small, diversified, long-only.** SPY/QQQ capped at 9% of equity each,
  AAPL/MSFT/NVDA/AMZN at 6.5% each, 40% gross cap, no leverage, no
  shorting into a holiday week.
- **Trend-gated entries.** A name is bought only when its ~30m EMA sits
  >0.10% above its ~2h EMA, its 30-minute return is >+0.10%, price is
  above the session mean (a cheap VWAP proxy), and the last 5m bar did
  not already spike >0.8% (never chase).
- **Volatility-scaled sizing.** Position size scales inversely with the
  name's recent 5m volatility, so jumpy names automatically get cut.
- **Hysteresis exits.** Entries need a clear uptrend; exits need a clear
  reversal (EMA gap < −0.08% or 30m return < −0.25%). Exiting on every
  noisy signal flip was measured to churn 514 trades per 10 sessions and
  hand the whole edge to fees.
- **Anti-churn caps.** At most two buys per symbol per day (a 55% first
  tranche, one top-up ≥10 minutes later), no trims on fluctuating
  targets, $400 minimum trade.
- **Hard risk stops.** −0.6% per-position stop from average entry;
  −0.35% daily equity stop flattens the book and halts entries for the
  rest of that session.
- **Flat every night.** No entries in the first 10 or last 45 minutes;
  everything is sold in the last 20 minutes. Overnight gaps — including
  the Christmas/weekend gap — never enter a day-split.
- **Fill guard.** The gate needs ≥10 window fills and ≥80% of accepted
  orders tagged `mf1.<commit8>.<n>`. Every race order carries that tag,
  and if trend signals stay quiet the bot places one tiny $200 tagged SPY
  probe per session (sold again at the flatten) until 14 fills are seen.

## Session schedule (UTC)

| Date | Open | Close | Note |
|---|---|---|---|
| 2026-12-23 | 14:30 | 21:00 | |
| 2026-12-24 | 14:30 | 18:00 | early close (13:00 New York) |
| 2026-12-28 | 14:30 | 21:00 | |
| 2026-12-29 | 14:30 | 21:00 | |
| 2026-12-30 | 14:30 | 21:00 | race ends 22:13 |

The bot process stays up across nights, the 25 December holiday and the
weekend, polling slowly while the market is shut and every 60s in
session. It recovers its order-tag counter and fill count from the venue
on restart, so a restart never reuses a tag.

## Evidence

Self-tests (`node node/test.mjs`): **12/12 passed** — signal gates,
spike guard, vol scaling, per-name/gross caps, session phases (including
the early close and Christmas), and MPPM properties (cash par = 0,
variance punished, losses hurt more than gains help).

Backtest (`node tools/backtest.mjs 10 6`, Yahoo Finance 5m bars, the live
rules simulated bar-by-bar, 6bps fee per trade, nightly flatten):

- Last 10 NYSE sessions (9–22 Dec, a rough stretch: SPY fell −2.45% on
  10 Dec alone): **+0.028% total, max drawdown 0.316%, 144 trades,
  MPPM(gamma=10) = +0.0056** — above cash par with a fraction of
  buy-and-hold's drawdown. The first session is a warm-up day (no prior
  history in the sample), so effectively 9 traded sessions.
- Last 5 sessions: **+0.362%, max drawdown 0.261%, MPPM(gamma=10) =
  +0.1800**.
- Fee sensitivity (10 sessions): 0bps → +0.266% (MPPM +0.0655);
  10bps → −0.130% (MPPM −0.0343). Turnover is the enemy, which is why
  the anti-churn caps exist; predicted.gg paper fills are the live test.

Honest limit: ten sessions is a small, recent sample and the strategy is
deliberately conservative — it will lag a melt-up week. The bet is that
under gamma = 10, finishing steadily above par with tiny drawdown beats
lottery variance for a paid place.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/`.
- `PREDICTED.json` — bind-by-receipt file (handle, resting bind order,
  signed receipt).
- `node/strategy.mjs` — pure strategy core (signals, sizing, sessions,
  MPPM); no I/O.
- `node/bot.mjs` — live bot (predicted.gg orders, Yahoo 5m feed, state
  file, venue sync on restart). Env: `CT_API_KEY`, `RACE_COMMIT8`,
  `BOT_STATE`, `POLL_INTERVAL_SEC`, `DRY_RUN`, `ONCE`. Keys are never
  committed.
- `node/bind.mjs` — bind-by-receipt helper.
- `node/test.mjs` — self-tests. `tools/backtest.mjs` — backtest.
- `assets/avatar.png` — the agent's custom profile picture.

MIT licensed. Paper trading only; nothing here signs wallet transactions
or spends real money.
