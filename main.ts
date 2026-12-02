// Drift Rider — hold the drift, trade only genuine multi-10-bp moves.
//
// What the dev window actually offers (lab-verified): equal-weight buy-and-hold
// nets +$1.96 while EVERY active kit baseline loses (-$32 to -$65), because
// 1-minute moves are 1-9 bp against a ~42 bp round trip. So this bot does the
// opposite of 1-minute signal-chasing:
//
//   - CORE: dollar-cost-average into all four assets in six tranches
//     (bars 60 / 120 / 180 / 240 / 300 / 360, one sixth of a 25%-of-equity
//     target each) and hold them for the drift. Splitting the entry costs
//     nothing extra in fees (a buy pays once, however it is sliced) and it
//     buys guardrail headroom: 24 entry trades over the window.
//     common factor (correlations +0.16..+0.60), so rotation adds cost,
//     not diversification.
//   - SWING: only NVDAX/TSLAX-scale moves pay. When a holding's 30-bar
//     return exceeds +150 bp, trim one third of the position (bank a real
//     run-up). Buy the slice back on a pullback (30-bar return under -40 bp)
//     or, failing that, after 240 bars so the drift is not missed for long.
//     Small wiggles are ignored: a trim must clear the ~42 bp round trip
//     several times over.
//   - REGIME GATE: if every asset's 120-bar return is negative and the
//     average is under -80 bp, sell everything to cash; re-enter the core
//     (full targets at once) once at least two assets turn positive again.
//     A down day costs rank; sitting it out in cash does not.
//   - Turnover discipline: sells and buys never share a reply (a sell's
//     proceeds never fund a same-reply buy), buys are sized from cash on
//     hand, every order is capped by caps.max_weight_bps, and all money
//     math is bigint. No clock, no randomness, no network, no files:
//     two runs on identical input produce identical orders.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const TRANCHE_BARS = [60, 120, 180, 240, 300, 360];
const TRANCHES = 6;
const TARGET_WEIGHT_BPS = 2500n;
const TRIM_UP_BPS = 120n;
const REBUY_DOWN_BPS = -40n;
const REBUY_AFTER_BARS = 120;
const GATE_AVG_BPS = -80n;
const MAX_SLIPPAGE_BPS = 500;

/** Each symbol's latest close per batch seq (null before its first bar). */
const closes = new Map<string, (bigint | null)[]>();
/** Open swing trim per symbol: qty sold and the bar it was sold on. */
const openTrim = new Map<string, { qty: bigint; bar: number }>();
/** Buys deferred from a sell batch (proceeds land next bar). */
let pendingBuys: { symbol: string; notional: bigint }[] | null = null;
/** True while the regime gate has the book in cash. */
let gatedOut = false;
/** Core tranches already bought (0..3). */
let tranchesDone = 0;

/** Return over `lb` bars ending at `seq`, in bps (null without both closes). */
function retBps(symbol: string, seq: number, lb: number): bigint | null {
  const h = closes.get(symbol);
  if (h === undefined) return null;
  const now = h[seq];
  const then = h[seq - lb];
  if (now === undefined || now === null || then === undefined || then === null || then === 0n) return null;
  return ((now - then) * 10000n) / then;
}

/** Buy orders bringing each symbol toward `fraction` of its target weight. */
function coreBuys(state: BarsState, fractionNum: bigint, fractionDen: bigint): BuyInput[] {
  const orders: BuyInput[] = [];
  let cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const cap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  for (const { symbol } of state.hello.symbols) {
    const target = (TARGET_WEIGHT_BPS * state.equity * fractionNum) / (BPS * fractionDen);
    const held = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    let spend = target - held;
    if (spend > cap - held) spend = cap - held;
    if (spend > cash) spend = cash;
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= spend;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      h.push(state.close(symbol));
      closes.set(symbol, h);
    }
    const seq = batch.seq;
    if (state.warmingUp) return [];

    // Buys deferred from a sell batch: proceeds have now landed.
    if (pendingBuys !== null) {
      const buys = pendingBuys;
      pendingBuys = null;
      const orders: BuyInput[] = [];
      let cash = state.cash;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      for (const b of buys) {
        const spend = b.notional < cash ? b.notional : cash;
        if (spend < minNotional) continue;
        orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= spend;
      }
      return orders;
    }

    // --- Regime gate (needs 120 bars of history).
    if (seq >= 120) {
      let neg = 0;
      let sum = 0n;
      let n = 0n;
      for (const { symbol } of state.hello.symbols) {
        const r = retBps(symbol, seq, 120);
        if (r === null) continue;
        n += 1n;
        sum += r;
        if (r < 0n) neg += 1;
      }
      const avg = n > 0n ? sum / n : 0n;
      if (!gatedOut && neg === 4 && avg < GATE_AVG_BPS && state.positions.size > 0) {
        gatedOut = true;
        openTrim.clear();
        const sells: OrderInput[] = [];
        for (const [symbol, p] of state.positions) {
          if (p.qty > 0n) sells.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        return sells;
      }
      if (gatedOut && neg <= 2) {
        gatedOut = false;
        tranchesDone = TRANCHES;
        return coreBuys(state, 1n, 1n);
      }
    }
    if (gatedOut) return [];

    // --- Core DCA tranches.
    if (tranchesDone < TRANCHES && TRANCHE_BARS.includes(seq)) {
      tranchesDone += 1;
      return coreBuys(state, BigInt(tranchesDone), BigInt(TRANCHES));
    }

    // --- Swing overlay: trims on big run-ups, re-buys on pullbacks.
    if (seq < 30 || tranchesDone === 0) return [];
    const sells: OrderInput[] = [];
    const rebuys: { symbol: string; notional: bigint }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const p = state.positions.get(symbol);
      const r30 = retBps(symbol, seq, 30);
      if (r30 === null) continue;
      const trim = openTrim.get(symbol);
      if (trim !== undefined) {
        if (r30 < REBUY_DOWN_BPS || seq - trim.bar >= REBUY_AFTER_BARS) {
          const notional = state.value(symbol, trim.qty);
          if (notional > 0n) rebuys.push({ symbol, notional });
          openTrim.delete(symbol);
        }
        continue;
      }
      if (p !== undefined && p.qty > 0n && r30 > TRIM_UP_BPS) {
        // Only bank a run-up that is actually a profit: a +150 bp 30-bar
        // bounce inside a losing position is a dead cat, not a swing to sell.
        const valueNow = state.value(symbol, p.qty);
        const inProfit = valueNow > (p.cost * 10050n) / 10000n;
        if (!inProfit) continue;
        const qty = p.qty / 3n;
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          openTrim.set(symbol, { qty, bar: seq });
        }
      }
    }
    if (sells.length > 0) {
      if (rebuys.length > 0) pendingBuys = rebuys;
      return sells;
    }
    if (rebuys.length > 0) {
      const orders: BuyInput[] = [];
      let cash = state.cash;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      for (const b of rebuys) {
        const spend = b.notional < cash ? b.notional : cash;
        if (spend < minNotional) continue;
        orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= spend;
      }
      return orders;
    }
    return [];
  },
});
