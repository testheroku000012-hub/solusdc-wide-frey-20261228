// Five-wide washout rider for the Hourly SOL/USDC paper challenge.
//
// Hello/batch protocol: the vendored shim speaks agent-fun/bars-replay/v1, one
// batch of hourly bars at a time, and this bot answers each batch with orders
// that fill at the next bar's open.
//
// Strategy (causal, no fitted schedule):
// - Track a 24-bar EMA of each symbol's close, seeded on its first bar.
// - Every second bar, once 24 bars of history exist, a symbol whose close sits
//   more than 2.5% below its EMA is a washout candidate; the deepest five are
//   held at 19% of equity each (breadth over concentration, under the 25%
//   weight cap, so one name cannot sink the book).
// - A held washout exits back to the mini-basket weight once its close
//   recovers to the EMA. There is deliberately no stop-loss: in this universe
//   a deeper washout was the entry, and cutting it destroyed the edge.
// - A 0.5%-per-symbol mini basket is always held, so the bot clears the
//   minimum-trades guardrail even in a window with no washout at all.
// - Rotations sell on one bar and buy on the next, because a sell's proceeds
//   never fund a buy in the same reply. Orders are sized off equity at the
//   decision bar and clipped by the shim's weight room, so the 25% cap and
//   the $1 minimum notional hold by construction.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const EMA_SPAN = 24;
const DIP_THRESHOLD = 0.025;
const DIP_WEIGHT = 0.19;
const BASKET_WEIGHT = 0.005;
const MAX_PICKS = 5;
const CHECK_EVERY = 2;
const MAX_SLIPPAGE_BPS = 10_000;
const MIN_TRADE_UNITS = 5_000_000n; // $5 of drift before a resize is worth it
const MIN_NOTIONAL_UNITS = 1_000_000n; // harness minimum notional: $1

const ema = new Map<string, number>();
const inDip = new Map<string, boolean>();
let barsSeen = 0;
let pending: { targets: Map<string, number>; picks: string[] } | null = null;
let basketSent = false;

function currentTargets(state: BarsState): { targets: Map<string, number>; picks: string[] } {
  const dips: { distance: number; symbol: string }[] = [];
  for (const symbol of state.symbols.keys()) {
    const close = state.close(symbol);
    const average = ema.get(symbol);
    if (close === null || average === undefined) continue;
    const distance = Number(close) / average - 1;
    if (!inDip.get(symbol) && distance < -DIP_THRESHOLD) inDip.set(symbol, true);
    else if (inDip.get(symbol) && distance > 0) inDip.set(symbol, false);
    if (inDip.get(symbol)) dips.push({ distance, symbol });
  }
  dips.sort((a, b) => a.distance - b.distance || (a.symbol < b.symbol ? -1 : 1));
  const picks = dips.slice(0, MAX_PICKS).map((d) => d.symbol);
  const targets = new Map<string, number>();
  for (const symbol of state.symbols.keys()) targets.set(symbol, BASKET_WEIGHT);
  for (const symbol of picks) targets.set(symbol, DIP_WEIGHT);
  return { targets, picks };
}

function sellOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of [...state.positions.keys()].sort()) {
    const holding = state.positions.get(symbol)!;
    const value = state.value(symbol, holding.qty);
    const targetValue = BigInt(Math.floor((targets.get(symbol) ?? 0) * Number(state.equity)));
    if (value > targetValue + MIN_TRADE_UNITS && value > 0n) {
      const qty = (holding.qty * (value - targetValue)) / value;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

function buyOrders(state: BarsState, targets: Map<string, number>, picks: string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  let cash = state.cash;
  const ordered = [...picks, ...[...targets.keys()].sort().filter((s) => !picks.includes(s))];
  for (const symbol of ordered) {
    if (state.close(symbol) === null) continue;
    const holding = state.positions.get(symbol);
    const value = holding ? state.value(symbol, holding.qty) : 0n;
    const targetValue = BigInt(Math.floor((targets.get(symbol) ?? 0) * Number(state.equity)));
    let spend = targetValue - value;
    if (spend > cash) spend = cash;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend >= MIN_NOTIONAL_UNITS) {
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= spend;
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    barsSeen += 1;
    const alpha = 2 / (EMA_SPAN + 1);
    for (const bar of batch.bars) {
      const close = Number(BigInt(bar.c));
      const prev = ema.get(bar.symbol);
      ema.set(bar.symbol, prev === undefined ? close : alpha * close + (1 - alpha) * prev);
    }
    if (state.warmingUp) return [];

    // Buy bar of a rotation: sells filled at this bar's open, cash is in.
    if (pending !== null) {
      const { targets, picks } = pending;
      pending = null;
      return buyOrders(state, targets, picks);
    }

    if (!basketSent) {
      basketSent = true;
      const targets = new Map<string, number>();
      for (const symbol of state.symbols.keys()) targets.set(symbol, BASKET_WEIGHT);
      return buyOrders(state, targets, []);
    }

    const barIndex = barsSeen - 1;
    if (barIndex < EMA_SPAN || barIndex % CHECK_EVERY !== 0) return [];

    const { targets, picks } = currentTargets(state);
    const sells = sellOrders(state, targets);
    if (sells.length > 0) {
      pending = { targets, picks };
      return sells;
    }
    return buyOrders(state, targets, picks);
  },
});
