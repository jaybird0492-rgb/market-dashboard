// Volatility-squeeze breakout — closed-bar 4H strategy (paper only, new
// 2026-12-07).
//
// Purpose: add a setup that is neither a trend continuation (Donchian /
// pullback) nor a failed-breakout fade. A squeeze is a stretch of unusually
// low volatility: ATR% and the 20-bar bandwidth both sit well below their own
// recent means. When price then closes outside its short range, the market has
// picked a direction out of compression.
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
//   1. Compression, for each of the 6 closed bars before the breakout:
//        a. ATR14% (ATR14 / close) <= 80% of its mean over the previous 50
//           closed bars;
//        b. 20-bar bandwidth ((prior 20-bar high - low) / close) <= 80% of its
//           mean over the previous 50 closed bars.
//   2. Breakout: current close > the prior 10-bar high.
//   3. No trend filter and no daily gate in v1. The squeeze itself defines the
//      setup; the chooser score will decide when this sleeve is appropriate
//      once it is enabled. Until then this runs as a standalone account.
//
// EXIT (once a position is open, unchanged by later context):
//   - opposite 10-bar short channel: long closes below the prior 10-bar low,
//     short closes above the prior 10-bar high (the trailing channel);
//   - plus the engine's existing disaster stop (2.5 x ATR14, inside the
//     1.5-2.5 x ATR14 spec) and the runner's 180-bar time exit.
//
// The score function lives in scripts/v2_scores.js (context only). This file
// contains entry/exit detectors and must never be imported by v2_chooser.js.

const { priorHigh, priorLow } = require('./v2_backtest');

const SQUEEZE = Object.freeze({
  version: 'squeeze-breakout@2026-12-07-v1',
  atrPctLookback: 50,   // baseline window for ATR% and bandwidth
  atrPctFactor: 0.80,   // ATR% must be <= 80% of its 50-bar mean
  rangeBars: 20,        // bandwidth window
  rangeFactor: 0.80,    // bandwidth must be <= 80% of its 50-bar mean
  squeezeBars: 6,       // closed bars of compression before the breakout
  breakoutBars: 10,     // close must clear the prior 10-bar range
  exitChannel: 10,      // opposite short channel for the trailing exit
});

// 20-bar bandwidth as a fraction of close. Closed-bar: reads bars j < k.
function bandwidthAt(bars, k, n) {
  if (!bars || k < n || !(bars[k].close > 0)) return null;
  const hi = priorHigh(bars, k, n);
  const lo = priorLow(bars, k, n);
  if (hi === null || lo === null) return null;
  return (hi - lo) / bars[k].close;
}

// Pure detector. Returns { dir, breakoutLevel, squeezeFrom, squeezeTo } or null.
// Reads only bars[k] and ind.atr[k] with k <= i.
function squeezeSetupAt(bars, ind, i, rules = SQUEEZE) {
  if (!bars || !ind || i < 1) return null;
  const atr = ind.atr;
  if (!atr) return null;

  const need = rules.atrPctLookback + rules.rangeBars + rules.squeezeBars + rules.breakoutBars;
  if (i < need) return null;

  const b = bars[i];
  const hi = priorHigh(bars, i, rules.breakoutBars);
  const lo = priorLow(bars, i, rules.breakoutBars);
  if (hi === null || lo === null) return null;

  let dir = 0;
  if (b.close > hi) dir = 1;
  else if (b.close < lo) dir = -1;
  if (dir === 0) return null;

  // Compression must be true on the bars BEFORE the breakout bar.
  const from = i - rules.squeezeBars;
  for (let k = from; k < i; k++) {
    if (atr[k] === null || !(bars[k].close > 0)) return null;
    const a = atr[k] / bars[k].close;

    let aSum = 0;
    for (let j = k - rules.atrPctLookback; j < k; j++) {
      if (atr[j] === null || !(bars[j].close > 0)) return null;
      aSum += atr[j] / bars[j].close;
    }
    if (a > rules.atrPctFactor * (aSum / rules.atrPctLookback)) return null;

    const bw = bandwidthAt(bars, k, rules.rangeBars);
    if (bw === null) return null;
    let bSum = 0;
    for (let j = k - rules.atrPctLookback; j < k; j++) {
      const v = bandwidthAt(bars, j, rules.rangeBars);
      if (v === null) return null;
      bSum += v;
    }
    if (bw > rules.rangeFactor * (bSum / rules.atrPctLookback)) return null;
  }

  return {
    dir,
    breakoutLevel: dir === 1 ? hi : lo,
    squeezeFrom: from,
    squeezeTo: i - 1,
  };
}

// Strategy object compatible with runPortfolio:
//   { warmup, entryDir(i), exitHit(i, pos) }
function squeezeBreakoutStrat(bars, ind, rules = SQUEEZE) {
  const st = { lastSetup: null, entries: 0 };

  return {
    warmup: 200,
    entryDir(i) {
      const setup = squeezeSetupAt(bars, ind, i, rules);
      if (!setup) {
        st.lastSetup = null;
        return 0;
      }
      st.lastSetup = setup;
      st.entries++;
      return setup.dir;
    },
    exitHit(i, pos) {
      // Opposite short channel. The engine still applies the disaster stop and
      // the runner's max-hold; this only adds the strategy's own signal exit.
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
  SQUEEZE,
  bandwidthAt,
  squeezeSetupAt,
  squeezeBreakoutStrat,
};
