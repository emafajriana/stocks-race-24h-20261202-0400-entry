// Rotation + pulse bot for the tokenized-stocks 24h race (NVDAX, QQQX, SPYX, TSLAX).
//
// Strategy, in prose:
//   Two legs share one book. The CORE leg rotates into the strongest names:
//   every minute it ranks the four symbols by their trailing 240-minute
//   return and buys the top two when both their 240-minute return is above
//   +0.5% and their 60-minute return is above +0.2%, provided the basket's
//   mean 240-minute return is positive — the basket filter keeps the bot in
//   cash on a falling day. A core position is sized at 40% of equity and is
//   held until its close falls 1.2% below the highest close since entry
//   (a trailing stop), so a winner is ridden and a reversal is cut.
//   The PULSE leg buys small $60 bursts on the two volatile names (NVDAX,
//   TSLAX) when their 15-minute return jumps above +0.4% while their
//   60-minute return is still positive; a pulse is sold at +0.5% above its
//   entry close, on the same 1.2% trailing stop, or after 30 bars, whichever
//   comes first. The pulse leg exists to clear the race's 20-trade bar with
//   trades that carry their own edge instead of empty churn.
//   All money math is bigint quote units (micro-USDC); signals are plain
//   ratios of closes. No clock, no environment, no randomness: the same bars
//   always give the same orders.
//
// Protocol: agent-fun/bars-replay/v1 via the kit shim (vendor/makefun-bars.ts).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

// --- tuned constants (from the offline sweep on the kit's dev window) ---
const HIST_BARS = 241; // closes kept per symbol (240 lookback + current)
const CORE_TOP = 2; // how many names the rotation holds
const CORE_ENTRY_R240 = 0.005; // +0.5% trailing 240-min return
const CORE_ENTRY_R60 = 0.002; // +0.2% trailing 60-min return
const CORE_WEIGHT_BPS = 4000; // 40% of equity per core position
const TRAIL_STOP = 0.012; // 1.2% below the peak close since entry
const PULSE_SYMS: Sym[] = ['NVDAX', 'TSLAX'];
const PULSE_ENTRY_R15 = 0.004; // +0.4% trailing 15-min return
const PULSE_SIZE = 60_000_000n; // $60 per pulse, in quote units
const PULSE_TAKE = 0.005; // +0.5% above the entry close
const PULSE_MAX_HOLD = 30; // bars
const MAX_SLIP_BPS = 100; // 1% from the latest close, generous for 1-min bars
const MIN_NOTIONAL = 1_000_000n; // $1, the harness minimum for a buy

type Kind = 'core' | 'pulse';
interface Held {
  kind: Kind;
  entrySeq: number;
  entryClose: bigint;
  peakClose: bigint;
}

// --- per-symbol close history (oldest first), as plain numbers for ratios ---
const closes: Record<Sym, number[]> = {
  NVDAX: [],
  QQQX: [],
  SPYX: [],
  TSLAX: [],
};
const held = new Map<Sym, Held>();

// Trailing return over `n` bars ending at the latest close, or null.
function trail(sym: Sym, n: number): number | null {
  const h = closes[sym];
  if (h.length < n + 1) return null;
  const now = h[h.length - 1];
  const then = h[h.length - 1 - n];
  if (then <= 0) return null;
  return now / then - 1;
}

// --- exits: run first every bar, so a sold name can be re-bought the same bar ---
function planExits(state: BarsState, batch: Batch): OrderInput[] {
  const out: OrderInput[] = [];
  for (const sym of SYMBOLS) {
    const h = held.get(sym);
    if (!h) continue;
    const pos = state.positions.get(sym);
    if (!pos || pos.qty === 0n) {
      held.delete(sym);
      continue;
    }
    const close = state.close(sym);
    if (close === null) continue;
    if (close > h.peakClose) h.peakClose = close;
    const heldBars = state.seq - h.entrySeq;
    // Integer comparison at 0.1% resolution: close < peak * (1 - 1.2%).
    const stopFactor = BigInt(Math.round((1 - TRAIL_STOP) * 1000));
    const stopHit = close * 1000n < h.peakClose * stopFactor;
    let sell = stopHit;
    if (h.kind === 'pulse') {
      // close > entry * (1 + 0.5%).
      const takeFactor = BigInt(Math.round((1 + PULSE_TAKE) * 1000));
      const takeHit = close * 1000n > h.entryClose * takeFactor;
      if (takeHit || heldBars >= PULSE_MAX_HOLD) sell = true;
    }
    if (sell) {
      out.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: MAX_SLIP_BPS });
      held.delete(sym);
    }
  }
  return out;
}

