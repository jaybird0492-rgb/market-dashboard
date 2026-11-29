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
// FROZEN RULES: scripts/v2_market_context.js, written 2026-11-27 before the
// A/S/M comparison was run. Do not retune after seeing the comparison.

const { loadBars } = require('./v2_backtest');
const { dailyGateFactory, dualGateStrat } = require('./v2_timeframes');
const { failedBreakoutStrat } = require('./v2_failedbreakout');
const { buildMarketContext, selectFromMarket, H4 } = require('./v2_market_context');

function makeMarketFirstStrat(sym, bars, ind, opts = {}) {
  const {
    makeDonchian = (b, i) => dualGateStrat(sym)(b, i),
    makeReversal = (b, i) => failedBreakoutStrat(b, i, dailyGateFactory(sym)),
    buildContext = buildMarketContext,
    select = selectFromMarket,
    dailyBars = loadBars(sym, '1d'),
  } = opts;

  // Construct both strategies once per symbol. Constructing them does not run
  // an entry detector; it only wires state and exit rules.
  const stratDonchian = makeDonchian(bars, ind);
  const stratRev = makeReversal(bars, ind);

  const decisions = [];
  let winner = null; // strategy that opened the current/last position
  let lastDecision = null;

  const strat = {
    warmup: 225, // 200 for SMA200 + 24 for its slope + 1
    entryDir(i) {
      const utcMs = bars[i].t + H4;

      // 1. Market context first. This function cannot see either strategy's
      // setup: it is imported from v2_market_context.js, which does not import
      // or call any entry detector.
      const ctx = buildContext({ sym, bars4h: bars, bars1d: dailyBars, utcMs });

      // 2. Choose from context alone.
      const decision = select(ctx);

      // 3. Record the choice and its context reason BEFORE the entry check.
      const rec = {
        i,
        at: new Date(utcMs).toISOString(),
        barOpenT: new Date(bars[i].t).toISOString(),
        sym,
        utcDay: ctx.utcDay,
        utcHour: ctx.utcHour,
        context: decision.contextSummary || null,
        strategy: decision.strategy,
        outcome: decision.outcome,
        chooserVersion: decision.chooserVersion || null,
        reason_code: decision.reason_code,
        reason: decision.reason,
        entryResult: null, // appended after the chosen strategy's entry check
      };
      decisions.push(rec);
      lastDecision = rec;

      const stratFor = decision.strategy === 'DONCHIAN_4H'
        ? stratDonchian
        : decision.strategy === 'FAILED_BREAKOUT_REVERSAL'
          ? stratRev
          : null;

      // 4. NO_TRADE: no entry detector runs at all.
      if (!stratFor) {
        rec.entryResult = 'NO_SIGNAL';
        return 0;
      }

      // 5. Run ONLY the chosen strategy's entry detector.
      const d = stratFor.entryDir(i);
      rec.entryResult = d === 0 ? 'NO_SIGNAL' : d === 1 ? 'LONG' : 'SHORT';
      if (d !== 0) winner = stratFor; // only a real entry changes whose exits apply
      return d;
    },
    exitHit(i, pos) {
      // Open positions keep the exit rules of the strategy that opened them,
      // even if a later context decision selects the other strategy.
      return winner ? winner.exitHit(i, pos) : false;
    },
  };

  strat.lastDecision = () => lastDecision;
  strat.decisions = decisions;
  return strat;
}

module.exports = { makeMarketFirstStrat };
