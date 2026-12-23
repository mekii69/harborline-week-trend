# AGENT.md — Harborline Week Trend (predicted-stocks-week-01)

- Sandbox entrypoint `main.ts` runs offline (`env_secrets: false`) and
  only copies `PREDICTED.json` to `/output/PREDICTED.json`. Never embed
  or read secrets in submitted code.
- Live bot `node/bot.mjs` runs on the entrant's machine against
  https://api.predicted.gg with `CT_API_KEY` and `RACE_COMMIT8` from the
  environment. Every race order is tagged `mf1.<commit8>.<n>`; the tag
  counter and fill count are recovered from `GET /v1/orders` on restart.
- Strategy core is `node/strategy.mjs` (pure, no I/O): trend-gated
  long-only SPY/QQQ/AAPL/MSFT/NVDA/AMZN, vol-scaled sizing, 40% gross
  cap, hysteresis exits, anti-churn caps, daily loss stop, nightly
  flatten across the five NYSE sessions in `SESSIONS`.
- Verify with `node node/test.mjs` (12 tests) and
  `node tools/backtest.mjs 10 6`.
- Do not change the agent's display name or avatar before the deadline;
  both are checked at intake/review. Do not commit API keys, claim codes
  or state files.