// --- core entries: rotation into the strongest names on a rising basket ---
function planCore(state: BarsState, orders: OrderInput[]): void {
  const scored: { sym: Sym; r240: number; r60: number }[] = [];
  for (const sym of SYMBOLS) {
    const r240 = trail(sym, 240);
    const r60 = trail(sym, 60);
    if (r240 === null || r60 === null) return; // history not built yet
    scored.push({ sym, r240, r60 });
  }
  const basket = scored.reduce((s, x) => s + x.r240, 0) / scored.length;
  if (basket <= 0) return;
  scored.sort((a, b) => b.r240 - a.r240);
  // Equity after this bar's planned sells (their value at the latest close).
  let equity = state.equity;
  for (const o of orders) {
    if (o.side === 'sell') {
      const pos = state.positions.get(o.symbol);
      if (pos) equity -= state.value(o.symbol, pos.qty);
    }
  }
  // Cash left after this reply's buys so far: two 40% buys must not
  // together promise more cash than the account holds.
  let cashLeft = state.cash;
  for (const o of orders) {
    if (o.side === 'buy') cashLeft -= BigInt(o.notional_quote_units);
  }
  for (const pick of scored.slice(0, CORE_TOP)) {
    if (pick.r240 <= CORE_ENTRY_R240 || pick.r60 <= CORE_ENTRY_R60) continue;
    if (held.has(pick.sym)) continue;
    if (orders.some((o) => o.symbol === pick.sym)) continue;
    const spend = (equity * BigInt(CORE_WEIGHT_BPS)) / 10_000n;
    if (spend < MIN_NOTIONAL) continue;
    const notional = spend <= cashLeft ? spend : cashLeft;
    if (notional < MIN_NOTIONAL) continue;
    orders.push({ side: 'buy', symbol: pick.sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS });
    cashLeft -= notional;
  }
}

// --- pulse entries: small bursts on a sharp 15-minute jump ---
const pendingKind = new Map<Sym, { kind: Kind; seq: number }>();

function planPulse(state: BarsState, orders: OrderInput[]): void {
  for (const sym of PULSE_SYMS) {
    if (held.has(sym)) continue;
    if (orders.some((o) => o.symbol === sym)) continue;
    const r15 = trail(sym, 15);
    const r60 = trail(sym, 60);
    if (r15 === null || r60 === null) continue;
    if (r15 <= PULSE_ENTRY_R15 || r60 <= 0) continue;
    // Cash left after this reply's buys so far (core buys come first).
    let cashLeft = state.cash;
    for (const o of orders) {
      if (o.side === 'buy') cashLeft -= BigInt(o.notional_quote_units);
    }
    if (PULSE_SIZE > cashLeft) continue;
    orders.push({ side: 'buy', symbol: sym, notional_quote_units: PULSE_SIZE, max_slippage_bps: MAX_SLIP_BPS });
    pendingKind.set(sym, { kind: 'pulse', seq: state.seq });
  }
}

// Fold the new bars into history and attach kinds to positions that just filled.
function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const bar of batch.bars) {
    const sym = bar.symbol as Sym;
    if (!(sym in closes)) continue;
    closes[sym].push(Number(bar.c));
    if (closes[sym].length > HIST_BARS) closes[sym].shift();
  }
  if (state.warmingUp) return [];
  // Reconcile: a position with no Held entry is a buy that filled last bar.
  for (const sym of SYMBOLS) {
    const pos = state.positions.get(sym);
    const pending = pendingKind.get(sym);
    if (pos && pos.qty > 0n && !held.has(sym)) {
      const close = state.close(sym);
      if (close !== null) {
        held.set(sym, {
          kind: pending?.kind ?? 'core',
          entrySeq: state.seq,
          entryClose: close,
          peakClose: close,
        });
      }
      pendingKind.delete(sym);
    } else if (pending && state.seq - pending.seq > 1) {
      pendingKind.delete(sym); // the buy never filled (rejected)
    }
  }
  if (closes.NVDAX.length < HIST_BARS) return [];
  const orders = planExits(state, batch);
  planCore(state, orders);
  planPulse(state, orders);
  // Remember the kind of every core buy decided now, for the reconcile above.
  for (const o of orders) {
    if (o.side === 'buy' && !pendingKind.has(o.symbol as Sym)) {
      pendingKind.set(o.symbol as Sym, { kind: 'core', seq: state.seq });
    }
  }
  return orders;
}

await runBars({ onBatch });
