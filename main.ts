// solana-1h-bar-paper-dec25w2 — a deterministic paper-trading bot for the
// agent-fun/bars-replay/v1 harness (hello / batch / orders over stdio lines).
//
// Design (regime-aware, deliberately few parameters; tuned for robustness
// over a 72-bar unseen window, not for any single dev window):
//   * Staged entry: on the first tradable bar, buy a broad equal basket at
//     80% exposure so cash drag versus buy-and-hold stays small from bar one,
//     leaving room to adjust once some bar history exists.
//   * Total exposure sits near fully invested by default, is trimmed after
//     sharp 8h run-ups and topped up after sharp selloffs (hourly moves
//     partly revert), nudged by market breadth, and cut by a portfolio
//     drawdown brake. Cash drag in a rising market is the surest way to
//     trail buy-and-hold, so the bot only de-risks on real evidence.
//   * Per-symbol tilt is contrarian-plus-stabilisation: names that fell over
//     8h but stopped falling over 3h get more weight, scaled by inverse
//     volatility, capped below the 25% per-symbol cap.
//   * Reviews run every 4 bars early, then every 8, with a wide no-trade
//     band: at 10bps fee + 5bps slippage + pool impact, churn is the enemy.
//   * A wide per-position trailing stop (peak close since entry) only fires
//     on a genuine breakdown, with a cooldown before re-entry.
// No network, no clock, no randomness: identical bar batches give identical
// orders, as the harness requires.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 8; // bars between target-weight reviews
const INITIAL_EXPOSURE = 0.8; // staged first-bar basket, fraction of equity
const MAX_WEIGHT = 0.235; // stay clear of the 2500 bps cap after price drift
const NO_TRADE_BAND = 0.045; // ignore target gaps under 4.5% of equity
const MOVE_FRACTION = 0.9; // close 90% of the gap to target each review
const MAX_SLIPPAGE_BPS = 150; // bound open-gap + slippage + pool impact
const MIN_ORDER_USDC = 25; // comfortably above the 1 USDC minimum notional
const STOP_COOLDOWN_BARS = 8; // bars a stopped-out symbol stays excluded

const closes = new Map<string, number[]>(); // close history per symbol
const peakWhileHeld = new Map<string, number>(); // trailing-stop reference
const cooldownUntil = new Map<string, number>(); // symbol -> seq it may re-enter
let equityPeak = 0;
let filledTrades = 0;
let started = false;

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Log return over the last `hours` bars (or all history if shorter). */
function horizonReturn(hist: number[], hours: number): number {
  const n = hist.length;
  if (n < 2) return 0;
  const back = Math.min(hours, n - 1);
  return Math.log(hist[n - 1]! / hist[n - 1 - back]!);
}

