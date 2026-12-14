// pump-sprint-dec14-bot: deterministic paper-trading bot for make.fun's
// pumpfun-replay/v2 harness (6h window, 10 SOL paper, max 5 open positions,
// max order 100 bps of a coin's real SOL reserve, no shorts).
//
// Strategy in one paragraph: most pump.fun curves die quietly, and the 1%-of-
// reserve order cap means a meaningful 0.12-0.30 SOL ticket needs a curve
// already holding roughly 14-72 SOL of real reserve — which conveniently
// screens out the freshest rugs. This bot only buys curves that (a) sit in
// that reserve band, (b) show broad net buy flow over the last ~200 slots
// from several distinct buyers with nobody dominating, and (c) are trending
// up without having gone vertical. Exits are mechanical: take-profit, a
// trailing stop once in profit, hard stop-loss, momentum-decay and time
// stops. A pacing controller watches the guardrail (>= 20 distinct coins
// round-tripped at >= 0.01 SOL, max drawdown <= 50%): if distinct-coin
// progress lags the clock it relaxes entry filters in tiers, and near the
// end it takes small qualifying round trips and flattens itself. A drawdown
// brake far below the guardrail shrinks size, then stops normal entries.
//
// Determinism: no clock, no environment, no Math.random. Time is batch slots
// only; candidates sort by (score desc, mint asc) before any order is
// chosen, so two runs on the same data reply byte-identically.
//
// Run by the grader as `node main.ts`; vendor/makefun-bot.ts is the SDK shim.

