// Strategy chooser — 0–100 scoring layer (paper only, new 2026-12-07).
//
// Why: the v1 chooser was a set of binary gates. A regime either matched
// exactly or produced NO_TRADE, so a slightly-missed trend was treated the same
// as dead chop. This layer scores every selectable strategy on the SAME closed
// market context and lets the best one win if it clears a threshold.
//
// Contract:
//   scoreStrategies(context) -> {
//     DONCHIAN_4H: { score, components },
//     PULLBACK_TREND: { score, components },
//     FAILED_BREAKOUT_REVERSAL: { score, components },
//   }
//   selectScored(context, { minScore }) -> same shape as chooseStrategy() in
//     v2_chooser.js, plus:
//       scores        { strategy: integer 0..100 }
//       scoreDetails  { strategy: { component: number } }
//       chosenScore   integer
//       minScore      integer
//       nearTie       boolean (top two within TIE_BAND)
//       runnerUp      { strategy, score } | null
//
// Rules:
//   - Deterministic, pure, and closed-bar only. The context is built by
//     v2_chooser.js from bars that had closed by the decision time.
//   - This module never imports an entry detector. A high score only makes a
//     strategy ELIGIBLE; its own entry rules still have to fire.
//   - Scores are integer 0..100. Components are rounded to one decimal so a
//     published score can be audited back to its parts.
//
// Frozen scoring v1 — registered 2026-12-07 in analysis/STRATEGY_CHOOSER_V2.md
// before any v2 forward decision. Do not retune on forward results.

const { chooserContextSummary } = require('./v2_chooser');

const SCORING_VERSION = 'chooser-scoring@2026-12-07-v1';
const MIN_SCORE = 65;
const TIE_BAND = 5;

const STRATEGIES = Object.freeze(['DONCHIAN_4H', 'PULLBACK_TREND', 'FAILED_BREAKOUT_REVERSAL']);

// Deterministic tie-break: the incumbent Donchian layer wins an exact tie,
// then the pullback layer, then the reversal sleeve. Near-ties are logged.
const PRIORITY = Object.freeze({ DONCHIAN_4H: 0, PULLBACK_TREND: 1, FAILED_BREAKOUT_REVERSAL: 2 });

const REGIME_CODE = Object.freeze({
  DONCHIAN_4H: 'TREND_ALIGNED',
  PULLBACK_TREND: 'PULLBACK_IN_TREND',
  FAILED_BREAKOUT_REVERSAL: 'RANGE_CHOP',
});

const REGIME_TEXT = Object.freeze({
  DONCHIAN_4H: 'trend-following breakout regime',
  PULLBACK_TREND: 'trend continuation after a pullback',
  FAILED_BREAKOUT_REVERSAL: 'range / mean-reversion regime',
});

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const num = (v) => (Number.isFinite(v) ? v : null);
const r1 = (v) => Math.round(v * 10) / 10;

// Linear ramp from 0 at `lo` to 1 at `hi`. Returns 0 when hi <= lo.
function ramp(v, lo, hi) {
  if (!Number.isFinite(v) || !(hi > lo)) return 0;
  return clamp01((v - lo) / (hi - lo));
}

// 1 inside [lo, hi], fading to 0 over a quarter-width shoulder outside it.
function band(v, lo, hi, shoulderFrac = 0.25) {
  if (!Number.isFinite(v) || !(hi > lo)) return 0;
  const shoulder = (hi - lo) * shoulderFrac;
  if (v < lo) return clamp01(1 - (lo - v) / shoulder);
  if (v > hi) return clamp01(1 - (v - hi) / shoulder);
  return 1;
}

const sign = (v) => (v > 0 ? 1 : v < 0 ? -1 : 0);

// How many of the four trend signs agree, 0..4. Used by every trend score.
function trendAgreement(c) {
  const signs = [
    sign(c.dailyCloseOverSma200Pct),
    sign(c.dailySma50OverSma200Pct),
    sign(c.sma200Slope24Pct),
    sign(c.closeOverSma200Pct),
  ];
  if (signs.some((s) => s === 0)) return 0;
  const up = signs.every((s) => s === 1);
  const down = signs.every((s) => s === -1);
  if (up || down) return 4;
  // Partial agreement is still informative, but only when the majority agrees.
  const positives = signs.filter((s) => s === 1).length;
  const negatives = signs.filter((s) => s === -1).length;
  return Math.max(positives, negatives) >= 3 ? 3 : Math.max(positives, negatives) === 2 ? 2 : 0;
}

