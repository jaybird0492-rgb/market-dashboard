// Pullback-in-trend — closed-bar 4H strategy (paper only, new 2026-12-07).
//
// Purpose: the trend-following Donchian layer only enters on a 20-bar breakout.
// In a strong trend that is often late, so the account sits flat through the
// pullback. This strategy trades the pullback instead: the trend must still be
// intact, price must have pulled back to its short 4H mean, and the most recent
// CLOSED bar must reclaim that mean with a rejection wick in the trend
// direction.
//
// Closed-bar discipline (same as every other strategy here):
//   - Everything below is evaluated at the close of bar i, using bars 0..i.
//   - A direction is queued by the engine and filled at bar i+1's open.
//   - No forming bar, no intrabar triggers, no model calls.
//
// Frozen rules v1 — registered 2026-12-07 in analysis/STRATEGY_CHOOSER_V2.md,
// BEFORE any forward result for this strategy. Do not retune on forward data.
//
// LONG (short is the exact mirror):
//   1. Trend intact: 4H close > 4H SMA200.
//   2. Pullback touch: inside the last 8 closed bars, some bar's low reached
//      within 0.4% of its own 4H SMA20 while still closing above SMA200.
//   3. Reclaim: previous close <= its SMA20 AND current close > its SMA20.
//   4. Rejection candle: bullish body, lower wick >= 35% of the bar range, and
//      the close sits in the top half of the range.
//   5. Not chasing: current close is within 2.0 x ATR14 of the pullback low.
//      The engine stop is 2.5 x ATR14 beyond the NEXT OPEN, so it sits beyond
//      the pullback extreme (this rule is why the engine stays unchanged).
//   6. Daily gate: the same dual daily gate the Donchian layer uses (long
//      allowed above daily SMA50, short below daily SMA200, both in the band).
//
// EXIT (once a position is open, unchanged by later context):
//   - opposite 10-bar short channel: long closes below the prior 10-bar low,
//     short closes above the prior 10-bar high;
//   - plus the engine's existing disaster stop and max-hold rules.
//
// The score function lives in scripts/v2_scores.js (context only). This file
// contains entry/exit detectors and must never be imported by v2_chooser.js.

const { priorHigh, priorLow } = require('./v2_backtest');

const PULLBACK = Object.freeze({
  version: 'pullback-trend@2026-12-07-v1',
  shortMa: 20,          // 4H short mean that defines the pullback zone
  lookback: 8,          // closed bars in which the pullback touch must occur
  touchPct: 0.004,      // low/high must come within 0.4% of the short mean
  exitChannel: 10,      // opposite short Donchian channel for the exit
  wickFrac: 0.35,       // rejection wick share of the bar range
  closeHalf: 0.50,      // close must be in the trend half of the bar
  maxExtremeAtr: 2.0,   // close-to-pullback-extreme cap, in ATR14 units
});

// Pure detector. Returns { dir, extreme, extremeAt, touchAt } or null.
// Reads only bars[k] and ind.*[k] with k <= i.
function pullbackSetupAt(bars, ind, i, rules = PULLBACK) {
  if (!bars || !ind || i < 1) return null;
  const ma = ind.sma20;
  const slow = ind.sma200;
  const atr = ind.atr;
  if (!ma || !slow || !atr) return null;
  if (ma[i] === null || ma[i - 1] === null || slow[i] === null || atr[i] === null) return null;

  const b = bars[i];
  const p = bars[i - 1];
  const range = b.high - b.low;
  if (!(range > 0)) return null;

  const from = Math.max(1, i - rules.lookback + 1);
  const closeHalf = rules.closeHalf;

  // --- LONG -----------------------------------------------------------------
  if (b.close > slow[i] && p.close <= ma[i - 1] && b.close > ma[i] && b.close > p.close) {
    const lowerWick = Math.min(b.open, b.close) - b.low;
    const closePos = (b.close - b.low) / range;
    if (lowerWick / range >= rules.wickFrac && closePos >= closeHalf) {
      let extreme = Infinity;
      let extremeAt = null;
      let touchAt = null;
      for (let k = from; k <= i; k++) {
        if (bars[k].low < extreme) { extreme = bars[k].low; extremeAt = k; }
        if (touchAt === null
          && ma[k] !== null
          && slow[k] !== null
          && bars[k].low <= ma[k] * (1 + rules.touchPct)
          && bars[k].close > slow[k]) {
          touchAt = k;
        }
      }
      if (touchAt !== null && extremeAt !== null && (b.close - extreme) <= rules.maxExtremeAtr * atr[i]) {
        return { dir: 1, extreme, extremeAt, touchAt };
      }
    }
  }

  // --- SHORT (mirror) -------------------------------------------------------
  if (b.close < slow[i] && p.close >= ma[i - 1] && b.close < ma[i] && b.close < p.close) {
    const upperWick = b.high - Math.max(b.open, b.close);
    const closePos = (b.close - b.low) / range;
    if (upperWick / range >= rules.wickFrac && closePos <= 1 - closeHalf) {
      let extreme = -Infinity;
      let extremeAt = null;
      let touchAt = null;
      for (let k = from; k <= i; k++) {
        if (bars[k].high > extreme) { extreme = bars[k].high; extremeAt = k; }
        if (touchAt === null
          && ma[k] !== null
          && slow[k] !== null
          && bars[k].high >= ma[k] * (1 - rules.touchPct)
          && bars[k].close < slow[k]) {
          touchAt = k;
        }
      }
      if (touchAt !== null && extremeAt !== null && (extreme - b.close) <= rules.maxExtremeAtr * atr[i]) {
        return { dir: -1, extreme, extremeAt, touchAt };
      }
    }
  }

  return null;
}

// Strategy object compatible with runPortfolio / makeMarketFirstStrat:
//   { warmup, entryDir(i), exitHit(i, pos) }
// `gate` is the closed-daily dual gate (same object the Donchian layer uses).
function pullbackTrendStrat(bars, ind, gate, rules = PULLBACK) {
  const gateAt = typeof gate === 'function' ? gate : () => ({ long: true, short: true });
  const st = { lastSetup: null, entries: 0 };

  return {
    warmup: 200,
    entryDir(i) {
      const setup = pullbackSetupAt(bars, ind, i, rules);
      if (!setup) {
        st.lastSetup = null;
        return 0;
      }
      const g = gateAt(bars[i].t);
      if (!g) return 0;
      const allowed = setup.dir === 1 ? g.long : g.short;
      if (!allowed) {
        st.lastSetup = { ...setup, blockedBy: 'DAILY_GATE' };
        return 0;
      }
      st.lastSetup = setup;
      st.entries++;
      return setup.dir;
    },
    exitHit(i, pos) {
      // Opposite short channel. The engine still applies the disaster stop and
      // max-hold; this only adds the strategy's own signal exit.
      if (pos.dir === 1) {
        const lo = priorLow(bars, i, rules.exitChannel);
        return lo !== null && bars[i].close < lo;
      }
      const hi = priorHigh(bars, i, rules.exitChannel);
      return hi !== null && bars[i].close > hi;
    },
    lastSetup: () => st.lastSetup,
    entryCount: () => st.entries,
  };
}

module.exports = {
  PULLBACK,
  pullbackSetupAt,
  pullbackTrendStrat,
};
