// Momentum Rotation Rider — adaptive momentum + relative-strength rotation.
//
// Idea: the four xStocks move in slow, multi-hour legs (NVDAX/TSLAX swing several
// percent over a day while SPYX barely moves). This bot ranks the universe every
// minute on a volatility-adjusted multi-horizon momentum score, holds only the
// top 1-2 names, and rotates when the ranking changes — not on a fixed clock.
// Entries are confirmed over two consecutive bars (a one-minute blip never
// rotates the book); exits are immediate (a broken trend or a drawdown from the
// position's peak gets out now). Capital follows signal strength: the target
// weight of each holding scales with its score and with overall exposure, which
// shrinks toward cash when breadth collapses, so a broad sell-off leaves the
// bot in cash instead of holding losers. Partial exits trim a holding whose
// momentum has decayed to less than half its entry strength.
//
// All money math is bigint. All caps, fees and minima are read from hello at
// runtime. No clock, no randomness, no network, no files: two runs on identical
// input produce identical orders.
//
//   - Score: for each symbol, returns over 30 / 120 / 360 bars, weighted
//     2 / 3 / 5, divided by (1 + mean-absolute-1m-return over 120 bars / 8),
//     so a quiet asset needs a genuinely large move to outrank a volatile one.
//   - Enter: score above ENTER_SCORE, top 2 by score, confirmed 2 bars in a
//     row, and the incoming name must beat the weakest holding by MARGIN.
//   - Exit now: score below 0, position value 200 bps under its peak, or the
//     regime gate (no symbol with a positive 120-bar return and the best
//     score below ENTER_SCORE) — everything goes to cash.
//   - Trim: score decayed below 40% of its entry score while still held —
//     sell half the position.
//   - Sizing: exposure 100% / 85% / 60% of equity by best score, split across
//     the targets in proportion to score, each capped at caps.max_weight_bps.
//     A sell's proceeds never fund a buy in the same reply: sells go out on
//     one batch, the buys on the next.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK_SHORT = 30;
const LOOKBACK_MID = 120;
const LOOKBACK_LONG = 360;
const VOL_WINDOW = 120;
const MAX_HOLDINGS = 2;
const ENTER_SCORE = 60n;
const STRONG_SCORE = 150n;
const MID_SCORE = 100n;
const MARGIN = 25n;
const CONFIRM_BARS = 2;
const EXIT_DD_BPS = 200n;
const TRIM_FRACTION_NUM = 40n;
const TRIM_FRACTION_DEN = 100n;
const MAX_SLIPPAGE_BPS = 500;

/** Each symbol's latest close per batch seq (null before its first bar). */
const closes = new Map<string, (bigint | null)[]>();
/** Peak mark-to-market value of each open position, in quote units. */
const peakValue = new Map<string, bigint>();
/** Score at the batch the position was entered, for decay trims. */
const entryScore = new Map<string, bigint>();
/** Targets chosen on a sell batch, to buy on the next batch once proceeds land. */
let pendingBuys: string[] | null = null;
/** Rotation candidate awaiting confirmation, with consecutive-bar count. */
let pendingWant: string[] | null = null;
let pendingCount = 0;

/** Return over `lb` bars ending at `seq`, in bps (null without both closes). */
function retBps(symbol: string, seq: number, lb: number): bigint | null {
  const h = closes.get(symbol);
  if (h === undefined) return null;
  const now = h[seq];
  const then = h[seq - lb];
  if (now === undefined || now === null || then === undefined || then === null || then === 0n) return null;
  return ((now - then) * 10000n) / then;
}

/** Mean absolute 1-minute return over the last VOL_WINDOW bars, in bps. */
function meanAbsRetBps(symbol: string, seq: number): bigint {
  const h = closes.get(symbol);
  if (h === undefined) return 0n;
  let sum = 0n;
  let n = 0n;
  for (let i = seq; i > seq - VOL_WINDOW && i > 0; i--) {
    const a = h[i];
    const b = h[i - 1];
    if (a === undefined || a === null || b === undefined || b === null || b === 0n) continue;
    const d = a > b ? a - b : b - a;
    sum += (d * 10000n) / b;
    n += 1n;
  }
  return n === 0n ? 0n : sum / n;
}