function trendDirection(c) {
  if (trendAgreement(c) < 3) return 0;
  // Majority of the four trend signs decides the side. Using only the daily
  // distance would let one dissenting sign flip a 3-of-4 trend.
  const positives = [
    c.dailyCloseOverSma200Pct,
    c.dailySma50OverSma200Pct,
    c.sma200Slope24Pct,
    c.closeOverSma200Pct,
  ].filter((v) => sign(v) === 1).length;
  return positives >= 2 ? 1 : -1;
}

// A regime score is zero when the context is not that regime at all. Without
// this, a chop context could reach 70 on proximity/volatility alone and a
// trend-following score could clear the threshold with no trend.
const ZERO_PULLBACK = Object.freeze({ alignment: 0, proximityToSma20: 0, trendIntegrity: 0, volatility: 0 });
const ZERO_REVERSAL = Object.freeze({ nonTrend: 0, flatSlope: 0, lowDirectionality: 0, nearMean: 0, volatility: 0 });
const ZERO_DONCHIAN = Object.freeze({ alignment: 0, slope: 0, directionality: 0, dailyDistance: 0, volatility: 0 });

// --- DONCHIAN_4H -----------------------------------------------------------
// Ideal: all four trend signs agree, the move is directional, price is a
// meaningful distance from the daily mean, and volatility is normal.
// 55 alignment + 15 slope + 15 directionality + 10 daily distance + 5 vol.
function scoreDonchian(c) {
  const agree = trendAgreement(c);
  const direction = trendDirection(c);
  if (!direction) return { score: 0, components: { ...ZERO_DONCHIAN }, aligned: false, direction: 0 };
  const aligned = agree === 4;
  const alignment = (agree / 4) * 55;
  const slope = 15 * ramp(Math.abs(c.sma200Slope24Pct), 0.0015, 0.02);
  const directionality = 15 * ramp(c.directionality20, 0.35, 0.60);
  const daily = 10 * ramp(Math.abs(c.dailyCloseOverSma200Pct), 0.02, 0.05);
  const vol = 5 * band(c.atrPct, 0.006, 0.06, 0.5) * band(c.atrRank100, 0.15, 0.85, 0.5);
  const components = { alignment: r1(alignment), slope: r1(slope), directionality: r1(directionality), dailyDistance: r1(daily), volatility: r1(vol) };
  return { score: Math.round(alignment + slope + directionality + daily + vol), components, aligned, direction };
}

// --- PULLBACK_TREND --------------------------------------------------------
// Ideal: a real trend, price pulled back to the 4H short mean, the slow mean
// still respected, and normal (not explosive) volatility.
// 30 alignment + 30 proximity to SMA20 + 15 trend integrity + 25 vol.
function scorePullback(c) {
  const agree = trendAgreement(c);
  const direction = trendDirection(c);
  if (!direction) return { score: 0, components: { ...ZERO_PULLBACK }, aligned: false, direction: 0 };
  const alignment = (agree / 4) * 30;
  const proximity = 30 * (1 - ramp(Math.abs(num(c.closeOverSma20Pct) ?? 1), 0.002, 0.03));
  const integrity = 15 * (1 - ramp(Math.abs(num(c.closeOverSma200Pct) ?? 1), 0.02, 0.12));
  const vol = 25 * band(c.atrPct, 0.006, 0.05, 0.5) * band(c.atrRank100, 0.10, 0.85, 0.5);
  const components = { alignment: r1(alignment), proximityToSma20: r1(proximity), trendIntegrity: r1(integrity), volatility: r1(vol) };
  return { score: Math.round(alignment + proximity + integrity + vol), components, aligned: agree === 4, direction };
}

// --- FAILED_BREAKOUT_REVERSAL ---------------------------------------------
// Ideal: no aligned trend, flat 4H slope, low directional efficiency, price
// near its 4H mean, and enough (but not extreme) volatility to break a range.
// 25 non-trend + 20 flat slope + 20 low directionality + 20 near mean + 15 vol.
function scoreReversal(c) {
  const agree = trendAgreement(c);
  // A range-fade score in a trending context is a false match. Return zero so
  // it can never outrank a trend strategy on the same bar.
  if (agree >= 3) return { score: 0, components: { ...ZERO_REVERSAL }, aligned: false, direction: 0 };
  const nonTrend = 25;
  const flat = 20 * (1 - ramp(Math.abs(c.sma200Slope24Pct), 0.002, 0.012));
  const direction = 20 * (1 - ramp(c.directionality20, 0.15, 0.45));
  const near = 20 * (1 - ramp(Math.abs(c.closeOverSma200Pct), 0.01, 0.06));
  const vol = 15 * band(c.atrPct, 0.008, 0.06, 0.5) * band(c.atrRank100, 0.05, 0.85, 0.5);
  const components = { nonTrend: r1(nonTrend), flatSlope: r1(flat), lowDirectionality: r1(direction), nearMean: r1(near), volatility: r1(vol) };
  return { score: Math.round(nonTrend + flat + direction + near + vol), components, aligned: false, direction: 0 };
}

