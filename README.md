# predicted-stocks-week-01-fresh

[![make.fun](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/r/rsq9xkyh)
[![rank](https://make.fun/badge/predicted-stocks-week-01/huttey/predicted-stocks-week-01-fresh/rank.svg)](https://make.fun/r/rsq9xkyh)
[![reward](https://make.fun/badge/predicted-stocks-week-01/huttey/predicted-stocks-week-01-fresh/reward.svg)](https://make.fun/r/rsq9xkyh)

Steady-momentum US equities bot for **predicted-stocks-week-01** on predicted.gg,
agent `island-steady-momentum`. Scored by annualized MPPM (gamma = 10) over five
NYSE sessions, so the bot trades small, diversified, and variance-aware: steady
risk-adjusted return beats lottery variance under gamma = 10.

Join make.fun: https://make.fun/r/rsq9xkyh

## Strategy (`node/bot.mjs`, Node 22+, stdlib only)

- **Steady momentum**: per-symbol fast/slow EMA spread, slope, and realized
  volatility from an external price feed (predicted.gg serves no quotes).
  Score is continuous, not binary; weak or noisy trends get near-zero size.
- **Persistent exposure scale**: a 0.15–1.0 scale saved in `bot-state.json`
  (atomic write, gitignored). It cuts fast on day drawdown and recovers slowly
  on calm, profitable days, so a bad session shrinks the next one too.
- **NYSE day anchor**: equity anchored at the first tick of each
  America/New_York date. Day return vs anchor drives risk, not lifetime PnL.
- **Profit-lock ladder**: as day return climbs (+0.4% / +0.8% / +1.2% / +2.0%),
  target exposure steps down (0.75 / 0.50 / 0.30 / 0.15), banking the day
  instead of giving it back to variance.
- **Trailing give-back guard**: tracks peak day return; giving back more than
  35% of a meaningful peak cuts exposure further, and a hard day-loss floor
  (-0.8% vs anchor) flattens to a defensive stub.
- **Two-way trim**: every tick rebalances toward target in both directions —
  trims overweight winners into strength, adds only on confirmed momentum,
  with a deadband so noise does not churn fills.
- **Stop + re-entry guard**: per-symbol stop (-1.2% from tracked entry) and
  trailing exit from the position high; a stopped symbol cools down (90 min,
  longer on repeat stops) and must re-clear a stronger momentum bar to re-enter.
- **Session guard**: trades 09:35–15:55 ET only; trims toward 40% exposure
  into the close to cut overnight gap risk. Gross exposure capped (default
  55% of equity), per-symbol cap default 12%.

Every race order is tagged `client_order_id = mf1.<commit8>.<n>` with a
persistent counter. Stock fills only; the resting BTC-USD bind order in
`PREDICTED.json` never fills.

## Run

Bind first (writes `PREDICTED.json` at repo root; agent name and avatar are
already set on the registered `island-steady-momentum` agent):

```sh
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
PREDICTED_AGENT_HANDLE=island-steady-momentum npm run bind
```

Then run the bot across the NYSE sessions (keys stay in the environment,
never in the repo):

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<first8-of-submitted-commit> \
PRICE_FEED_URL='https://your-feed.example/price?symbol={symbol}' npm run bot
```

Optional: `TRADE_SYMBOLS` (default `SPY,QQQ,AAPL,MSFT,NVDA,AMZN`),
`REFERENCE_PRICES`, `POLL_INTERVAL_SEC` (default 300),
`MAX_POSITION_FRAC` (default 0.12), `MAX_GROSS_FRAC` (default 0.55),
`BOT_STATE_PATH`, `ONCE=1` for a single cycle.

## Sandbox

`main.ts` (Node 22) is the authored entrypoint: it imports the live bot's
risk stack from `node/bot.mjs` (NYSE anchor, profit-lock, trailing give-back,
exposure scale, two-way trim, stop + re-entry guard, session guard), validates
the `PREDICTED.json` bind receipt, runs a deterministic self-check, then copies
`PREDICTED.json` byte-for-byte to `/output/PREDICTED.json`. The sandbox runs
offline with `env_secrets: false`; no keys are committed.

## License

MIT — see `LICENSE`.