/** Volatility-adjusted multi-horizon momentum score, or null without history. */
function score(symbol: string, seq: number): bigint | null {
  const r30 = retBps(symbol, seq, LOOKBACK_SHORT);
  const r120 = retBps(symbol, seq, LOOKBACK_MID);
  const r360 = retBps(symbol, seq, LOOKBACK_LONG);
  if (r30 === null || r120 === null || r360 === null) return null;
  const weighted = (2n * r30 + 3n * r120 + 5n * r360) / 10n;
  const vol = meanAbsRetBps(symbol, seq);
  return (weighted * 8n) / (8n + vol);
}

/** Ranked candidates above the entry threshold, best first. */
function ranked(state: BarsState, seq: number): { symbol: string; score: bigint }[] {
  const out: { symbol: string; score: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(symbol, seq);
    if (s !== null && s > ENTER_SCORE) out.push({ symbol, score: s });
  }
  out.sort((a, b) => (a.score > b.score ? -1 : a.score < b.score ? 1 : 0));
  return out;
}

/** Same set, order-insensitive. */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((s) => b.includes(s));
}

/** Exposure in bps of equity, from the best score. */
function exposureBps(best: bigint): bigint {
  if (best >= STRONG_SCORE) return 10000n;
  if (best >= MID_SCORE) return 8500n;
  return 6000n;
}

/** Target quote value for each target symbol, capped by max weight. */
function targets(state: BarsState, cands: { symbol: string; score: bigint }[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  if (cands.length === 0) return out;
  const total = cands.reduce((s, c) => s + (c.score > 0n ? c.score : 0n), 0n);
  if (total <= 0n) return out;
  const budget = (state.equity * exposureBps(cands[0]!.score)) / BPS;
  const cap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  for (const c of cands) {
    const share = (budget * c.score) / total;
    out.set(c.symbol, share < cap ? share : cap);
  }
  return out;
}

/** Buy orders bringing holdings toward `want` values, using cash on hand only. */
function buyOrders(state: BarsState, want: Map<string, bigint>): BuyInput[] {
  const orders: BuyInput[] = [];
  let cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const [symbol, value] of want) {
    const held = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    if (value <= held) continue;
    let spend = value - held;
    if (spend > cash) spend = cash;
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= spend;
  }
  return orders;
}

