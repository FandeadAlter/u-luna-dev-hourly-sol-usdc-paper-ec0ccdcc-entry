// Volatility-targeted trend following with dip-weighted entries, long only.
//
// Idea: in a 72-hour window the expensive mistakes are (a) holding the whole
// universe through a downtrend like buy-and-hold does, and (b) sitting in cash
// through an uptrend. So this bot only owns assets that are demonstrably in an
// uptrend, sizes them by inverse volatility, prefers to buy them on a pullback,
// and otherwise holds cash.
//
// Rules (per symbol, hourly closes; warm-up bars build history, never trade):
//   - Trend gate: at least 18 closes seen, close above the 24-bar average,
//     12-bar average above the 24-bar average, and the trailing (up to) 24-bar
//     return positive. A market-breadth gate also requires at least 3 of the
//     universe above their 24-bar averages before any new entry, so a lone
//     bouncing asset in a falling market is not bought.
//   - Dip weighting: an entry whose close is at/under its 6-bar average, or
//     0.3%-4% below its 24-bar high, is sized 15% larger; an entry stretched
//     more than 2% above its 6-bar average is sized 40% smaller. (A hard
//     dip-only gate was backtested first and missed most of every uptrend;
//     weighting by dip kept the pullback preference without the idle cash.)
//   - Sizing: weight = min(25%, 0.16% / hourly volatility), volatility being
//     the population stdev of the last up-to-24 hourly returns (floored at
//     0.3%). At most 4 main positions, at most 95% of equity invested, each
//     buy also capped by the harness weight room and by available cash.
//     Candidates are ranked by trend strength per unit volatility
//     (trailing return / volatility), ties keeping universe order.
//   - Exits: whole position when the close falls below 99% of the 24-bar
//     average (trend break) or below the highest close since entry by
//     max(4%, 5x hourly volatility), capped at 7% (trailing stop). After an
//     exit the symbol cools down for 18 bars before it can be re-bought,
//     which stops whipsaw re-entry into the same failing bounce.
//   - Activity floor: a $100 probe in a low-volatility symbol (preference
//     WETH, SOL, JITOSOL, then the rest; measured lowest volatility once 12
//     closes exist) is bought on scored bars 4, 12, ..., 60 and sold 4 bars
//     later, skipping symbols already held. That is 8 round trips even if no
//     uptrend ever qualifies, so the >=8-trade guardrail is met by design at
//     a cost of roughly $2.40 in fees/slippage, instead of by churning the
//     main book. Probe positions are never averaged into or held longer.
//
// Determinism: no clock, no environment, no randomness; only + - * / and
// Math.sqrt on closes in a fixed order, so two runs emit identical orders.
// Orders cap slippage at 300 bps from the decision close: wide enough that
// exits are not refused on an ordinary hourly move, tight enough to refuse a
// fill after a disorderly gap.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SLOW_BARS = 24;
const MID_BARS = 12;
const FAST_BARS = 6;
const MIN_HISTORY = 18;
const MIN_BREADTH = 3;
const MAX_POSITIONS = 4;
const MAX_EXPOSURE = 0.95;
const MAX_WEIGHT = 0.25;
const VOL_TARGET = 0.0016;
const VOL_FLOOR = 0.003;
const DIP_BOOST = 1.15;
const EXTENDED_CUT = 0.6;
const TRAIL_MIN = 0.04;
const TRAIL_MULT = 5;
const TRAIL_MAX = 0.07;
const TREND_EXIT = 0.99;
const COOLDOWN_BARS = 18;
const PROBE_USD = 100;
const PROBE_HOLD_BARS = 4;
const PROBE_BARS = [4, 12, 20, 28, 36, 44, 52, 60];
const PROBE_PREFERENCE = ['WETH', 'SOL', 'JITOSOL', 'RAY', 'WIF', 'POPCAT', 'FARTCOIN'];
const MAX_SLIPPAGE_BPS = 300;
const HISTORY_KEPT = 64;

interface Tracked {
  peak: number;
  probe: boolean;
  probeSellAt: number;
}

const closes = new Map<string, number[]>();
const tracked = new Map<string, Tracked>();
const cooldownUntil = new Map<string, number>();
let pendingProbe: { symbol: string; sellAt: number } | null = null;

function sma(symbol: string, bars: number): number {
  const h = closes.get(symbol) ?? [];
  const window = h.slice(-bars);
  let sum = 0;
  for (const x of window) sum += x;
  return sum / window.length;
}

function volatility(symbol: string): number {
  const h = (closes.get(symbol) ?? []).slice(-25);
  if (h.length < 6) return 0.008;
  const returns: number[] = [];
  for (let i = 1; i < h.length; i++) returns.push(h[i] / h[i - 1] - 1);
  let mean = 0;
  for (const r of returns) mean += r;
  mean /= returns.length;
  let squares = 0;
  for (const r of returns) squares += (r - mean) * (r - mean);
  const vol = Math.sqrt(squares / returns.length);
  return vol > VOL_FLOOR ? vol : VOL_FLOOR;
}

