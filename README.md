# Pump.fun 6H Paper Bot Sprint — Flow-Confirmed Launch Sniper

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/sw897636-web/pump-fun-6h-paper-bot-sprint-20261208/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/sw897636-web/pump-fun-6h-paper-bot-sprint-20261208/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on make.fun. It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding curves (`pumpfun-replay/v2`), ranked by net PnL. Paper money only — no real funds are traded.

## Strategy in one paragraph

Most of a new coin's first burst is already over by the time an order fills
two slots after the decision, so chasing jumps loses. This bot buys a fresh
coin only when real money is still flowing in behind the launch — at least
2 SOL of net buying over the last 10 slots from at least 2 distinct buyers —
after a rug filter (creator has not sold, creator's own buys in the create
slot total at most 2.5 SOL, at most 3 distinct other buyers). It buys once,
0.05 SOL, only while the coin is at most 10 slots old and the curve already
holds at least 3 SOL of real reserve, so the 1%-of-reserve size cap still
lets a meaningful order through. Buys use tight 300 bps slippage: when the
price jumps against us during the two-slot latency the order is refused
instead of filled at the top. It sells the whole position at +30% over cost,
at −25% under cost, when the creator sells, or after 60 slots held. A
take-profit exit keeps tight slippage; a stop, timeout or creator-sell exit
goes out wide open, because then getting out matters more than the price.
No adds, no partial sales, no re-entry: one shot per coin, then done.

## Local results (dev window, `grade-local --driver process`)

- Net PnL: **−0.200 SOL** (−2.0% of the 10 SOL paper capital)
- Fills: 168 across 84 distinct coins (all 84 with ≥0.01 SOL round trips)
- Max drawdown: 2.4% — far inside the 50% guardrail, so the entry meets the
  minimum bar (≥20 coins, ≤50% drawdown)
- Fees paid: 0.092 SOL
- Top 3 coins made 34% of the gross gains; net PnL without them is −0.289 SOL

The dev window is one small, old sample and the final is graded on 6 hours
of fresh chain data, so the dev score is a robustness check, not a forecast:
see the stress summary below.

## Stress test (`grade-local --stress`, 20 rebuilt copies)

(Recorded from the stress run; see the run output for the full line.)

## Files

- `main.ts` — the bot. TypeScript, runs as-is on Node 22.18+ (`node main.ts`).
  It speaks `agent-fun/replay/v2` on stdin/stdout through the vendored shim.
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied byte for byte.
- `LICENSE` — MIT.

## Determinism

The bot is a pure function of the batches the harness sends: no clock, no
randomness, no network, no environment reads. Maps are iterated in insertion
order, which the batch stream fixes, so two executions of the same input
produce byte-identical action logs (verified by `grade-local`, which runs the
bot twice).

## Run it

```sh
node main.ts
```

Grade it the way the server does (from the unpacked kit directory; Docker
is the server's driver, `process` runs the same grading on this machine):

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker --bundle <transcripts.tar.gz>
```
