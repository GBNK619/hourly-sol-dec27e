// Validated locally (grade-local dev) before submission.
// Hourly SOL/USDC paper-trading bot (make.fun solana-bars-1h, agent-fun/bars-replay/v1).
//
// Idea: beat equal-weight buy-and-hold not by predicting direction, but by scaling gross
// exposure with the market regime and tilting a defensive core toward relative strength.
//   1. Probe: on the first tradable bar (no warm-up history) buy an equal 40%-gross basket
//      of every priced symbol, so the bot participates from hour one without betting the
//      whole account on an unknown regime. With >= 12 warm-up bars it skips the probe and
//      goes straight to a regime target.
//   2. Regime exposure (recomputed every 12 bars, first at bar 8): gross exposure follows
//      the median symbol's trend (12h-equivalent log return), market breadth (share of
//      symbols with positive score) and median volatility (vol-targeting scale-down).
//      Exposure is clamped to [10%, 97%]: mostly cash in a clear downtrend, near fully
//      invested in a broad uptrend, so it can beat buy-and-hold on both sides.
//   3. Allocation: 65% inverse-volatility core over the whole universe (each name's core
//      weight mildly scaled by its score, so persistent losers shrink) plus 35% tilt to
//      the top-4 symbols by volatility-adjusted multi-horizon momentum (6/12/24h z-scores,
//      incumbent bonus for hysteresis). Per-symbol weight is capped at 24%, under the
//      harness 25% cap, with excess redistributed.
//   4. Risk guardrails, checked hourly: trailing stop (max(6%, 5x hourly vol) below the
//      peak close since entry) and -7% hard stop vs average cost, each with a 10-bar
//      re-entry cooldown; a -3.5% UTC-day loss halts trading for the rest of the day and
//      resumes next day at 60% exposure; equity drawdown past -9% halves exposure and
//      past -16% flattens and halts, protecting the 25% max-drawdown guardrail.
//   5. Execution hygiene: sells are sent before buys (proceeds never fund same-bar buys),
//      a 3.5%-of-equity no-trade band limits churn/fees, buys respect cash, the weight
//      cap and a pool-impact budget (scale down above ~50 bps impact), slippage is capped
//      at 250 bps, and a late-window check forces a refresh if fills are below the
//      8-trade minimum. Long only, no leverage, paper money only; deterministic (no
//      clock, environment or randomness — the UTC day comes from the bar timestamp).

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_GROSS = 0.4;
const FIRST_REBALANCE_BAR = 8;
const REBALANCE_EVERY = 12;
const CORE_SHARE = 0.65;
const TILT_TOP_N = 4;
const MAX_WEIGHT = 0.24;
const MIN_EXPOSURE = 0.1;
const MAX_EXPOSURE = 0.97;
const NO_TRADE_BAND = 0.035;
const INCUMBENT_BONUS = 0.35;
const SCORE_ENTER = 0.15;
const SCORE_KEEP = -0.3;
const CORE_SCORE_SLOPE = 0.35;
const TRAIL_STOP_MIN = 0.06;
const HARD_STOP = 0.07;
const COOLDOWN_BARS = 10;
const DAILY_LOSS_HALT = 0.035;
const DD_HALVE = 0.09;
const DD_HALT = 0.16;
const MAX_SLIPPAGE_BPS = 250;
const MAX_IMPACT_BPS = 50n;
const MIN_TRADES_GUARD = 10;
const HISTORY_KEEP = 60;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Normalized closes (first close = 1) per symbol, oldest first. */
const history = new Map<string, number[]>();
const firstClose = new Map<string, bigint>();
/** Target weight (fraction of equity) per symbol; absent = 0. */
let target = new Map<string, number>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let probed = false;
let nextRebalance = Number.POSITIVE_INFINITY;
let filledTrades = 0;
let peakEquity = 0;
let currentDay = -1;
let dayStartEquity = 0;
let haltedDay = -1;
let resumeFactor = 1;
let forceRefresh = false;

function closes(symbol: string): number[] {
  return history.get(symbol) ?? [];
}

