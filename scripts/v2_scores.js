// Strategy chooser — 0–100 scoring layer (paper only, new 2026-12-07).
//
// Why: the v1 chooser was a set of binary gates. A regime either matched
// exactly or produced NO_TRADE, so a slightly-missed trend was treated the same
// as dead chop. This layer scores every selectable strategy on the SAME closed
// market context and lets the best one win if it clears a threshold.
//
// Contract:
//   scoreStrategies(context, { enabled }) -> {
//     DONCHIAN_4H: { score, components },
//     PULLBACK_TREND: { score, components },
//     FAILED_BREAKOUT_REVERSAL: { score, components },
//     SQUEEZE_BREAKOUT: { score, components },
//     RANGE_FADE: { score, components },
//   }
//   `enabled` is a map of strategy -> boolean. A false entry removes that
//   strategy from scoring and selection, which is how a sleeve is disabled
//   without changing the code or the other scores.
//
//   selectScored(context, { minScore, enabled }) -> same shape as
//     chooseStrategy() in v2_chooser.js, plus:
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
// Frozen scoring v2 — registered 2026-12-07 in analysis/STRATEGY_CHOOSER_V3.md
// before any v3 forward decision. Do not retune on forward results.

const { chooserContextSummary } = require('./v2_chooser');

const SCORING_VERSION = 'chooser-scoring@2026-12-07-v2';
const MIN_SCORE = 65;
const TIE_BAND = 5;

const STRATEGIES = Object.freeze([
  'DONCHIAN_4H',
  'PULLBACK_TREND',
  'FAILED_BREAKOUT_REVERSAL',
  'SQUEEZE_BREAKOUT',
  'RANGE_FADE',
]);

// Config switch: set any strategy to false to remove it from scoring and
// selection. The defaults enable all five. A caller may override the whole map
// or just the entries it wants to change.
const DEFAULT_ENABLED = Object.freeze({
  DONCHIAN_4H: true,
  PULLBACK_TREND: true,
  FAILED_BREAKOUT_REVERSAL: true,
  SQUEEZE_BREAKOUT: true,
  RANGE_FADE: true,
});

// Deterministic tie-break: the incumbent Donchian layer wins an exact tie,
// then pullback, then the reversal sleeve, then the two newer sleeves in the
// order they were registered. Near-ties are logged.
const PRIORITY = Object.freeze({
  DONCHIAN_4H: 0,
  PULLBACK_TREND: 1,
  FAILED_BREAKOUT_REVERSAL: 2,
  SQUEEZE_BREAKOUT: 3,
  RANGE_FADE: 4,
});

const REGIME_CODE = Object.freeze({
  DONCHIAN_4H: 'TREND_ALIGNED',
  PULLBACK_TREND: 'PULLBACK_IN_TREND',
  FAILED_BREAKOUT_REVERSAL: 'RANGE_CHOP',
  SQUEEZE_BREAKOUT: 'VOLATILITY_SQUEEZE',
  RANGE_FADE: 'RANGE_EDGE',
});

const REGIME_TEXT = Object.freeze({
  DONCHIAN_4H: 'trend-following breakout regime',
  PULLBACK_TREND: 'trend continuation after a pullback',
  FAILED_BREAKOUT_REVERSAL: 'range / mean-reversion regime',
  SQUEEZE_BREAKOUT: 'volatility compression before a breakout',
  RANGE_FADE: 'range edge fade in a weak trend',
});

function normalizeEnabled(enabled) {
  const out = {};
  for (const s of STRATEGIES) out[s] = !(enabled && enabled[s] === false);
  return out;
}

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
const ZERO_SQUEEZE = Object.freeze({ compression: 0, bandwidth: 0, lowDirectionality: 0 });
const ZERO_RANGE_FADE = Object.freeze({ nonTrend: 0, flatSlope: 0, nearEdge: 0, nearMean: 0, volatility: 0 });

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

// --- SQUEEZE_BREAKOUT ------------------------------------------------------
// Ideal: volatility is compressed relative to its own recent history, the
// 20-bar range is tight in ATR units, and the market has not already run. The
// breakout itself is the entry detector's job; this score only asks whether a
// squeeze regime is present.
// 55 compression + 25 tight bandwidth + 20 low directionality.
function scoreSqueeze(c) {
  const rank = num(c.atrRank100);
  // An expanding-volatility context is not a squeeze. Hard gate so this sleeve
  // cannot outrank a trend or range strategy on the same bar.
  if (rank === null || rank > 0.75) return { score: 0, components: { ...ZERO_SQUEEZE }, aligned: false, direction: 0 };

  const compression = 55 * (1 - ramp(rank, 0.15, 0.60));
  const atr = num(c.atrPct);
  const ratio = atr !== null && atr > 0 && Number.isFinite(c.range20Pct) ? c.range20Pct / atr : null;
  const bandwidth = ratio === null ? 0 : 25 * (1 - ramp(ratio, 4, 12));
  const direction = 20 * (1 - ramp(c.directionality20, 0.15, 0.55));
  const components = { compression: r1(compression), bandwidth: r1(bandwidth), lowDirectionality: r1(direction) };
  return { score: Math.round(compression + bandwidth + direction), components, aligned: false, direction: 0 };
}

