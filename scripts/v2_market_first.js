// Market-first strategy wrapper (paper-only prototype).
// Reference commit for the existing setup-first prototype: 683dd1b.
//
// Difference from the setup-first wrapper (`makeSelectedStrat`):
//   setup-first  : compute breakout/failed-breakout facts, then choose.
//   market-first : build a market-context snapshot that contains NO setup
//                  facts and NO entry-filter results, choose from that context,
//                  and only then run the chosen strategy's entry detector.
//
// Contract enforced here:
//   1. The context snapshot is built from closed candles only (trend, range,
//      volatility, freshness, UTC day/hour). It contains no breakout flags,
//      no failed-breakout flags, no entry direction, and no gate/filter result.
//   2. The decision record is pushed to the log BEFORE any entry detector runs.
//   3. Only the chosen strategy's entryDir is called. The other strategy's
//      entryDir is never called on that bar.
//   4. If the chosen strategy returns 0, the record gets entryResult
//      'NO_SIGNAL'; there is no fallback to the other strategy.
//   5. exitHit keeps the exit rules of the strategy that actually opened the
//      current position.
//
// Observation vs execution (2026-12-04 release):
//   - `observe(i, meta)` records the market choice for every completed bar,
//     including bars where a trade is open or an entry is pending. It never
//     runs an entry detector and never queues a fill.
//   - `entryDir(i)` runs only when the account is eligible to enter. It reuses
//     the observation already made for that bar and appends the entry check.
//   - `runPortfolio` calls observe() on every bar and entryDir() only when
//     flat, so advancing the observation log cannot skip a fill or exit.
//
// FROZEN RULES: scripts/v2_market_context.js, written 2026-11-27 before the
// A/S/M comparison was run. Do not retune after seeing the comparison.

const { loadBars } = require('./v2_backtest');
const { dailyGateFactory, dualGateStrat } = require('./v2_timeframes');
const { failedBreakoutStrat } = require('./v2_failedbreakout');
const { pullbackTrendStrat } = require('./v2_pullback');
const { squeezeBreakoutStrat } = require('./v2_squeeze');
const { rangeFadeStrat } = require('./v2_rangefade');
const { buildMarketContext, selectFromMarket, H4 } = require('./v2_market_context');

