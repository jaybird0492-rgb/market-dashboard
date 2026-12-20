// Experimental Strategy Chooser v4-runner-up — paper only, unvalidated.
//
// ONE rule change over frozen v3: when the account is flat and the v3 first
// choice is eligible but its entry detector returns NO_SIGNAL, try the next
// eligible strategy in the same v3 ranking order until one fires or the
// eligible list is exhausted.
//
// Frozen v3 files are NOT modified. This module reuses the same:
//   - closed-bar context and scoring (v2_chooser.js / v2_scores.js),
//   - MIN_SCORE (65), tie-break priority, enabled map and hard regime gates,
//   - five strategy entry/exit detectors,
//   - decision-before-entry ordering.
//
// v4 rules:
//   - First choice is always the v3 scored choice (same strategy, same score).
//   - Eligible = enabled AND score >= minScore AND passes the existing regime
//     hard gate. Barred/below-threshold strategies are never checked.
//   - Rank eligible candidates by score desc, then frozen priority:
//     DONCHIAN_4H -> PULLBACK_TREND -> FAILED_BREAKOUT_REVERSAL ->
//     SQUEEZE_BREAKOUT -> RANGE_FADE.
//   - Check eligible candidates in that order; stop at the first non-zero
//     detector direction. At most one queued entry per symbol per candle.
//   - If a detector fires and the portfolio later rejects the fill, that is
//     still final: no later candidate is tried on that bar.
//   - Held or pending positions block every runner-up check (no detector runs).
//   - The strategy whose detector fired owns the trade and its exit rules,
//     even when that strategy was a runner-up.
//   - `fallback: false` disables the one rule change and reproduces frozen v3.
//
// Registration / handover: analysis/STRATEGY_CHOOSER_V4_RUNNER_UP.md

const { failedBreakoutStrat } = require('./v2_failedbreakout');
const { pullbackTrendStrat } = require('./v2_pullback');
const { squeezeBreakoutStrat } = require('./v2_squeeze');
const { rangeFadeStrat } = require('./v2_rangefade');
const { buildChooserContext, CHOOSER_VERSION } = require('./v2_chooser');
const {
  MIN_SCORE,
  STRATEGIES,
  DEFAULT_ENABLED,
  PRIORITY,
  normalizeEnabled,
  selectScored,
  trendAgreement,
  trendDirection,
} = require('./v2_scores');
const { buildDailyGate, makeDonchianWithGate } = require('./v2_chooser_strat');
const { H4 } = require('./v2_chooser');

const RUNNER_UP_VERSION = 'v4-runner-up@2026-12-20-v1';
const V4_CHOOSER_VERSION = 'chooser@2026-12-20-v4-runner-up';

// The existing scoring hard gates, expressed explicitly so eligibility is
// checked before any detector runs. These mirror scripts/v2_scores.js:
//   DONCHIAN_4H / PULLBACK_TREND  -> trendDirection != 0 (agreement >= 3)
//   FAILED_BREAKOUT_REVERSAL / RANGE_FADE -> agreement < 3
//   SQUEEZE_BREAKOUT -> atrRank100 exists and <= 0.75
function passesRegimeGate(strategy, ctx) {
  if (!ctx || ctx.sufficient === false) return false;
  const agree = trendAgreement(ctx);
  switch (strategy) {
    case 'DONCHIAN_4H':
    case 'PULLBACK_TREND':
      return trendDirection(ctx) !== 0;
    case 'FAILED_BREAKOUT_REVERSAL':
    case 'RANGE_FADE':
      return agree < 3;
    case 'SQUEEZE_BREAKOUT':
      return Number.isFinite(ctx.atrRank100) && ctx.atrRank100 <= 0.75;
    default:
      return false;
  }
}

// Rank the eligible v3 scored candidates for one closed bar. Pure: it never
// runs an entry detector. `decision` is the object returned by selectScored().
function eligibleCandidates(ctx, decision, { minScore = MIN_SCORE, enabled = DEFAULT_ENABLED } = {}) {
  if (!ctx || ctx.sufficient === false) return [];
  const scores = decision && decision.scores;
  if (!scores || typeof scores !== 'object') return [];
  const threshold = Number.isFinite(decision.minScore) ? decision.minScore : minScore;
  const on = normalizeEnabled(enabled);
  const list = STRATEGIES.filter((s) => on[s] && Number.isFinite(scores[s]));
  return list
    .filter((s) => scores[s] >= threshold && passesRegimeGate(s, ctx))
    .map((strategy) => ({ strategy, score: scores[strategy], priority: PRIORITY[strategy] }))
    .sort((a, b) => (b.score - a.score) || (a.priority - b.priority));
}

