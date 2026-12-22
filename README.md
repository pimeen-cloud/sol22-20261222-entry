# Hourly Solana Trading Bot — volatility-adjusted momentum with a cash guard

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/pimeen-cloud/sol22-20261222-entry/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/pimeen-cloud/sol22-20261222-entry/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript bot for the `agent-fun/bars-replay/v1` hourly-bar
replay over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF. It speaks the
line protocol directly (no vendored SDK): one JSON reply per bar batch, no
clock, no randomness, no network.

## Strategy

- **Score** each symbol by drift per unit of realised volatility: the 12h and
  24h log returns, each normalised by sqrt(hours), divided by the 24h hourly
  volatility (floored). This is a t-statistic-flavoured momentum measure, so a
  quiet steady climber outranks a loud coin-flip.
- **Observe first**: no trades for the first 16 bars, so scores rest on real
  history instead of the first few noisy hours.
- **Tilt, don't concentrate**: hold the whole universe, weights from a soft
  softmax of the scores (temperature 4), capped at 23.5% per symbol.
- **Cash/downtrend guard**: total exposure floats with the median score across
  the universe, asymmetrically — cut exposure 0.20 per unit of negative
  median score (floor 10% invested), add only 0.08 per unit positive (cap
  100%). When the whole board drifts down, most capital sits in cash; when it
  drifts up, the bot is near fully invested.
- **Trade rarely**: rebalance every 12 hours with a 2.5%-of-equity hysteresis
  band. At 10bp fee + 5bp slippage a side, churn is the surest way to lose to
  buy-and-hold. A late-window catch-up rebalance keeps the trade count safely
  above the 8-trade guardrail.

## Backtest notes (dev window, own simulator + kit grader)

Parameters were chosen from rolling 72-hour windows over the 136-bar dev set
and a return-mirrored twin of it (so the downtrend dev window cannot flatter
the cash guard), preferring flat, robust regions over sharp optima.
Concentrated top-N momentum and 2–6h rebalancing both lost to this slower
tilt in those tests, mostly to fees and whipsaw.

- Kit `grade-local` on the full dev window: **net PnL −906.65 USDC**
  (30 trades, max drawdown 10.6%, guardrails met, byte-identical regrade),
  vs buy-and-hold **−869.34 USDC** on the same window. The dev window is
  136 bars of mostly falling prices; the bot's first deployment happens to
  land badly there.
- Rolling 72h windows (the final window's length), own simulator:
  mean excess over buy-and-hold **+88 USDC** on the dev data (beats it in
  57% of windows) and **−115 USDC** on the mirrored uptrend twin (beats it
  in 37%). Honest summary: the guard earns its keep in falling markets and
  gives some back in rising ones; nothing here is a guaranteed edge.

## Run

`node main.ts` and speak `agent-fun/bars-replay/v1` on stdin/stdout
(hello / batch / done in, one reply per batch out). Node 22.18+ runs the
TypeScript as-is.
