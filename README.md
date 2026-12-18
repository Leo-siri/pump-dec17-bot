# Pump Dec17 Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Leo-siri/pump-dec17-bot/rank.svg)](https://make.fun/)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Leo-siri/pump-dec17-bot/reward.svg)](https://make.fun/)

A deterministic paper-trading bot for the make.fun
[Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/) competition
(`u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123`), built on the
`pumpfun-replay` template. Paper money only; no real funds are traded.
Referral code: `mqzdfvzq`.

## Strategy

Most bonding-curve coins decay and chasing vertical momentum buys the top,
so the bot buys sharp dips in still-liquid coins once buy flow shows the
selling is being absorbed, scalps the bounce, and leaves quickly:

- **Entry** — curve price down 15–50% over roughly the last 700 slots, buy
  flow dominating recent flow, several distinct buyers active, and real SOL
  reserve ≥ 10 SOL so the 1%-of-reserve order cap allows a meaningful order.
  Size is at most 0.30 SOL of the 10 SOL stake; a round-tripped coin is
  never rebought.
- **Exit** — take-profit (+9% mark), stop-loss (−6%), a trailing give-back
  after a +5% peak, staleness, vanishing liquidity, or a hard time stop.
- **Breadth guardrail** — a pace tracker targets 24 distinct round-tripped
  coins (bar: 20, each buy ≥ 0.01 SOL). If strict signals fall behind pace,
  entry criteria relax in two deterministic steps down to small filler buys
  on the most liquid active coin, so breadth is reached early in the window.
- **Drawdown guardrail** — at most 5 concurrent positions, each ≤ 0.30 SOL,
  so even a total loss of every open position is ~15% of capital; size
  halves after an 8% equity dip and non-filler buys stop after 15%.
- **Determinism** — no clock, randomness, or environment reads; candidates
  are ordered by score, then mint address.

## Layout

- `main.ts` — entrypoint; hands the strategy to the replay shim.
- `strategy.ts` — the authored strategy.
- `vendor/makefun-bot.ts` — the make.fun SDK shim, copied from the
  competition kit as its header instructs.
- `test/strategy.test.ts` — unit tests (Node's built-in test runner).
- `.makefun/owner.json` — repository ownership claim file.

## Run / test

```sh
node main.ts            # speaks agent-fun/replay/v2 on stdin/stdout
node --test test/strategy.test.ts   # unit tests
```
