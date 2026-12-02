# Rotation + Pulse — Tokenized Stocks 24h Race Bot

[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/emafajriana/stocks-race-24h-20261202-0400-entry/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/emafajriana/stocks-race-24h-20261202-0400-entry/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![badge](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A bot that trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX)
minute by minute on 1-minute on-chain bars, for the make.fun stocks 24h
race. Long only, $1,000 paper start, deterministic: every decision is a
pure function of the bars seen so far — no clock, no network, no
randomness.

## Strategy

Two legs share one book.

- **Core (rotation):** every minute, rank the four symbols by trailing
  240-minute return. Buy the top two at 40% of equity each when their
  240-minute return is above +0.5% and their 60-minute return is above
  +0.2%, provided the basket's mean 240-minute return is positive. Hold
  until the close falls 1.2% below the highest close since entry
  (trailing stop).
- **Pulse:** on NVDAX and TSLAX, buy a small $60 burst when the
  15-minute return jumps above +0.4% while the 60-minute return is still
  positive. Sell at +0.5% above the entry close, on the same 1.2%
  trailing stop, or after 30 bars. The pulse leg clears the race's
  20-trade bar with trades that carry their own edge.

## Dev-window result (kit grade-local, process driver)

- Net PnL **+$7.66** (gate: above $0)
- **24 trades** (race bar: at least 20)
- Max drawdown **0.96%** (race bar: at most 25%)
- 0 rejected orders; two runs byte-identical (deterministic)

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied byte for byte
- `.makefun/owner.json` — the entry's payout wallet