/** Hourly log-return volatility over the last <= 24 returns, floored/capped. */
function volatility(symbol: string): number {
  const h = closes(symbol).slice(-25);
  if (h.length < 4) return 0.008;
  const rets: number[] = [];
  for (let i = 1; i < h.length; i++) rets.push(Math.log(h[i] / h[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return clamp(Math.sqrt(variance), 0.003, 0.025);
}

/** Volatility-adjusted multi-horizon momentum: weighted 6/12/24h return z-scores. */
function score(symbol: string): number {
  const h = closes(symbol);
  const vol = volatility(symbol);
  let total = 0;
  let weightSum = 0;
  for (const [horizon, weight] of [[6, 0.35], [12, 0.35], [24, 0.3]] as const) {
    if (h.length > horizon) {
      total += (weight * Math.log(h[h.length - 1] / h[h.length - 1 - horizon])) / (vol * Math.sqrt(horizon));
      weightSum += weight;
    }
  }
  return weightSum > 0 ? total / weightSum : 0;
}

/** Recompute regime exposure and target weights from the history seen so far. */
function rebalance(state: BarsState, seq: number): void {
  const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
  const eligible = symbols.filter((s) => (cooldownUntil.get(s) ?? -1) <= seq);
  if (eligible.length === 0) {
    target = new Map();
    return;
  }
  const raw = new Map(symbols.map((s) => [s, score(s)]));
  const adjusted = new Map(
    symbols.map((s) => [s, raw.get(s)! + (state.positions.has(s) ? INCUMBENT_BONUS : 0)]),
  );
  const ranked = [...eligible].sort(
    (a, b) => adjusted.get(b)! - adjusted.get(a)! || (a < b ? -1 : 1),
  );

  // Regime: median trend (scaled to a 12h-equivalent return), breadth, median volatility.
  const longest = Math.max(...symbols.map((s) => closes(s).length));
  const horizon = longest > 24 ? 24 : longest > 12 ? 12 : 6;
  const trends = symbols
    .filter((s) => closes(s).length > horizon)
    .map((s) => {
      const h = closes(s);
      return Math.log(h[h.length - 1] / h[h.length - 1 - horizon]) * (12 / horizon);
    });
  const medianTrend = trends.length ? median(trends) : 0;
  const breadth = symbols.filter((s) => raw.get(s)! > 0).length / symbols.length;
  const medianVol = median(symbols.map(volatility));
  let exposure = 0.58 + 6.5 * medianTrend + 0.15 * (breadth - 0.5);
  exposure *= Math.min(1, Math.sqrt(0.008 / medianVol));
  exposure = clamp(exposure, MIN_EXPOSURE, MAX_EXPOSURE);
  const equity = Number(state.equity);
  if (peakEquity > 0 && equity / peakEquity - 1 < -DD_HALVE) exposure *= 0.55;
  exposure *= resumeFactor;
  resumeFactor = 1;

  // Defensive inverse-vol core (score-scaled) + momentum tilt to the top names.
  const coreRaw = new Map(
    eligible.map((s) => [
      s,
      (1 / volatility(s)) * clamp(1 + CORE_SCORE_SLOPE * raw.get(s)!, 0.1, 1.15),
    ]),
  );
  const coreTotal = [...coreRaw.values()].reduce((a, b) => a + b, 0);
  const weights = new Map(eligible.map((s) => [s, (CORE_SHARE * coreRaw.get(s)!) / coreTotal]));
  const tilt = ranked
    .filter((s) => raw.get(s)! > SCORE_ENTER || (state.positions.has(s) && raw.get(s)! > SCORE_KEEP))
    .slice(0, TILT_TOP_N);
  if (tilt.length > 0) {
    const tiltRaw = new Map(tilt.map((s) => [s, 1 / volatility(s)]));
    const tiltTotal = [...tiltRaw.values()].reduce((a, b) => a + b, 0);
    for (const s of tilt) {
      weights.set(s, weights.get(s)! + ((1 - CORE_SHARE) * tiltRaw.get(s)!) / tiltTotal);
    }
  } else {
    // No name has positive momentum: hold only a small defensive core.
    exposure = Math.min(exposure, 0.3);
    for (const s of eligible) weights.set(s, coreRaw.get(s)! / coreTotal);
  }
  for (const s of eligible) weights.set(s, weights.get(s)! * exposure);

  // Cap each weight, redistributing the excess to names with room.
  for (let pass = 0; pass < 10; pass++) {
    let excess = 0;
    for (const w of weights.values()) excess += Math.max(0, w - MAX_WEIGHT);
    if (excess < 1e-9) break;
    const room = new Map(
      [...weights].filter(([, w]) => w < MAX_WEIGHT).map(([s, w]) => [s, MAX_WEIGHT - w]),
    );
    const roomTotal = [...room.values()].reduce((a, b) => a + b, 0);
    if (roomTotal <= 0) break;
    for (const [s, w] of weights) {
      weights.set(s, Math.min(MAX_WEIGHT, w + (excess * (room.get(s) ?? 0)) / roomTotal));
    }
  }
  target = weights;
}

/** Orders that move the book toward `target`: sells first, buys only when no sell is due. */
function ordersTowardTarget(state: BarsState, band: number): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const maxOrders = state.hello.caps.max_orders_per_bar;
  const sells: OrderInput[] = [];
  const buys: { symbol: string; deficit: number }[] = [];

  for (const { symbol } of state.hello.symbols) {
    const position = state.positions.get(symbol);
    const currentValue = position ? Number(state.value(symbol, position.qty)) : 0;
    const targetValue = (target.get(symbol) ?? 0) * equity;
    const diff = targetValue - currentValue;
    const threshold = Math.max(band * equity, 120_000_000); // band, at least $120
    if (position && targetValue === 0 && currentValue > 50_000_000) {
      if (BigInt(Math.floor(currentValue)) >= minNotional) {
        sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (position && diff < -threshold && currentValue > 0) {
      const fraction = Math.min(1, -diff / currentValue);
      const qty = (position.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
      if (qty > 0n && BigInt(Math.floor(-diff)) >= minNotional) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (diff > threshold && state.close(symbol) !== null) {
      buys.push({ symbol, deficit: diff });
    }
  }
  if (sells.length > 0) return sells.slice(0, maxOrders);
  if (buys.length === 0) return [];

  // Scale buys to available cash (keep a small buffer), then apply cap/impact guards.
  const totalDeficit = buys.reduce((a, b) => a + b.deficit, 0);
  const cashScale = Math.min(1, (Number(state.cash) * 0.995) / totalDeficit);
  const orders: OrderInput[] = [];
  for (const { symbol, deficit } of buys.slice(0, maxOrders)) {
    let notional = BigInt(Math.floor(deficit * cashScale));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    const impact = state.impactBps(symbol, notional);
    if (impact !== null && impact > MAX_IMPACT_BPS) {
      notional = (notional * MAX_IMPACT_BPS) / impact;
    }
    if (notional >= minNotional) {
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    // Record history (also during warm-up) as closes normalized to each symbol's first.
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      if (!firstClose.has(symbol)) firstClose.set(symbol, close);
      const h = closes(symbol);
      h.push(Number(close) / Number(firstClose.get(symbol)!));
      if (h.length > HISTORY_KEEP) h.splice(0, h.length - HISTORY_KEEP);
      history.set(symbol, h);
    }
    filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    peakEquity = Math.max(peakEquity, equity);
    const day = Math.floor(batch.t / 86_400_000);
    if (day !== currentDay) {
      if (haltedDay === currentDay) {
        // Resume after a daily-loss halt: refresh the target at reduced exposure.
        resumeFactor = 0.6;
        forceRefresh = true;
      }
      currentDay = day;
      dayStartEquity = equity;
    }

    // Track peaks for held names; forget names no longer held.
    for (const symbol of [...peakClose.keys()]) {
      if (!state.positions.has(symbol)) peakClose.delete(symbol);
    }
    for (const symbol of state.positions.keys()) {
      const h = closes(symbol);
      if (h.length) peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? h[h.length - 1], h[h.length - 1]));
    }

    // Guardrail halts: daily loss, or equity drawdown deep enough to threaten the cap.
    if (dayStartEquity > 0 && equity < dayStartEquity * (1 - DAILY_LOSS_HALT)) haltedDay = day;
    const drawdownHalt = peakEquity > 0 && equity / peakEquity - 1 < -DD_HALT;
    if (haltedDay === day || drawdownHalt) {
      target = new Map();
      return ordersTowardTarget(state, 0);
    }

    // Hourly stops: trailing from the peak close, and hard vs average cost.
    for (const [symbol, position] of state.positions) {
      const h = closes(symbol);
      if (!h.length) continue;
      const last = h[h.length - 1];
      const trail = Math.max(TRAIL_STOP_MIN, 5 * volatility(symbol));
      const value = Number(state.value(symbol, position.qty));
      const cost = Number(position.cost);
      if (last < (peakClose.get(symbol) ?? last) * (1 - trail) || (cost > 0 && value < cost * (1 - HARD_STOP))) {
        target.set(symbol, 0);
        cooldownUntil.set(symbol, batch.seq + COOLDOWN_BARS);
      }
    }

    const tradableBar = batch.seq - state.warmupBars;
    if (!probed) {
      probed = true;
      if (state.warmupBars >= 12) {
        rebalance(state, batch.seq);
        nextRebalance = batch.seq + REBALANCE_EVERY;
      } else {
        const priced = state.hello.symbols
          .map((s) => s.symbol)
          .filter((s) => state.close(s) !== null);
        target = new Map(priced.map((s) => [s, PROBE_GROSS / priced.length]));
        nextRebalance = batch.seq + FIRST_REBALANCE_BAR;
      }
    } else if (forceRefresh || batch.seq >= nextRebalance) {
      forceRefresh = false;
      rebalance(state, batch.seq);
      nextRebalance = batch.seq + REBALANCE_EVERY;
    }

    // Minimum-trades guardrail: refresh with a tighter band late in the window.
    let band = NO_TRADE_BAND;
    if (tradableBar >= 54 && filledTrades < MIN_TRADES_GUARD) {
      rebalance(state, batch.seq);
      band = 0.01;
    }
    return ordersTowardTarget(state, band);
  },
});