function makeRunnerUpStrat(sym, bars, ind, opts = {}) {
  const {
    dailyBars = [],
    buildContext = buildChooserContext,
    enabled = DEFAULT_ENABLED,
    minScore,
    fallback = true,
    select = null,
    makeDonchian = null,
    makeReversal = null,
    makePullback = null,
    makeSqueeze = null,
    makeRangeFade = null,
  } = opts;

  const selectedEnabled = normalizeEnabled(enabled);
  const choose = select || ((ctx) => selectScored(ctx, { minScore, enabled: selectedEnabled }));

  // Build the same five strategies with the same closed daily gate as v3's
  // makeChooserStrat. Construction wires state/exit rules only.
  const gateAt = buildDailyGate(dailyBars);
  const strategies = {
    DONCHIAN_4H: makeDonchian
      ? makeDonchian(bars, ind)
      : makeDonchianWithGate(bars, ind, gateAt),
    FAILED_BREAKOUT_REVERSAL: makeReversal
      ? makeReversal(bars, ind)
      : failedBreakoutStrat(bars, ind, gateAt),
    PULLBACK_TREND: makePullback
      ? makePullback(bars, ind)
      : pullbackTrendStrat(bars, ind, gateAt),
    SQUEEZE_BREAKOUT: makeSqueeze
      ? makeSqueeze(bars, ind)
      : squeezeBreakoutStrat(bars, ind),
    RANGE_FADE: makeRangeFade
      ? makeRangeFade(bars, ind)
      : rangeFadeStrat(bars, ind),
  };

  const observations = [];
  const byIndex = new Map();
  let winner = null; // strategy object that opened the current/last position
  let winnerName = null; // its chooser label
  let lastDecision = null;

  function dataStatusOf(ctx) {
    if (!ctx) return 'INSUFFICIENT';
    if (ctx.sufficient !== false) return 'OK';
    const f = ctx.freshness || {};
    return f.h4Stale || f.dailyStale ? 'STALE' : 'INSUFFICIENT';
  }

  function observe(i, meta = {}) {
    if (byIndex.has(i)) return byIndex.get(i);

    const utcMs = bars[i].t + H4;
    const ctx = buildContext({ sym, bars4h: bars, bars1d: dailyBars, utcMs });
    const dataStatus = dataStatusOf(ctx);
    const raw = choose(ctx);
    const decision = dataStatus === 'OK'
      ? raw
      : { ...raw, strategy: null, outcome: 'NO_DATA' };

    const blockedBy = meta.hasPosition ? 'POSITION'
      : meta.pendingEntry ? 'PENDING_ENTRY'
        : dataStatus !== 'OK' ? 'DATA'
          : null;

    // Pure market eligibility is still logged while held/pending; no detector
    // runs and no candidate check is recorded in that state.
    const eligible = dataStatus === 'OK'
      ? eligibleCandidates(ctx, decision, { minScore, enabled: selectedEnabled })
      : [];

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
      chooserVersion: V4_CHOOSER_VERSION,
      baseChooserVersion: decision.chooserVersion || CHOOSER_VERSION,
      scoringVersion: decision.scoringVersion || null,
      runnerUpVersion: RUNNER_UP_VERSION,
      fallbackEnabled: fallback === true,
      scores: decision.scores || null,
      scoreDetails: decision.scoreDetails || null,
      chosenScore: Number.isFinite(decision.chosenScore) ? decision.chosenScore : null,
      minScore: Number.isFinite(decision.minScore) ? decision.minScore : (Number.isFinite(minScore) ? minScore : MIN_SCORE),
      nearTie: decision.nearTie === true,
      runnerUp: decision.runnerUp || null,
      reason_code: decision.reason_code,
      reason: decision.reason,
      // --- v4 audit fields (logged before any entry detector runs) ---------
      topChoice: decision.strategy,
      eligibleCandidates: eligible,
      candidateChecks: [],
      fallbackUsed: false,
      ownerStrategy: null,
      tradeOwner: null,
      entryStrategy: null,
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
    warmup: 225,
    observe,
    entryDir(i) {
      const rec = byIndex.get(i) || observe(i, {});

      // Idempotent: a bar is evaluated at most once and queues at most one entry.
      if (rec.entryEvaluated) {
        return rec.entryDirection === 1 ? 1 : rec.entryDirection === -1 ? -1 : 0;
      }

      // A held position or pending entry blocks every runner-up check.
      if (rec.blockedBy === 'POSITION' || rec.blockedBy === 'PENDING_ENTRY'
        || rec.entryCheckStatus === 'HELD_POSITION' || rec.entryCheckStatus === 'HELD_PENDING') {
        rec.entryEvaluated = false;
        return 0;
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

      // With fallback disabled, run only the v3 first choice. With fallback
      // enabled, check the ranked eligible list from the top down.
      const checks = fallback
        ? rec.eligibleCandidates
        : [{ strategy: rec.strategy, score: rec.chosenScore }];

      const checked = [];
      let firedDir = 0;
      let firedStrategy = null;
      for (let c = 0; c < checks.length; c++) {
        const cand = checks[c];
        const strategy = cand.strategy;
        const stratFor = strategies[strategy] || null;
        const d = stratFor ? stratFor.entryDir(i) : 0;
        const fired = d !== 0;
        checked.push({
          strategy,
          score: Number.isFinite(cand.score) ? cand.score : null,
          result: d === 1 ? 'LONG' : d === -1 ? 'SHORT' : 'NO_SIGNAL',
          fired,
          dir: d,
          reason: fired ? `entry detector fired ${d === 1 ? 'LONG' : 'SHORT'}` : 'entry detector returned NO_SIGNAL',
        });
        if (fired) {
          firedDir = d;
          firedStrategy = strategy;
          break; // stop at the first qualifying entry; no further fallback
        }
      }

      rec.entryEvaluated = true;
      rec.candidateChecks = checked;
      rec.entryResult = firedDir === 1 ? 'LONG' : firedDir === -1 ? 'SHORT' : 'NO_SIGNAL';
      rec.entryCheckStatus = 'EVALUATED';
      rec.blockedBy = null;
      if (firedDir !== 0) {
        rec.entryDirection = firedDir;
        rec.fillsAt = rec.at; // next bar open, same instant as this close
        rec.ownerStrategy = firedStrategy;
        rec.tradeOwner = firedStrategy;
        rec.entryStrategy = firedStrategy;
        rec.fallbackUsed = firedStrategy !== rec.strategy;
        winner = strategies[firedStrategy];
        winnerName = firedStrategy;
      } else {
        rec.ownerStrategy = null;
        rec.tradeOwner = null;
        rec.entryStrategy = null;
        rec.fallbackUsed = false;
      }
      return firedDir;
    },
    exitHit(i, pos) {
      // The strategy whose detector fired owns the exits, including runner-ups.
      return winner ? winner.exitHit(i, pos) : false;
    },
  };

  strat.lastDecision = () => lastDecision;
  strat.decisions = observations;
  strat.observations = observations;
  strat.lastEntryStrategy = () => winnerName;
  strat.chooserVersion = V4_CHOOSER_VERSION;
  strat.baseChooserVersion = CHOOSER_VERSION;
  strat.runnerUpVersion = RUNNER_UP_VERSION;
  strat.scoringVersion = 'chooser-scoring@2026-12-07-v2';
  strat.selectionMode = 'scored';
  strat.enabledStrategies = selectedEnabled;
  strat.fallbackEnabled = fallback === true;
  return strat;
}

module.exports = {
  RUNNER_UP_VERSION,
  V4_CHOOSER_VERSION,
  STRATEGIES,
  PRIORITY,
  MIN_SCORE,
  DEFAULT_ENABLED,
  passesRegimeGate,
  eligibleCandidates,
  makeRunnerUpStrat,
  makeV4ChooserStrat: makeRunnerUpStrat,
};
