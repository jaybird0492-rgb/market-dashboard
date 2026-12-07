// Experimental Strategy Chooser — strategy wiring for the paper runner.
//
// This file is deliberately separate from scripts/v2_chooser.js so the pure
// context/choice module can be source-scanned to prove it never imports or
// calls an entry detector. The wrapper here is the only place where the
// chooser meets the two strategies.
//
// It reuses the existing decision-before-entry wrapper (makeMarketFirstStrat):
//   1. build the chooser context from closed candles;
//   2. choose from context alone;
//   3. record the choice (strategy, reason, chooser version) before any entry
//      detector runs;
//   4. run ONLY the chosen strategy's entryDir;
//   5. record entryResult afterwards; a selected strategy may return NO_SIGNAL
//      and there is no fallback;
//   6. an open position keeps the exit rules of the strategy that opened it.
//
// Both strategies are gated from the same closed daily bars the chooser sees,
// not from data/history (which can lag the live 4H feed).

const { stratA, smaArr } = require('./v2_backtest');
const { failedBreakoutStrat } = require('./v2_failedbreakout');
const { pullbackTrendStrat } = require('./v2_pullback');
const { squeezeBreakoutStrat } = require('./v2_squeeze');
const { rangeFadeStrat } = require('./v2_rangefade');
const { makeMarketFirstStrat } = require('./v2_market_first');
const { buildChooserContext, chooseStrategy, CHOOSER_VERSION } = require('./v2_chooser');
const { selectScored, SCORING_VERSION, DEFAULT_ENABLED, normalizeEnabled } = require('./v2_scores');

const DAY = 864e5;

const CHOOSER_STRATEGIES = Object.freeze([
  'DONCHIAN_4H',
  'PULLBACK_TREND',
  'FAILED_BREAKOUT_REVERSAL',
  'SQUEEZE_BREAKOUT',
  'RANGE_FADE',
  'NO_TRADE',
]);

// Same branch order as dailyGateFactory in scripts/v2_timeframes.js, but built
// from the closed daily bars supplied by the caller (the live paper feed).
function buildDailyGate(dailyBars) {
  const closes = dailyBars.map((b) => b.close);
  const s50 = smaArr(closes, 50);
  const s200 = smaArr(closes, 200);
  return (t) => {
    let lo = 0, hi = dailyBars.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (dailyBars[mid].t + DAY <= t) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (ans < 0 || s200[ans] === null) return null;
    const px = dailyBars[ans].close;
    let long, short;
    if (px > s50[ans]) { long = true; short = false; }
    else if (px < s200[ans]) { long = false; short = true; }
    else { long = true; short = true; }
    return {
      long,
      short,
      px,
      sma50: s50[ans],
      sma200: s200[ans],
      at: new Date(dailyBars[ans].t).toISOString().slice(0, 10),
    };
  };
}

// Exact same rules as dualGateStrat in scripts/v2_timeframes.js (4H Donchian
// 20/10 + dual daily gate + native 4H SMA200), with an injected gate so the
// paper run uses only closed live daily candles.
function makeDonchianWithGate(bars, ind, gateAt) {
  const inner = stratA(bars, ind, 1, { entry: 20, exit: 10 });
  return {
    warmup: 200,
    entryDir(i) {
      const d = inner.entryDir(i);
      if (d === 0) return 0;
      const g = gateAt(bars[i].t);
      if (!g) return 0;
      return d === 1 ? (g.long ? 1 : 0) : (g.short ? -1 : 0);
    },
    exitHit: inner.exitHit,
  };
}

function makeChooserStrat(sym, bars, ind, opts = {}) {
  const {
    dailyBars = [],
    buildContext = buildChooserContext,
    enabled = DEFAULT_ENABLED,
    scoring = false,
    minScore,
    select = scoring ? (ctx) => selectScored(ctx, { minScore, enabled }) : chooseStrategy,
    makeDonchian = null,
    makeReversal = null,
    makePullback = null,
    makeSqueeze = null,
    makeRangeFade = null,
  } = opts;

  const gateAt = buildDailyGate(dailyBars);
  const strat = makeMarketFirstStrat(sym, bars, ind, {
    dailyBars,
    buildContext,
    select,
    makeDonchian: makeDonchian || ((b, i) => makeDonchianWithGate(b, i, gateAt)),
    makeReversal: makeReversal || ((b, i) => failedBreakoutStrat(b, i, gateAt)),
    makePullback: makePullback || ((b, i) => pullbackTrendStrat(b, i, gateAt)),
    makeSqueeze: makeSqueeze || ((b, i) => squeezeBreakoutStrat(b, i)),
    makeRangeFade: makeRangeFade || ((b, i) => rangeFadeStrat(b, i)),
  });
  strat.chooserVersion = CHOOSER_VERSION;
  strat.scoringVersion = scoring ? SCORING_VERSION : null;
  strat.selectionMode = scoring ? 'scored' : 'binary';
  strat.enabledStrategies = normalizeEnabled(enabled);
  return strat;
}

module.exports = {
  CHOOSER_STRATEGIES,
  buildDailyGate,
  makeDonchianWithGate,
  makeChooserStrat,
  normalizeEnabled,
};