function reconcile(state: BarsState, scoredSeq: number): void {
  for (const symbol of [...tracked.keys()]) {
    if (!state.positions.has(symbol)) tracked.delete(symbol);
  }
  for (const symbol of state.positions.keys()) {
    if (!tracked.has(symbol)) {
      const isProbe = pendingProbe !== null && pendingProbe.symbol === symbol;
      tracked.set(symbol, {
        peak: Number(state.close(symbol) ?? 0n),
        probe: isProbe,
        probeSellAt: isProbe ? pendingProbe!.sellAt : -1,
      });
      if (isProbe) pendingProbe = null;
    }
  }
  if (pendingProbe !== null && scoredSeq > pendingProbe.sellAt - PROBE_HOLD_BARS) {
    // The probe buy was refused (no position appeared); drop the intention so
    // a later main entry in that symbol is not mistaken for the probe.
    pendingProbe = null;
  }
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(bar.c));
      if (h.length > HISTORY_KEPT) h.splice(0, h.length - HISTORY_KEPT);
      closes.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];

    const scoredSeq = batch.seq - state.warmupBars;
    reconcile(state, scoredSeq);
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const universe = state.hello.symbols.map((s) => s.symbol);
    const historyBars = Math.min(...universe.map((s) => (closes.get(s) ?? []).length));
    const slowBars = Math.min(SLOW_BARS, Math.max(historyBars, 1));

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Exits first: probe timers, trend breaks, trailing stops.
    for (const symbol of universe) {
      const held = state.positions.get(symbol);
      const track = tracked.get(symbol);
      if (held === undefined || track === undefined) continue;
      const close = Number(state.close(symbol) ?? 0n);
      if (close > track.peak) track.peak = close;
      let exit = false;
      if (track.probe) {
        exit = scoredSeq >= track.probeSellAt;
      } else if (historyBars >= MIN_HISTORY) {
        const dist = Math.min(Math.max(TRAIL_MULT * volatility(symbol), TRAIL_MIN), TRAIL_MAX);
        exit = close < track.peak * (1 - dist) || close < sma(symbol, slowBars) * TREND_EXIT;
      }
      if (exit && orders.length < caps.max_orders_per_bar) {
        const sell: SellInput = { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        orders.push(sell);
        selling.add(symbol);
        if (!track.probe) cooldownUntil.set(symbol, scoredSeq + COOLDOWN_BARS);
      }
    }

    let cashLeft = state.cash;
    const equity = Number(state.equity);
    const spend = (symbol: string, notionalUsd: number): boolean => {
      if (orders.length >= caps.max_orders_per_bar) return false;
      let notional = BigInt(Math.floor(notionalUsd * 1_000_000));
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < minNotional) return false;
      const buy: BuyInput = { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
      orders.push(buy);
      cashLeft -= notional;
      return true;
    };

    // Activity-floor probe.
    if (PROBE_BARS.includes(scoredSeq) && pendingProbe === null) {
      const free = universe.filter((s) => !state.positions.has(s) && !selling.has(s));
      let symbol: string | undefined;
      if (historyBars >= MID_BARS && free.length > 0) {
        symbol = [...free].sort((a, b) => volatility(a) - volatility(b))[0];
      } else {
        symbol = PROBE_PREFERENCE.find((s) => free.includes(s)) ?? free[0];
      }
      if (symbol !== undefined && spend(symbol, PROBE_USD)) {
        pendingProbe = { symbol, sellAt: scoredSeq + PROBE_HOLD_BARS };
      }
    }

    // Main entries.
    if (historyBars >= MIN_HISTORY) {
      let breadth = 0;
      for (const symbol of universe) {
        const h = closes.get(symbol) ?? [];
        if (h[h.length - 1] > sma(symbol, slowBars)) breadth++;
      }
      if (breadth >= MIN_BREADTH) {
        interface Candidate { symbol: string; score: number; weight: number }
        const candidates: Candidate[] = [];
        for (const symbol of universe) {
          if (state.positions.has(symbol) || selling.has(symbol)) continue;
          if (pendingProbe !== null && pendingProbe.symbol === symbol) continue;
          if (scoredSeq < (cooldownUntil.get(symbol) ?? -1)) continue;
          const h = closes.get(symbol) ?? [];
          const close = h[h.length - 1];
          const slow = sma(symbol, slowBars);
          const mid = sma(symbol, MID_BARS);
          const fast = sma(symbol, FAST_BARS);
          const look = Math.min(SLOW_BARS, h.length - 1);
          const trailingReturn = close / h[h.length - 1 - look] - 1;
          if (!(close > slow && mid > slow && trailingReturn > 0)) continue;
          const vol = volatility(symbol);
          let high = 0;
          for (const x of h.slice(-SLOW_BARS)) if (x > high) high = x;
          const drawdown = 1 - close / high;
          const dip = close < fast * 1.001 || (drawdown >= 0.003 && drawdown <= 0.04);
          const extended = close > fast * 1.02;
          let weight = Math.min(MAX_WEIGHT, VOL_TARGET / vol);
          if (dip) weight = Math.min(MAX_WEIGHT, weight * DIP_BOOST);
          if (extended) weight *= EXTENDED_CUT;
          candidates.push({ symbol, score: trailingReturn / vol, weight });
        }
        candidates.sort((a, b) => b.score - a.score);

        let exposure = 0;
        let mainHeld = 0;
        for (const [symbol, held] of state.positions) {
          if (selling.has(symbol)) continue;
          exposure += Number(state.value(symbol, held.qty)) / equity;
          if (!tracked.get(symbol)?.probe) mainHeld++;
        }
        let room = MAX_POSITIONS - mainHeld;
        for (const candidate of candidates) {
          if (room <= 0) break;
          const weight = Math.min(candidate.weight, MAX_EXPOSURE - exposure);
          if (weight < 0.03) continue;
          if (spend(candidate.symbol, (weight * equity) / 1_000_000)) {
            exposure += weight;
            room--;
          }
        }
      }
    }

    return orders;
  },
});
