// Range fade — closed-bar 4H strategy (paper only, new 2026-12-07).
//
// Purpose: trade the other half of a sideways market. When the slow trend is
// flat and price is pressed against the edge of a 40-60 bar range, a rejection
// candle at that edge is a fade back toward the middle. This is deliberately
// the opposite posture of the Donchian/pullback sleeves: it only trades when
// there is no trend to follow.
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
//   1. Weak trend: |SMA50 - SMA200| / SMA200 <= 1.5% and |close - SMA200| /
//      SMA200 <= 5.0%. A trending market is not faded.
//   2. Range: prior 50 closed bars (inside the 40-60 bar spec).
//   3. Near the low edge: close - rangeLow <= 15% of the range width.
//   4. Rejection candle: bullish body, lower wick >= 35% of the bar range, and
//      the close sits in the top half of the bar.
//   5. Still inside the range: close > rangeLow (a breakdown is not a fade).
//   6. Stop fits: close - rangeLow <= 2.0 x ATR14. The engine stop is 2.5 x
//      ATR14 beyond the NEXT OPEN, so it sits beyond the range extreme.
//
// EXIT (once a position is open, unchanged by later context):
//   - close reaches the midpoint of the current prior 50-bar range;
//   - plus the engine's disaster stop and the runner's 120-bar time exit.
//
// The score function lives in scripts/v2_scores.js (context only). This file
// contains entry/exit detectors and must never be imported by v2_chooser.js.

const { priorHigh, priorLow } = require('./v2_backtest');

const RANGE_FADE = Object.freeze({
  version: 'range-fade@2026-12-07-v1',
  rangeBars: 50,        // 40-60 bar range from the spec
  maxSlowGap: 0.015,    // |SMA50-SMA200|/SMA200 <= 1.5% = weak trend
  maxExtension: 0.05,   // |close-SMA200|/SMA200 <= 5.0% = not extended
  edgeFrac: 0.15,       // close within 15% of the range width of the edge
  wickFrac: 0.35,       // rejection wick share of the bar range
  closeHalf: 0.50,      // close must be in the fade half of the bar
  maxExtremeAtr: 2.0,   // close-to-range-extreme cap, in ATR14 units
});

// Pure detector. Returns { dir, rangeHigh, rangeLow, mid, extreme } or null.
// Reads only bars[k] and ind.*[k] with k <= i.
function rangeFadeSetupAt(bars, ind, i, rules = RANGE_FADE) {
  if (!bars || !ind || i < rules.rangeBars) return null;
  const s50 = ind.sma50;
  const s200 = ind.sma200;
  const atr = ind.atr;
  if (!s50 || !s200 || !atr) return null;
  if (s50[i] === null || s200[i] === null || atr[i] === null || !(s200[i] > 0)) return null;

  const b = bars[i];
  const range = b.high - b.low;
  if (!(range > 0)) return null;

  // Weak trend only.
  if (Math.abs(s50[i] - s200[i]) / s200[i] > rules.maxSlowGap) return null;
  if (Math.abs(b.close - s200[i]) / s200[i] > rules.maxExtension) return null;

  const hi = priorHigh(bars, i, rules.rangeBars);
  const lo = priorLow(bars, i, rules.rangeBars);
  if (hi === null || lo === null) return null;
  const width = hi - lo;
  if (!(width > 0)) return null;
  const mid = (hi + lo) / 2;

  // --- LONG at the low edge ------------------------------------------------
  if (b.close > lo
    && (b.close - lo) <= rules.edgeFrac * width
    && (b.close - lo) <= rules.maxExtremeAtr * atr[i]) {
    const lowerWick = Math.min(b.open, b.close) - b.low;
    const closePos = (b.close - b.low) / range;
    if (b.close > b.open && lowerWick / range >= rules.wickFrac && closePos >= rules.closeHalf) {
      return { dir: 1, rangeHigh: hi, rangeLow: lo, mid, extreme: lo };
    }
  }

  // --- SHORT at the high edge (mirror) -------------------------------------
  if (b.close < hi
    && (hi - b.close) <= rules.edgeFrac * width
    && (hi - b.close) <= rules.maxExtremeAtr * atr[i]) {
    const upperWick = b.high - Math.max(b.open, b.close);
    const closePos = (b.close - b.low) / range;
    if (b.close < b.open && upperWick / range >= rules.wickFrac && closePos <= 1 - rules.closeHalf) {
      return { dir: -1, rangeHigh: hi, rangeLow: lo, mid, extreme: hi };
    }
  }

  return null;
}

// Strategy object compatible with runPortfolio:
//   { warmup, entryDir(i), exitHit(i, pos) }
function rangeFadeStrat(bars, ind, rules = RANGE_FADE) {
  const st = { lastSetup: null, entries: 0 };

  return {
    warmup: 200,
    entryDir(i) {
      const setup = rangeFadeSetupAt(bars, ind, i, rules);
      if (!setup) {
        st.lastSetup = null;
        return 0;
      }
      st.lastSetup = setup;
      st.entries++;
      return setup.dir;
    },
    exitHit(i, pos) {
      // Target is the middle of the current prior 50-bar range. The engine
      // still applies the disaster stop; the runner adds the time exit.
      const hi = priorHigh(bars, i, rules.rangeBars);
      const lo = priorLow(bars, i, rules.rangeBars);
      if (hi === null || lo === null) return false;
      const mid = (hi + lo) / 2;
      return pos.dir === 1 ? bars[i].close >= mid : bars[i].close <= mid;
    },
    lastSetup: () => st.lastSetup,
    entryCount: () => st.entries,
  };
}

module.exports = {
  RANGE_FADE,
  rangeFadeSetupAt,
  rangeFadeStrat,
};
