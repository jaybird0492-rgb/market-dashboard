// Failed-breakout reversal — research candidate behind the strategy selector.
// PAPER-ONLY PROTOTYPE (local branch strategy-selector-prototype). Not wired
// into any bot, the website, or the workflow. No state is written here.
//
// Hypothesis (frozen as testable rules, NOT a proven edge):
//   A completed 4H candle closes outside the prior 20-bar Donchian range
//   (breakout), then one of the next three completed 4H candles closes back
//   inside that ORIGINAL range. That re-entry is a candidate in the opposite
//   direction. The original range is frozen at the breakout; it is never
//   recalculated from subsequent candles.
//
// Frozen rules:
//   Entry : breakout at closed bar j; resolution at a later closed bar i with
//           i - j in [1, 3]; the failing side closes back inside the frozen range.
//           Signal (opposite direction) fires at the resolution close; fill at
//           the next bar open (same next-open convention as the Donchian layer).
//   Exit  : close crosses back beyond the frozen failed-breakout level in the
//           reversal direction (short taken after a failed long breakout exits
//           when the level is reclaimed; long after a failed short breakout exits
//           when the level gives way). Engine-managed disaster stop (2.5xATR) and
//           maxHoldBars still apply.
//   Expiry: only breakouts resolved within 3 completed bars produce a signal;
//           unresolved breakouts expire silently.
//   Duplicates: a candidate can only fire while flat and only inside its
//            resolution window; the same failure cannot re-fire.
//
// Usage: node scripts/v2_failedbreakout.js (reserved for future paper wiring)

const { smaArr, atrArr, priorHigh, priorLow } = require('./v2_backtest');

const H4 = 144e5;
const BREAKOUT_N = 20; // Donchian 20 (4H bars)
const RESOLVE_WINDOW = 3; // next three completed candles

// Fresh Donchian breakout at closed bar i (range = bars [i-20, i)).
function breakoutAt(bars, i) {
  const hi = priorHigh(bars, i, BREAKOUT_N);
  const lo = priorLow(bars, i, BREAKOUT_N);
  if (hi === null) return null;
  if (bars[i].close > hi) return { dir: 1, level: hi, bound: lo, t: bars[i].t };
  if (bars[i].close < lo) return { dir: -1, level: lo, bound: hi, t: bars[i].t };
  return null;
}

// Failed-breakout candidate resolved at closed bar i (breakout at j, i - j in
// [1, 3]). Returns the reversal direction, or null. Reads bars only up to i.
// `skip(brkT)` lets a caller ignore breakouts it has already acted on.
function failedBreakoutAt(bars, i, skip) {
  const first = Math.max(BREAKOUT_N, i - RESOLVE_WINDOW + 1);
  for (let j = i - 1; j >= first; j--) {
    const brk = breakoutAt(bars, j);
    if (!brk) continue;
    if (typeof skip === 'function' && skip(brk.t)) continue;
    const failed = brk.dir === 1 ? bars[i].close < brk.level : bars[i].close > brk.level;
    if (!failed) continue;
    return { dir: -brk.dir, level: brk.level, bound: brk.bound, brkT: brk.t, resT: bars[i].t };
  }
  return null;
}

// Strategy object compatible with runPortfolio's strategy interface
// ({ warmup, entryDir(i), exitHit(i, pos) }).
function failedBreakoutStrat(bars, ind, gate) {
  const st = { warmup: 24, fail: null };
  const fired = new Set(); // breakout open times already acted on
  const gateAt = typeof gate === 'function' ? gate : () => ({ long: true, short: true });
  const nativeOk = (i, dir) => ind.sma200[i] !== null && (dir === 1 ? bars[i].close > ind.sma200[i] : bars[i].close < ind.sma200[i]);
  return {
    warmup: 24,
    entryDir(i) {
      st.fail = null;
      const failed = failedBreakoutAt(bars, i, (t) => fired.has(t));
      if (!failed) return 0;
      const g = gateAt(bars[i].t);
      const allowed = !!(g && (failed.dir === 1 ? g.long : g.short)) && nativeOk(i, failed.dir);
      if (!allowed) return 0;
      fired.add(failed.brkT); // the same failure cannot re-fire
      st.fail = { dir: failed.dir, level: failed.level, bound: failed.bound, brkT: failed.brkT, resT: failed.resT };
      return failed.dir;
    },
    exitHit(i, pos) {
      const f = st.fail;
      if (!f) return false;
      const hit = pos.dir === 1 ? bars[i].close < f.level : bars[i].close > f.level;
      return hit;
    },
  };
}

module.exports = { failedBreakoutStrat, failedBreakoutAt, breakoutAt, BREAKOUT_N, RESOLVE_WINDOW, H4 };
