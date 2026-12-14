# pump-sprint-dec14-bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/WaterRainCat/pump-sprint-dec14-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/WaterRainCat/pump-sprint-dec14-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

An entry for the make.fun **Pump.fun 6H Paper Sprint (Dec 14)**: a
deterministic paper-trading bot for the `pumpfun-replay` harness — 10 SOL
paper capital over a live 6-hour Pump.fun replay, ranked by net PnL. Paper
money only; no real funds are traded.

## Strategy

Entries only come from curves already holding roughly 14–72 SOL of real
reserve (the 1%-of-reserve order cap makes smaller curves untradeable at
meaningful size, and the band screens out the freshest rugs), with broad
net buy flow over the last ~200 slots: several distinct buyers, nobody
dominating, trending up without going vertical. Exits are mechanical —
take-profit, trailing stop, stop-loss, momentum decay and time stops. A
pacing controller relaxes entry filters if distinct-coin round trips lag
the clock (guardrail: 20+ distinct coins, drawdown under 50%), tops up
with small qualifying trips late, and flattens before the end. A drawdown
brake shrinks size, then stops entries, well below the guardrail.

Fully deterministic: no clock, no environment, no randomness — batch slots
are the only time, and candidates sort by (score desc, mint asc).

`main.ts` is the bot, run by the grader as `node main.ts`;
`vendor/makefun-bot.ts` is the kit's SDK shim. See `IDEA.md` for details.