function scoreStrategies(c) {
  if (!c || c.sufficient === false) return null;
  return {
    DONCHIAN_4H: scoreDonchian(c),
    PULLBACK_TREND: scorePullback(c),
    FAILED_BREAKOUT_REVERSAL: scoreReversal(c),
  };
}

function scoreMap(scored) {
  if (!scored) return null;
  return Object.fromEntries(STRATEGIES.map((s) => [s, scored[s].score]));
}

function scoreDetailMap(scored) {
  if (!scored) return null;
  return Object.fromEntries(STRATEGIES.map((s) => [s, { ...scored[s].components }]));
}

function ranked(scored) {
  return STRATEGIES
    .map((strategy) => ({ strategy, score: scored[strategy].score }))
    .sort((a, b) => (b.score - a.score) || (PRIORITY[a.strategy] - PRIORITY[b.strategy]));
}

function formatScores(scores) {
  return STRATEGIES.map((s) => `${s} ${scores[s]}`).join(', ');
}

// Same data-status semantics as chooseStrategy(): stale/insufficient context is
// a data problem, not a market NO_TRADE.
function selectScored(c, opts = {}) {
  const minScore = Number.isFinite(opts.minScore) ? opts.minScore : MIN_SCORE;
  const scored = scoreStrategies(c);

  if (!scored) {
    const fresh = c && c.freshness ? c.freshness : null;
    const stale = !!(fresh && (fresh.h4Stale || fresh.dailyStale));
    return {
      strategy: 'NO_TRADE',
      outcome: 'NO_TRADE',
      scoringVersion: SCORING_VERSION,
      reason_code: stale ? 'STALE_CONTEXT' : 'INSUFFICIENT_CONTEXT',
      reason: stale
        ? 'closed 4H or daily context is stale at the decision time; this is a data problem, not a market no-trade'
        : 'closed 4H/daily history is too short for the chooser measures',
      scores: null,
      scoreDetails: null,
      chosenScore: null,
      minScore,
      nearTie: false,
      runnerUp: null,
      contextSummary: chooserContextSummary(c),
    };
  }

  const table = ranked(scored);
  const best = table[0];
  const second = table[1];
  const nearTie = (best.score - second.score) <= TIE_BAND;
  const scores = scoreMap(scored);
  const scoreDetails = scoreDetailMap(scored);
  const summary = {
    ...chooserContextSummary(c),
    trendAgreement: trendAgreement(c),
    trendDirection: trendDirection(c),
    scores,
    chosenScore: best.score,
    minScore,
    nearTie,
    runnerUp: nearTie ? { strategy: second.strategy, score: second.score } : null,
  };

  if (best.score >= minScore) {
    return {
      strategy: best.strategy,
      outcome: 'SELECTED',
      scoringVersion: SCORING_VERSION,
      reason_code: REGIME_CODE[best.strategy],
      reason: `${REGIME_TEXT[best.strategy]} is the best match: ${formatScores(scores)} (min ${minScore})`
        + (nearTie ? `; near tie with ${second.strategy} ${second.score}` : ''),
      scores,
      scoreDetails,
      chosenScore: best.score,
      minScore,
      nearTie,
      runnerUp: nearTie ? { strategy: second.strategy, score: second.score } : null,
      contextSummary: summary,
    };
  }

  return {
    strategy: 'NO_TRADE',
    outcome: 'NO_TRADE',
    scoringVersion: SCORING_VERSION,
    reason_code: 'BELOW_THRESHOLD',
    reason: `no strategy cleared the ${minScore}-point threshold; best was ${best.strategy} at ${best.score} (${formatScores(scores)})`,
    scores,
    scoreDetails,
    chosenScore: best.score,
    minScore,
    nearTie,
    runnerUp: nearTie ? { strategy: second.strategy, score: second.score } : null,
    contextSummary: summary,
  };
}

module.exports = {
  SCORING_VERSION,
  MIN_SCORE,
  TIE_BAND,
  STRATEGIES,
  PRIORITY,
  REGIME_CODE,
  ramp,
  band,
  trendAgreement,
  trendDirection,
  scoreDonchian,
  scorePullback,
  scoreReversal,
  scoreStrategies,
  selectScored,
};