// --- RANGE_FADE ------------------------------------------------------------
// Ideal: no aligned trend, a flat 4H slope, price pressed against the edge of
// its 20-bar range, near its 4H mean, with enough (but not extreme) volatility.
// 30 non-trend + 20 flat slope + 30 near edge + 10 near mean + 10 vol.
function scoreRangeFade(c) {
  const agree = trendAgreement(c);
  // A fade score in a trending context is a false match. Return zero so it can
  // never outrank a trend strategy on the same bar.
  if (agree >= 3) return { score: 0, components: { ...ZERO_RANGE_FADE }, aligned: false, direction: 0 };

  const edge = num(c.edgeProximity20);
  const nonTrend = 30;
  const flat = 20 * (1 - ramp(Math.abs(c.sma200Slope24Pct), 0.002, 0.012));
  const nearEdge = edge === null ? 0 : 30 * (1 - ramp(edge, 0.10, 0.40));
  const nearMean = 10 * (1 - ramp(Math.abs(c.closeOverSma200Pct), 0.01, 0.06));
  const vol = 10 * band(c.atrPct, 0.006, 0.06, 0.5) * band(c.atrRank100, 0.05, 0.85, 0.5);
  const components = { nonTrend: r1(nonTrend), flatSlope: r1(flat), nearEdge: r1(nearEdge), nearMean: r1(nearMean), volatility: r1(vol) };
  return { score: Math.round(nonTrend + flat + nearEdge + nearMean + vol), components, aligned: false, direction: 0 };
}

function scoreStrategies(c, { enabled = DEFAULT_ENABLED } = {}) {
  if (!c || c.sufficient === false) return null;
  const on = normalizeEnabled(enabled);
  const all = {
    DONCHIAN_4H: scoreDonchian(c),
    PULLBACK_TREND: scorePullback(c),
    FAILED_BREAKOUT_REVERSAL: scoreReversal(c),
    SQUEEZE_BREAKOUT: scoreSqueeze(c),
    RANGE_FADE: scoreRangeFade(c),
  };
  return Object.fromEntries(STRATEGIES.filter((s) => on[s]).map((s) => [s, all[s]]));
}

function scoreMap(scored, list) {
  if (!scored) return null;
  return Object.fromEntries(list.map((s) => [s, scored[s].score]));
}

function scoreDetailMap(scored, list) {
  if (!scored) return null;
  return Object.fromEntries(list.map((s) => [s, { ...scored[s].components }]));
}

function ranked(scored, list) {
  return list
    .map((strategy) => ({ strategy, score: scored[strategy].score }))
    .sort((a, b) => (b.score - a.score) || (PRIORITY[a.strategy] - PRIORITY[b.strategy]));
}

function formatScores(scores, list) {
  return list.map((s) => `${s} ${scores[s]}`).join(', ');
}

// Same data-status semantics as chooseStrategy(): stale/insufficient context is
// a data problem, not a market NO_TRADE.
function selectScored(c, opts = {}) {
  const minScore = Number.isFinite(opts.minScore) ? opts.minScore : MIN_SCORE;
  const enabled = normalizeEnabled(opts.enabled);
  const list = STRATEGIES.filter((s) => enabled[s]);
  const scored = scoreStrategies(c, { enabled });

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

  if (list.length === 0) {
    return {
      strategy: 'NO_TRADE',
      outcome: 'NO_TRADE',
      scoringVersion: SCORING_VERSION,
      reason_code: 'NO_STRATEGIES_ENABLED',
      reason: 'every strategy is disabled in the chooser config',
      scores: {},
      scoreDetails: {},
      chosenScore: null,
      minScore,
      nearTie: false,
      runnerUp: null,
      contextSummary: chooserContextSummary(c),
    };
  }

  const table = ranked(scored, list);
  const best = table[0];
  const second = table[1] || null;
  const nearTie = !!second && (best.score - second.score) <= TIE_BAND;
  const scores = scoreMap(scored, list);
  const scoreDetails = scoreDetailMap(scored, list);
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
      reason: `${REGIME_TEXT[best.strategy]} is the best match: ${formatScores(scores, list)} (min ${minScore})`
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
    reason: `no strategy cleared the ${minScore}-point threshold; best was ${best.strategy} at ${best.score} (${formatScores(scores, list)})`,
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
  DEFAULT_ENABLED,
  PRIORITY,
  REGIME_CODE,
  normalizeEnabled,
  ramp,
  band,
  trendAgreement,
  trendDirection,
  scoreDonchian,
  scorePullback,
  scoreReversal,
  scoreSqueeze,
  scoreRangeFade,
  scoreStrategies,
  selectScored,
};
