// Polar Night SOL Hourly Sprint — deterministic hourly-bars bot.
//
// Two sleeves, cash otherwise:
//   Ice bounce (mean reversion): RSI(14) <= 30 and the close under the
//     lower Bollinger band (30 bars, 0.8 sigma), with the last 3 bars no
//     worse than -3% and the last 6 no worse than -3% (not in freefall).
//     Sized 24% of equity; exits at +20%, -2.5%, or 20 bars held, then a
//     72-bar cooldown on that symbol so one washout is bought once.
//   Aurora breakout (trend): close above the prior 30-bar Donchian high
//     (at least 12 bars of history) with EMA8 above EMA21. Sized 18%;
//     exits at -3%, a 6% trail once up 3%, EMA8 crossing under EMA21
//     while underwater after 6 bars, or 48 bars held.
//   Pacing probe: from bar 34, if fewer than 10 orders have been sent and
//     nothing else traded that bar, every 8 bars buy the least volatile
//     symbol (12-bar log-return dispersion) at 3%; sold at +1.5%, -2%,
//     or 8 bars. Keeps the entry over the 8-trade guardrail in a flat
//     final window without forcing trades in a live one.
// At most 3 new buys per bar, ice candidates first (deepest RSI first),
// then breakouts (strongest 12-bar drift first). No shorts, no leverage,
// sizes capped by the 25% weight room. Deterministic: no clock, no
// randomness, no network; the vendored kit shim speaks the protocol.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 1000;

interface Held {
  sleeve: 'ice' | 'brk' | 'pace';
  entryPx: number; // USDC per unit, approximated from the fill bar's open
  entryBar: number;
  peak: number;
}

const closes = new Map<string, number[]>();
const lastBarT = new Map<string, number>();
const held = new Map<string, Held>();
const pendingBuy = new Map<string, Held['sleeve']>();
const pendingSell = new Set<string>();
const iceCooldownUntil = new Map<string, number>();
let bar = -1;
let ordersSent = 0;

function emaAt(xs: number[], n: number): number {
  const k = 2 / (n + 1);
  let e = xs[0]!;
  for (let i = 1; i < xs.length; i++) e = xs[i]! * k + e * (1 - k);
  return e;
}

function rsiAt(xs: number[], n = 14): number {
  if (xs.length < 3) return 50;
  let gain = 0;
  let loss = 0;
  const w = Math.min(n, xs.length - 1);
  for (let i = xs.length - w; i < xs.length; i++) {
    const d = xs[i]! - xs[i - 1]!;
    if (d > 0) gain += d; else loss -= d;
  }
  const ag = gain / w;
  const al = loss / w;
  return al === 0 ? 100 : 100 - 100 / (1 + ag / al);
}

function meanSd(xs: number[]): { mean: number; sd: number } {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const varSum = xs.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return { mean, sd: Math.sqrt(varSum / xs.length) };
}