/** Full-exit sells for every held symbol in `symbols`. */
function sellAll(state: BarsState, symbols: Iterable<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const p = state.positions.get(symbol);
    if (p !== undefined && p.qty > 0n) {
      orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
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
    if (state.warmingUp || seq < LOOKBACK_LONG || seq < state.warmupBars) return [];

    // Refresh peak values for open positions.
    for (const [symbol, p] of state.positions) {
      const v = state.value(symbol, p.qty);
      const peak = peakValue.get(symbol) ?? 0n;
      if (v > peak) peakValue.set(symbol, v);
    }

    // Buys deferred from a sell batch: proceeds have now landed.
    if (pendingBuys !== null) {
      const want = pendingBuys;
      pendingBuys = null;
      const cands = ranked(state, seq)
        .filter((c) => want.includes(c.symbol))
        .slice(0, MAX_HOLDINGS);
      if (cands.length === 0) return [];
      const buys = buyOrders(state, targets(state, cands));
      for (const b of buys) {
        const s = cands.find((c) => c.symbol === b.symbol)?.score;
        if (s !== undefined) entryScore.set(b.symbol, s);
      }
      return buys;
    }

    const cands = ranked(state, seq);
    const want = cands.slice(0, MAX_HOLDINGS).map((c) => c.symbol);
    const scoreBy = new Map(cands.map((c) => [c.symbol, c.score]));
    const held = [...state.positions.keys()];

    // --- Immediate exits: broken trend, peak drawdown, decay trim, regime gate.
    const breadth = state.hello.symbols.reduce((n, { symbol }) => {
      const r = retBps(symbol, seq, LOOKBACK_MID);
      return n + (r !== null && r > 0n ? 1 : 0);
    }, 0);
    const regimeOk = breadth > 0 || (cands.length > 0 && cands[0]!.score >= STRONG_SCORE);
    const exits: string[] = [];
    const trims: OrderInput[] = [];
    if (!regimeOk && held.length > 0) {
      exits.push(...held);
    } else {
      for (const symbol of held) {
        const s = score(symbol, seq);
        const v = state.value(symbol, state.positions.get(symbol)!.qty);
        const peak = peakValue.get(symbol) ?? v;
        const dd = peak > 0n ? ((peak - v) * 10000n) / peak : 0n;
        if (s === null || s < 0n || dd >= EXIT_DD_BPS) {
          exits.push(symbol);
        } else {
          const es = entryScore.get(symbol);
          if (es !== undefined && s < 80n && s * TRIM_FRACTION_DEN < es * TRIM_FRACTION_NUM) {
            const qty = state.positions.get(symbol)!.qty;
            const half = qty / 2n;
            if (half > 0n) trims.push({ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
    }
    if (exits.length > 0) {
      const keep = want.filter((s) => !exits.includes(s));
      pendingBuys = keep.length > 0 ? keep : null;
      pendingWant = null;
      pendingCount = 0;
      for (const s of exits) {
        peakValue.delete(s);
        entryScore.delete(s);
      }
      return sellAll(state, exits);
    }
    if (trims.length > 0) return trims;

    // --- Rotation: only on a confirmed, material ranking change.
    const staying = held.filter((s) => want.includes(s));
    if (sameSet(held, want)) {
      // No rotation, but resize holdings toward their score-based targets.
      if (staying.length === 0) return [];
      const t = targets(state, cands.filter((c) => staying.includes(c.symbol)));
      const buys = buyOrders(state, t);
      // Record entry scores for any newly topped-up holding.
      for (const b of buys) {
        const s = scoreBy.get(b.symbol);
        if (s !== undefined && !entryScore.has(b.symbol)) entryScore.set(b.symbol, s);
      }
      return buys;
    }
    if (pendingWant !== null && sameSet(pendingWant, want)) {
      pendingCount += 1;
    } else {
      pendingWant = want;
      pendingCount = 1;
    }
    if (pendingCount < CONFIRM_BARS) return [];
    // Materiality: the best incoming name must beat the weakest holding by MARGIN,
    // unless the book is empty (first entry) or a holding already left the ranking.
    const weakestHeld = held
      .map((s) => scoreBy.get(s) ?? score(s, seq) ?? 0n)
      .reduce((m, s) => (s < m ? s : m), 1000000n);
    const bestIncoming = want
      .filter((s) => !held.includes(s))
      .map((s) => scoreBy.get(s) ?? 0n)
      .reduce((m, s) => (s > m ? s : m), 0n);
    if (held.length > 0 && staying.length === held.length && bestIncoming - weakestHeld < MARGIN) {
      return [];
    }
    pendingWant = null;
    pendingCount = 0;
    const leaving = held.filter((s) => !want.includes(s));
    const t = targets(state, cands);
    if (leaving.length === 0) {
      const buys = buyOrders(state, t);
      for (const b of buys) {
        const s = scoreBy.get(b.symbol);
        if (s !== undefined) entryScore.set(b.symbol, s);
      }
      return buys;
    }
    pendingBuys = want;
    for (const s of leaving) {
      peakValue.delete(s);
      entryScore.delete(s);
    }
    return sellAll(state, leaving);
  },
});