function makeMarketFirstStrat(sym, bars, ind, opts = {}) {
  const {
    makeDonchian = (b, i) => dualGateStrat(sym)(b, i),
    makeReversal = (b, i) => failedBreakoutStrat(b, i, dailyGateFactory(sym)),
    makePullback = (b, i) => pullbackTrendStrat(b, i, dailyGateFactory(sym)),
    makeSqueeze = (b, i) => squeezeBreakoutStrat(b, i),
    makeRangeFade = (b, i) => rangeFadeStrat(b, i),
    buildContext = buildMarketContext,
    select = selectFromMarket,
    dailyBars = loadBars(sym, '1d'),
  } = opts;

  // Construct every selectable strategy once per symbol. Constructing one does
  // not run an entry detector; it only wires state and exit rules.
  const strategies = {
    DONCHIAN_4H: makeDonchian(bars, ind),
    FAILED_BREAKOUT_REVERSAL: makeReversal(bars, ind),
  };
  if (typeof makePullback === 'function') strategies.PULLBACK_TREND = makePullback(bars, ind);
  if (typeof makeSqueeze === 'function') strategies.SQUEEZE_BREAKOUT = makeSqueeze(bars, ind);
  if (typeof makeRangeFade === 'function') strategies.RANGE_FADE = makeRangeFade(bars, ind);

  const observations = [];
  const byIndex = new Map();
  let winner = null; // strategy object that opened the current/last position
  let winnerName = null; // its chooser label, for the published position row
  let lastDecision = null;

  function dataStatusOf(ctx) {
    if (!ctx) return 'INSUFFICIENT';
    if (ctx.sufficient !== false) return 'OK';
    const f = ctx.freshness || {};
    return f.h4Stale || f.dailyStale ? 'STALE' : 'INSUFFICIENT';
  }

  // Record the market observation for completed bar i. This is deliberately
  // separate from the entry detector: it is safe to call for every bar.
  function observe(i, meta = {}) {
    if (byIndex.has(i)) return byIndex.get(i);

    const utcMs = bars[i].t + H4;
    // The context builder cannot see either strategy's setup. It is imported
    // from v2_market_context.js, which does not import an entry detector.
    const ctx = buildContext({ sym, bars4h: bars, bars1d: dailyBars, utcMs });
    const dataStatus = dataStatusOf(ctx);
    const raw = select(ctx);

    // Insufficient/stale data is its own observation state. Do not turn a data
    // problem into a market NO_TRADE.
    const decision = dataStatus === 'OK'
      ? raw
      : { ...raw, strategy: null, outcome: 'NO_DATA' };

    const blockedBy = meta.hasPosition ? 'POSITION'
      : meta.pendingEntry ? 'PENDING_ENTRY'
        : dataStatus !== 'OK' ? 'DATA'
          : null;

    const rec = {
      i,
      at: new Date(utcMs).toISOString(),
      barOpenT: new Date(bars[i].t).toISOString(),
      sym,
      utcDay: ctx ? ctx.utcDay : null,
      utcHour: ctx ? ctx.utcHour : null,
      dataStatus,
      context: decision.contextSummary || null,
      strategy: decision.strategy,
      outcome: decision.outcome,
      chooserVersion: decision.chooserVersion || null,
      scoringVersion: decision.scoringVersion || null,
      scores: decision.scores || null,
      scoreDetails: decision.scoreDetails || null,
      chosenScore: Number.isFinite(decision.chosenScore) ? decision.chosenScore : null,
      minScore: Number.isFinite(decision.minScore) ? decision.minScore : null,
      nearTie: decision.nearTie === true,
      runnerUp: decision.runnerUp || null,
      reason_code: decision.reason_code,
      reason: decision.reason,
      // entry fields are appended only when the entry check actually runs.
      entryEvaluated: false,
      entryResult: null,
      entryCheckStatus: dataStatus !== 'OK' ? 'NO_DATA'
        : meta.hasPosition ? 'HELD_POSITION'
          : meta.pendingEntry ? 'HELD_PENDING'
            : 'PENDING_EVALUATION',
      blockedBy,
    };
    observations.push(rec);
    byIndex.set(i, rec);
    lastDecision = rec;
    return rec;
  }

  const strat = {
    warmup: 225, // 200 for SMA200 + 24 for its slope + 1
    observe,
    entryDir(i) {
      const rec = byIndex.get(i) || observe(i, {});

      // Idempotent: a bar is evaluated at most once.
      if (rec.entryEvaluated) {
        return rec.entryResult === 'LONG' ? 1 : rec.entryResult === 'SHORT' ? -1 : 0;
      }

      // Data problem: no detector runs and the state stays NO_DATA.
      if (rec.dataStatus !== 'OK') {
        rec.entryEvaluated = false;
        rec.entryCheckStatus = 'NO_DATA';
        rec.entryResult = 'NO_SIGNAL';
        return 0;
      }
      // Market NO_TRADE: no detector runs.
      if (!rec.strategy || rec.strategy === 'NO_TRADE') {
        rec.entryEvaluated = false;
        rec.entryCheckStatus = 'NO_TRADE';
        rec.entryResult = 'NO_SIGNAL';
        return 0;
      }

      const stratFor = strategies[rec.strategy] || null;

      // Run ONLY the chosen strategy's entry detector. There is no fallback.
      const d = stratFor ? stratFor.entryDir(i) : 0;
      rec.entryEvaluated = true;
      rec.entryResult = d === 0 ? 'NO_SIGNAL' : d === 1 ? 'LONG' : 'SHORT';
      rec.entryCheckStatus = 'EVALUATED';
      rec.blockedBy = null;
      if (d !== 0) {
        rec.entryDirection = d;
        rec.fillsAt = rec.at; // next bar open, the same instant as this close
        winner = stratFor; // only a real entry changes whose exits apply
        winnerName = rec.strategy;
      }
      return d;
    },
    exitHit(i, pos) {
      // Open positions keep the exit rules of the strategy that opened them,
      // even if a later context decision selects the other strategy.
      return winner ? winner.exitHit(i, pos) : false;
    },
  };

  strat.lastDecision = () => lastDecision;
  strat.decisions = observations; // backward-compatible name
  strat.observations = observations;
  strat.lastEntryStrategy = () => winnerName;
  return strat;
}

module.exports = { makeMarketFirstStrat };