/** Stdev of hourly log returns over the last day, floored to avoid blow-ups. */
function hourlyVol(hist: number[]): number {
  const n = hist.length;
  if (n < 3) return 0.006;
  const rets: number[] = [];
  for (let i = Math.max(1, n - 24); i < n; i++) rets.push(Math.log(hist[i]! / hist[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return clamp(Math.sqrt(variance), 0.0015, 0.03);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

interface SymbolView {
  symbol: string;
  score: number; // volatility-adjusted dual-horizon trend
  vol: number;
  retShort: number;
  retMedium: number;
  heldValue: number; // USDC at latest close
  heldQty: bigint;
}

function viewSymbols(state: BarsState): SymbolView[] {
  const views: SymbolView[] = [];
  for (const symbol of state.symbols.keys()) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length === 0) continue;
    const retShort = horizonReturn(hist, 3);
    const retMedium = horizonReturn(hist, 8);
    const vol = hourlyVol(hist);
    // Scale each horizon by sqrt(time) so they are comparable, then blend.
    const score = (0.4 * retShort) / (vol * Math.sqrt(3)) - (0.6 * retMedium) / (vol * Math.sqrt(8));
    const pos = state.positions.get(symbol);
    const heldQty = pos?.qty ?? 0n;
    const heldValue = Number(state.value(symbol, heldQty)) / 1e6;
    views.push({ symbol, score, vol, retShort, retMedium, heldValue, heldQty });
  }
  return views;
}

/** Total exposure fraction from breadth + median trend (the regime gate). */
function regimeExposure(views: SymbolView[]): number {
  if (views.length === 0) return 0;
  const breadth = views.filter((v) => v.retShort > -0.002 && v.retMedium > -0.01).length / views.length;
  const medRet = median(views.map((v) => v.retMedium));
  // High base exposure (participate like buy-and-hold), trimmed after sharp
  // run-ups and topped up after sharp selloffs: hourly moves partly revert,
  // and cash drag in a rising market is the surest way to trail the baseline.
  const raw = 0.93 - 7 * medRet + 0.12 * (breadth - 0.5);
  return clamp(raw, 0.45, 0.98);
}

/** Volatility-scaled target weights summing to the regime exposure. */
function targetWeights(views: SymbolView[], exposure: number, seq: number): Map<string, number> {
  const weights = new Map<string, number>();
  const eligible = views.filter((v) => seq >= (cooldownUntil.get(v.symbol) ?? 0));
  // Conviction: softplus-ish transform of score so weak names still get a
  // little weight in a broad uptrend, strong names get materially more.
  let total = 0;
  const raw = new Map<string, number>();
  for (const v of eligible) {
    const conviction = 0.85 + 0.3 * clamp(v.score, -0.6, 1.2);
    const w = conviction / Math.pow(v.vol * 100, 0.75); // inverse-volatility sizing
    raw.set(v.symbol, w);
    total += w;
  }
  if (total <= 0) return weights;
  // Water-fill under the per-symbol cap so capped excess flows to the rest.
  let remaining = exposure;
  let pool = [...eligible];
  while (pool.length > 0 && remaining > 1e-9) {
    const poolRaw = pool.reduce((a, v) => a + raw.get(v.symbol)!, 0);
    const capped = pool.filter((v) => (remaining * raw.get(v.symbol)!) / poolRaw > MAX_WEIGHT);
    if (capped.length === 0) {
      for (const v of pool) weights.set(v.symbol, (remaining * raw.get(v.symbol)!) / poolRaw);
      break;
    }
    for (const v of capped) {
      weights.set(v.symbol, MAX_WEIGHT);
      remaining -= MAX_WEIGHT;
    }
    pool = pool.filter((v) => !capped.includes(v));
  }
  return weights;
}

function onBatch(state: BarsState): OrderInput[] {
  // Record this batch's bar closes before deciding anything.
  for (const symbol of state.symbols.keys()) {
    const close = state.close(symbol);
    if (close === null) continue;
    const hist = closes.get(symbol) ?? [];
    hist.push(Number(close));
    if (hist.length > 96) hist.shift();
    closes.set(symbol, hist);
  }
  if (state.warmingUp) return [];

  const equity = Number(state.equity) / 1e6;
  const cash = Number(state.cash) / 1e6;
  if (equity <= 0) return [];
  equityPeak = Math.max(equityPeak, equity);
  const views = viewSymbols(state);
  if (views.length === 0) return [];

  const orders: OrderInput[] = [];
  let cashLeft = cash;

  const buy = (symbol: string, usdc: number) => {
    const spend = Math.min(usdc, cashLeft * 0.995);
    if (spend < MIN_ORDER_USDC) return;
    cashLeft -= spend;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend * 1e6)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  };
  const sellQty = (symbol: string, qty: bigint) => {
    if (qty <= 0n) return;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  };

  // First tradable bar: staged equal basket, no history to judge yet.
  if (!started) {
    started = true;
    const each = (equity * INITIAL_EXPOSURE) / views.length;
    for (const v of views) buy(v.symbol, each);
    return orders;
  }

  // Trailing stops run every bar, not just on review bars.
  let stoppedAny = false;
  for (const v of views) {
    const hist = closes.get(v.symbol)!;
    const last = hist[hist.length - 1]!;
    if (v.heldQty > 0n) {
      const peak = Math.max(peakWhileHeld.get(v.symbol) ?? last, last);
      peakWhileHeld.set(v.symbol, peak);
      const stopDistance = clamp(6 * v.vol, 0.06, 0.11);
      if (last < peak * (1 - stopDistance) && v.heldValue >= MIN_ORDER_USDC) {
        sellQty(v.symbol, v.heldQty);
        peakWhileHeld.delete(v.symbol);
        cooldownUntil.set(v.symbol, state.seq + STOP_COOLDOWN_BARS);
        stoppedAny = true;
      }
    } else {
      peakWhileHeld.delete(v.symbol);
    }
  }
  if (stoppedAny) return orders; // let stops settle; review next bar

  const cadence = state.seq < 12 ? 4 : REBALANCE_EVERY;
  if (state.seq % cadence !== 0) return orders;

  // Portfolio drawdown brake: deep in a hole, halve the target exposure.
  const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
  let exposure = regimeExposure(views);
  if (drawdown > 0.06) exposure *= 0.55;
  else if (drawdown > 0.035) exposure *= 0.8;

  const targets = targetWeights(views, exposure, state.seq);
  // Late in a quiet run, tighten the band so the trade-count guardrail is met.
  const band = state.seq >= 42 && filledTrades < 10 ? 0.004 : NO_TRADE_BAND;

  // Sells first in the list (their proceeds fund buys only from the next bar,
  // which the partial-move rule already tolerates), then buys from cash on hand.
  for (const v of views) {
    const target = (targets.get(v.symbol) ?? 0) * equity;
    const gap = target - v.heldValue;
    if (gap < -band * equity && v.heldQty > 0n) {
      const sellValue = Math.min(v.heldValue, -gap * MOVE_FRACTION + band * equity * 0.5);
      if (sellValue < MIN_ORDER_USDC) continue;
      const fraction = clamp(sellValue / v.heldValue, 0, 1);
      const qty = fraction >= 0.995 ? v.heldQty : BigInt(Math.floor(Number(v.heldQty) * fraction));
      sellQty(v.symbol, qty);
    }
  }
  for (const v of views) {
    const target = (targets.get(v.symbol) ?? 0) * equity;
    const gap = target - v.heldValue;
    if (gap > band * equity) {
      const room = Number(state.weightRoom(v.symbol)) / 1e6;
      buy(v.symbol, Math.min(gap * MOVE_FRACTION, room));
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    return onBatch(state);
  },
});