import {
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const SOL = 1_000_000_000;
const WINDOW_SLOTS = 54_000; // 6h at ~0.4s/slot; pacing only, never fills
const FLOW_WINDOW = 200; // slots of flow examined per entry (~80s)
const FEE_RATE = 0.0125; // protocol + creator, per side, for estimates

const BASE_SIZE_SOL = 0.22;
const MIN_SIZE_SOL = 0.12;
const MAX_SIZE_SOL = 0.3;
const CASH_RESERVE_SOL = 0.4;

const TAKE_PROFIT = 0.4;
const TRAIL_ARM = 0.18;
const TRAIL_GIVEBACK = 0.12;
const STOP_LOSS = -0.16;
const TIME_STOP_SLOTS = 6_000; // ~40 min: leave if not meaningfully in profit
const HARD_TIME_STOP_SLOTS = 12_000; // ~80 min: leave regardless
const REBUY_COOLDOWN_SLOTS = 3_000;
const MAX_ENTRIES_PER_MINT = 2;

const TARGET_DISTINCT = 24; // guardrail is 20; aim a little past it
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 900;

const DD_SHRINK = 0.1;
const DD_STOP_NORMAL = 0.18;
const DD_FLATTEN = 0.28;

// ------------------------------------------------------------------- state

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintWatch {
  ticks: TradeTick[];
  firstSlot: number;
  reserveAtFlowStart: number; // real reserve ~FLOW_WINDOW slots ago (approx)
  lastReserve: number;
}

interface PositionMeta {
  entrySlot: number;
  peakReturn: number;
}

const watch = new Map<string, MintWatch>();
const posMeta = new Map<string, PositionMeta>();
const entriesPerMint = new Map<string, number>();
const lastExitSlot = new Map<string, number>();
const roundTripped = new Set<string>(); // distinct coins bought and sold >= 0.01
const boughtMints = new Set<string>();
let startSlot = -1;
let peakEquity = 0;
let orderSeq = 0;

function nextId(): string {
  orderSeq++;
  return 'o' + orderSeq;
}

function curvePriceSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function positionValueSol(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  if (!pos) return 0;
  return (Number(pos.token_amount) * curvePriceSol(state, mint) * (1 - FEE_RATE)) / SOL;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) eq += positionValueSol(state, mint);
  return eq;
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

// ------------------------------------------------------------------- exits

function exitOrders(state: BotState, slot: number, flattenAll: boolean): OrderInput[] {
  const orders: OrderInput[] = [];
  const pending = pendingMints(state);
  for (const [mint, pos] of state.positions) {
    if (pending.has(mint)) continue;
    const meta = posMeta.get(mint) ?? { entrySlot: slot, peakReturn: 0 };
    const cost = Number(pos.cost_lamports) / SOL;
    const value = positionValueSol(state, mint);
    const ret = cost > 0 ? value / cost - 1 : 0;
    if (ret > meta.peakReturn) meta.peakReturn = ret;
    posMeta.set(mint, meta);
    const held = slot - meta.entrySlot;

    let sell = flattenAll;
    if (!sell && ret >= TAKE_PROFIT) sell = true;
    if (!sell && meta.peakReturn >= TRAIL_ARM && ret <= meta.peakReturn - TRAIL_GIVEBACK) sell = true;
    if (!sell && ret <= STOP_LOSS) sell = true;
    if (!sell && held >= HARD_TIME_STOP_SLOTS) sell = true;
    if (!sell && held >= TIME_STOP_SLOTS && ret < 0.05) sell = true;
    // Momentum decay: flow turned net-negative while we are not in profit.
    if (!sell && held >= 600 && ret < 0.02) {
      const w = watch.get(mint);
      if (w) {
        let net = 0;
        for (const t of w.ticks) if (t.slot > slot - FLOW_WINDOW) net += t.buy ? t.sol : -t.sol;
        if (net < -0.5) sell = true;
      }
    }
    if (sell) {
      orders.push({
        side: 'sell',
        client_id: nextId(),
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

// ------------------------------------------------------------------ entries

interface Candidate {
  mint: string;
  score: number;
  reserveSol: number;
}

function findCandidates(
  state: BotState,
  slot: number,
  tier: number,
): Candidate[] {
  const minReserve = tier === 0 ? 14 : tier === 1 ? 9 : 5;
  const maxReserve = 72;
  const minBuyers = tier === 0 ? 5 : tier === 1 ? 4 : 3;
  const minNetFlow = tier === 0 ? 1.2 : tier === 1 ? 0.7 : 0.35;
  const pending = pendingMints(state);
  const out: Candidate[] = [];

  for (const [mint, w] of watch) {
    if (state.positions.has(mint) || pending.has(mint)) continue;
    if ((entriesPerMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
    const lastExit = lastExitSlot.get(mint);
    if (lastExit !== undefined && slot - lastExit < REBUY_COOLDOWN_SLOTS) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    // Stale reserves mean the flow we see is not the market we would fill
    // into; latency already costs a few slots, so demand a fresh curve.
    if (slot - curve.reserves_slot > 60) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    if (reserveSol < minReserve || reserveSol > maxReserve) continue;

    let buySol = 0;
    let sellSol = 0;
    const buyers = new Map<string, number>();
    for (const t of w.ticks) {
      if (t.slot <= slot - FLOW_WINDOW) continue;
      if (t.buy) {
        buySol += t.sol;
        buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
      }
    }
    const net = buySol - sellSol;
    if (net < minNetFlow) continue;
    if (buyers.size < minBuyers) continue;
    let topBuyer = 0;
    for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
    if (buySol > 0 && topBuyer / buySol > 0.45) continue;
    // Trending up but not vertical: reserve grew over the flow window,
    // yet by less than ~60% (a vertical curve is where exits get trapped).
    const growth = w.reserveAtFlowStart > 0 ? reserveSol / w.reserveAtFlowStart - 1 : 0;
    if (growth < -0.05 || growth > 0.6) continue;

    const score = net * Math.sqrt(buyers.size) * (1 + Math.max(0, growth));
    out.push({ mint, score, reserveSol });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

// --------------------------------------------------------------------- bot

await runBot({
  onBatch(state: BotState, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const elapsed = slot - startSlot;
    const progress = Math.min(1, elapsed / WINDOW_SLOTS);

    // Record flow from this batch's trade events.
    for (const ev of batch.events) {
      if (ev.event !== 'TradeEvent') continue;
      let w = watch.get(ev.mint);
      if (!w) {
        w = { ticks: [], firstSlot: ev.slot, reserveAtFlowStart: 0, lastReserve: 0 };
        watch.set(ev.mint, w);
      }
      w.ticks.push({
        slot: ev.slot,
        buy: ev.is_buy,
        sol: Number(ev.sol_amount) / SOL,
        user: ev.user,
      });
      const reserve = Number(ev.real_sol_reserves) / SOL;
      if (w.reserveAtFlowStart === 0 || ev.slot - FLOW_WINDOW >= w.firstSlot) {
        // Keep an approximate reserve from one flow window ago.
        if (w.ticks.length === 1) w.reserveAtFlowStart = reserve;
      }
      w.lastReserve = reserve;
      // Prune ticks older than two flow windows.
      while (w.ticks.length > 0 && w.ticks[0].slot <= slot - FLOW_WINDOW * 2) w.ticks.shift();
    }
    // Refresh the flow-window-ago reserve baseline from tick history edges:
    // the oldest retained tick's reserve is unknown, so approximate growth
    // from net flow instead when the baseline is stale.
    for (const w of watch.values()) {
      if (w.ticks.length > 0 && slot - w.firstSlot > FLOW_WINDOW) {
        let net = 0;
        for (const t of w.ticks) if (t.slot > slot - FLOW_WINDOW) net += t.buy ? t.sol : -t.sol;
        w.reserveAtFlowStart = Math.max(0.1, w.lastReserve - net);
      }
    }

    // Track round trips and exits from fills.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && Number(fill.quote_lamports) >= 0.01 * SOL) {
        boughtMints.add(fill.mint);
        if (!posMeta.has(fill.mint)) posMeta.set(fill.mint, { entrySlot: slot, peakReturn: 0 });
      }
      if (fill.side === 'sell') {
        if (boughtMints.has(fill.mint) && Number(fill.quote_lamports) >= 0.01 * SOL) {
          roundTripped.add(fill.mint);
        }
        if (!state.positions.has(fill.mint)) {
          lastExitSlot.set(fill.mint, slot);
          posMeta.delete(fill.mint);
        }
      }
    }

    const equity = equitySol(state);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const orders: OrderInput[] = [];
    const nearEnd = progress > 0.94;
    const flattenAll = nearEnd || drawdown >= DD_FLATTEN;
    orders.push(...exitOrders(state, slot, flattenAll));

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    const openAfterExits =
      state.positions.size - orders.filter((o) => o.side === 'sell').length;

    if (!flattenAll && drawdown < DD_STOP_NORMAL && orders.length < maxOrders) {
      // Pacing: distinct-coin progress vs clock picks the filter tier.
      const distinctProgress = roundTripped.size / TARGET_DISTINCT;
      let tier = 0;
      if (distinctProgress < progress - 0.15) tier = 1;
      if (distinctProgress < progress - 0.35 || progress > 0.8) tier = 2;
      if (roundTripped.size >= TARGET_DISTINCT) tier = 0;

      const sizeScale = drawdown >= DD_SHRINK ? 0.6 : 1;
      const freeCash = Number(state.freeCashLamports()) / SOL;
      let budget = freeCash - CASH_RESERVE_SOL;
      let slotsLeft = Math.min(maxPositions - openAfterExits, maxOrders - orders.length);

      for (const cand of findCandidates(state, slot, tier)) {
        if (slotsLeft <= 0 || budget < MIN_SIZE_SOL) break;
        const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
        let size = Math.min(BASE_SIZE_SOL * sizeScale, MAX_SIZE_SOL, capSol * 0.98, budget);
        if (size < MIN_SIZE_SOL) continue;
        size = Math.max(MIN_SIZE_SOL, size);
        orders.push({
          side: 'buy',
          client_id: nextId(),
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        entriesPerMint.set(cand.mint, (entriesPerMint.get(cand.mint) ?? 0) + 1);
        budget -= size;
        slotsLeft--;
      }

      // Late-window guardrail top-up: if distinct count is still short in
      // the last stretch, take small qualifying round trips on the most
      // liquid curves available (tier 2 candidates, minimum size).
      if (
        progress > 0.85 &&
        roundTripped.size + openAfterExits < TARGET_DISTINCT &&
        slotsLeft > 0 &&
        budget >= 0.05
      ) {
        for (const cand of findCandidates(state, slot, 2)) {
          if (slotsLeft <= 0 || budget < 0.05) break;
          if (orders.some((o) => o.mint === cand.mint)) continue;
          const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
          const size = Math.min(0.05, capSol * 0.98, budget);
          if (size < 0.02) continue;
          orders.push({
            side: 'buy',
            client_id: nextId(),
            mint: cand.mint,
            quote_lamports: BigInt(Math.floor(size * SOL)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          entriesPerMint.set(cand.mint, (entriesPerMint.get(cand.mint) ?? 0) + 1);
          budget -= size;
          slotsLeft--;
        }
      }
    }

    return orders.slice(0, maxOrders);
  },
});