await runBars({
  onBatch(state) {
    bar += 1;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    // Record this bar's closes (prices normalised to USDC per unit).
    for (const s of state.hello.symbols) {
      const latest = state.latest.get(s.symbol);
      if (!latest || lastBarT.get(s.symbol) === latest.t) continue;
      lastBarT.set(s.symbol, latest.t);
      const px = Number(BigInt(latest.c)) / 10 ** s.price_scale;
      const arr = closes.get(s.symbol) ?? [];
      arr.push(px);
      closes.set(s.symbol, arr);
    }
    // Reconcile tracked holdings with the account: a pending buy that now
    // shows as a position filled at this bar's open; a position that is
    // gone was sold.
    for (const sym of [...held.keys()]) {
      if (!state.positions.has(sym)) held.delete(sym);
    }
    for (const [sym, sleeve] of [...pendingBuy.entries()]) {
      if (state.positions.has(sym) && !held.has(sym)) {
        const s = state.symbols.get(sym)!;
        const latest = state.latest.get(sym)!;
        const openPx = Number(BigInt(latest.o)) / 10 ** s.price_scale;
        held.set(sym, { sleeve, entryPx: openPx * 1.001, entryBar: bar, peak: openPx });
        pendingBuy.delete(sym);
      } else if (bar > 0) {
        pendingBuy.delete(sym); // rejected or stale; do not block the symbol
      }
    }
    pendingSell.clear();
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    let cashLeft = Number(state.cash) / 1e6;
    const orders: OrderInput[] = [];
    let ordersThisBar = 0;

    const closeOf = (sym: string): number | null => {
      const arr = closes.get(sym);
      return arr && arr.length > 0 ? arr[arr.length - 1]! : null;
    };

    // Exits first.
    for (const sym of symbols) {
      const h = held.get(sym);
      const pos = state.positions.get(sym);
      const c = closeOf(sym);
      if (!h || !pos || c === null) continue;
      h.peak = Math.max(h.peak, c);
      const ret = c / h.entryPx - 1;
      const heldBars = bar - h.entryBar;
      const xs = closes.get(sym)!;
      let sell = false;
      if (h.sleeve === 'brk') {
        if (ret <= -0.03) sell = true;
        else if (ret >= 0.03 && c <= h.peak * 0.94) sell = true;
        else if (heldBars >= 48) sell = true;
        else if (heldBars >= 6 && ret < 0 && emaAt(xs, 8) < emaAt(xs, 21)) sell = true;
      } else if (h.sleeve === 'ice') {
        if (ret >= 0.2 || ret <= -0.025 || heldBars >= 20) sell = true;
      } else {
        if (ret >= 0.015 || ret <= -0.02 || heldBars >= 8) sell = true;
      }
      if (sell) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } as SellInput);
        pendingSell.add(sym);
        if (h.sleeve === 'ice') iceCooldownUntil.set(sym, bar + 1 + 72);
        ordersSent += 1;
        ordersThisBar += 1;
      }
    }

    // Entry candidates.
    interface Cand { rank: number; key: number; sym: string; size: number; sleeve: Held['sleeve'] }
    const cands: Cand[] = [];
    for (const sym of symbols) {
      if (held.has(sym) || state.positions.has(sym) || pendingBuy.has(sym) || pendingSell.has(sym)) continue;
      const xs = closes.get(sym);
      if (!xs || xs.length === 0) continue;
      const i = xs.length - 1;
      const ci = xs[i]!;
      // Ice bounce.
      if (i >= 10 && bar >= (iceCooldownUntil.get(sym) ?? -1)) {
        const w = xs.slice(Math.max(0, i - 29), i + 1);
        const { mean, sd } = meanSd(w);
        const lower = mean - 0.8 * sd;
        const r6 = i >= 6 ? ci / xs[i - 6]! - 1 : 0;
        const r3 = i >= 3 ? ci / xs[i - 3]! - 1 : 0;
        const rsi = rsiAt(xs);
        if (rsi <= 30 && ci < lower && r6 >= -0.03 && r3 >= -0.03) {
          cands.push({ rank: 0, key: rsi, sym, size: 0.24, sleeve: 'ice' });
          continue;
        }
      }
      // Aurora breakout.
      if (i >= 12) {
        const prior = xs.slice(Math.max(0, i - 30), i);
        if (prior.length > 0 && ci > Math.max(...prior) && emaAt(xs, 8) > emaAt(xs, 21)) {
          const drift = i >= 12 ? ci / xs[i - 12]! - 1 : 0;
          cands.push({ rank: 1, key: -drift, sym, size: 0.18, sleeve: 'brk' });
        }
      }
    }
    cands.sort((a, b) => a.rank - b.rank || a.key - b.key || (a.sym < b.sym ? -1 : 1));

    let buys = 0;
    for (const cand of cands) {
      if (buys >= 3) break;
      const room = Number(state.weightRoom(cand.sym)) / 1e6;
      const notional = Math.min(cand.size * equity, 0.245 * equity, room, cashLeft);
      if (notional < 50) continue;
      const units = BigInt(Math.floor(notional * 1e6));
      orders.push({ side: 'buy', symbol: cand.sym, notional_quote_units: units, max_slippage_bps: MAX_SLIPPAGE_BPS } as BuyInput);
      pendingBuy.set(cand.sym, cand.sleeve);
      cashLeft -= notional;
      buys += 1;
      ordersSent += 1;
      ordersThisBar += 1;
    }

    // Pacing probe.
    if (bar >= 34 && ordersSent < 10 && buys === 0 && ordersThisBar === 0 && (bar - 34) % 8 === 0) {
      let best: { vol: number; sym: string } | null = null;
      for (const sym of symbols) {
        if (held.has(sym) || state.positions.has(sym) || pendingBuy.has(sym)) continue;
        const xs = closes.get(sym);
        if (!xs || xs.length < 13) continue;
        const i = xs.length - 1;
        const rets: number[] = [];
        for (let j = i - 11; j <= i; j++) rets.push(Math.log(xs[j]! / xs[j - 1]!));
        const { sd } = meanSd(rets);
        if (best === null || sd < best.vol) best = { vol: sd, sym };
      }
      if (best) {
        const room = Number(state.weightRoom(best.sym)) / 1e6;
        const notional = Math.min(0.03 * equity, room, cashLeft);
        if (notional >= 50) {
          orders.push({
            side: 'buy', symbol: best.sym,
            notional_quote_units: BigInt(Math.floor(notional * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          } as BuyInput);
          pendingBuy.set(best.sym, 'pace');
          ordersSent += 1;
        }
      }
    }

    return orders;
  },
});
