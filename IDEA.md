# Idea — Pump.fun 6H Paper Sprint (Dec 14)

Task: deterministic paper-trading bot on the `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`), 10 SOL paper capital, max 5
open positions, max order 100 bps of a coin's real SOL reserve, no shorts.
Top 10 bots beating the house baseline share $2.00. Guardrail: at least 20
distinct coins round-tripped at >= 0.01 SOL, max drawdown <= 50%.

## Strategy

- The 1%-of-reserve order cap is the binding constraint: a meaningful
  0.12–0.30 SOL ticket needs a curve holding roughly 14–72 SOL of real
  reserve. That band also screens out the freshest rugs, so entries only
  come from it.
- Entry filters, all from the last ~200 slots of trade flow: net buy flow
  above a threshold, at least 5 distinct buyers, no buyer above 45% of buy
  volume, reserve trending up but not vertical (< +60% over the window),
  and reserves no more than 60 slots stale.
- Exits are mechanical: +40% take-profit, trailing stop (arms at +18%,
  exits on 12 points of giveback), −16% stop-loss, momentum-decay exit,
  40-minute soft and 80-minute hard time stops, 3000-slot rebuy cooldown,
  at most 2 entries per mint.
- Pacing: distinct-coin progress is compared with clock progress; lagging
  relaxes the entry filters in two tiers (lower reserve floor, fewer
  buyers, less net flow). Past 85% of the window, small 0.05 SOL
  qualifying round trips top up the distinct count, and past 94% the bot
  flattens everything itself.
- Drawdown brake, far under the 50% guardrail: size × 0.6 at 10%
  drawdown, no normal entries at 18%, flatten at 28%.

## Determinism and verification

No clock, no environment, no `Math.random`; time is batch slots only and
candidates sort by (score desc, mint asc). A synthetic 300-batch protocol
stream (30 mints, random flow) run twice produces byte-identical replies
with 30 orders placed; a crafted position-crash stream triggers the
stop-loss sell. `vendor/makefun-bot.ts` is the kit's SDK shim, copied
unchanged.
