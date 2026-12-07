// Experimental Strategy Chooser — pure market-context snapshot + versioned
// rules-based choice. PAPER-ONLY, EXPERIMENTAL, UNVALIDATED.
//
// This module deliberately does NOT import or call any entry detector
// (breakoutAt, failedBreakoutAt, stratA, dualGateStrat, failedBreakoutStrat,
// pullbackTrendStrat, entryDir, exitHit). It only reads closed candles and
// computes trend / range / volatility / freshness facts. The choice is
// therefore made without knowing whether any strategy's setup exists on the
// bar.
//
// Two selection layers share the same context:
//   - chooseStrategy()      — the frozen v1 binary gates (kept for the v1
//                             forward record and for regression tests).
//   - selectScored()        — v2 0–100 scoring in scripts/v2_scores.js. The
//                             paper runner uses this by default from
//                             2026-12-07. A score only makes a strategy
//                             eligible; its own entry rules must still fire.
//
// It is a NEW rule set, not a reuse of the rejected frozen rules in
// scripts/v2_market_context.js. The rejected rules and the reasons they were
// rejected are recorded in analysis/MARKET_FIRST_SELECTOR.md. v1 thresholds
// were pre-registered on 2026-11-29 in analysis/STRATEGY_CHOOSER.md; v2 scoring
// and the pullback rules were pre-registered on 2026-12-07 in
// analysis/STRATEGY_CHOOSER_V2.md. Do not retune either on forward results.
//
// Contract:
//   buildChooserContext({ sym, bars4h, bars1d, utcMs }) -> context
//   chooseStrategy(context) -> { strategy, outcome, reason_code, reason,
//                                contextSummary }
//   strategy: 'DONCHIAN_4H' | 'PULLBACK_TREND' |
//             'FAILED_BREAKOUT_REVERSAL' | 'SQUEEZE_BREAKOUT' |
//             'RANGE_FADE' | 'NO_TRADE'
//   outcome : 'SELECTED' | 'NO_TRADE'
//
// The selected strategy's own entry filters still run afterwards. A selected
// strategy may return NO_SIGNAL; there is no fallback.

const { smaArr, atrArr, priorHigh, priorLow } = require('./v2_backtest');

const H4 = 144e5;
const DAY = 864e5;

const CHOOSER_VERSION = 'chooser@2026-12-07-v3';
const CHOOSER_V1_VERSION = 'chooser@2026-11-29-v1';

const RULES = Object.freeze({
  version: CHOOSER_VERSION,
  // Data sufficiency (closed bars only).
  min4hBars: 225, // 200 for SMA200 + 24 for its slope + 1
  minDailyBars: 200,

  // Trend-alignment regime -> DONCHIAN_4H.
  // All four trend signs must agree and the move must be directional enough.
  trendSlopeMin: 0.0015,        // |4H SMA200 24-bar slope| >= 0.15%
  trendDailyDistMin: 0.02,      // |daily close / daily SMA200 - 1| >= 2%
  trendDirectionalityMin: 0.35, // |20-bar return| / prior 20-bar range >= 0.35
  trendAtrRankMin: 0.15,        // ATR% at/above the 15th percentile of 100 bars
  trendAtrMin: 0.006,           // ATR% >= 0.6%
  trendAtrMax: 0.06,            // ATR% <= 6%

  // Range/chop regime -> FAILED_BREAKOUT_REVERSAL.
  // Flat 4H trend, price near its 4H mean, and a non-directional 20-bar path.
  // Daily direction is left to the reversal strategy's own daily gate; the
  // chooser only decides trend-vs-range, so it does not duplicate that veto.
  chopSlopeMax: 0.01,           // |4H SMA200 24-bar slope| < 1.0%
  chopDirectionalityMax: 0.45,  // |20-bar return| / prior 20-bar range <= 0.45
  chopNearSmaMax: 0.06,         // |4H close / 4H SMA200 - 1| <= 6%
  chopAtrRankMin: 0.05,         // not the very quietest 5%
  chopAtrRankMax: 0.85,         // not an extreme-volatility expansion
  chopAtrMin: 0.008,            // ATR% >= 0.8% (range must be breakable)
  chopAtrMax: 0.06,             // ATR% <= 6%

  atrRankLookback: 100,
});

// Indicator arrays are backward-looking, so they can be computed once per
// candle array and indexed by the last closed bar. This keeps the replay O(n)
// instead of recomputing every series on every bar.
const seriesCache = new WeakMap();
function prepareSeries(bars) {
  let s = seriesCache.get(bars);
  if (!s) {
    const closes = bars.map((b) => b.close);
    s = {
      closes,
      sma20: smaArr(closes, 20),
      sma50: smaArr(closes, 50),
      sma200: smaArr(closes, 200),
      atr: atrArr(bars, 14),
    };
    seriesCache.set(bars, s);
  }
  return s;
}

function stdev(v) {
  if (v.length < 2) return null;
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1));
}

// Number of leading bars whose close time is at or before utcMs. Bars are
// assumed sorted by open time. This is the only place future bars are removed.
function closedCount(bars, tfMs, utcMs) {
  let n = 0;
  for (let k = 0; k < bars.length; k++) {
    if (bars[k].t + tfMs <= utcMs) n++;
    else break;
  }
  return n;
}

function buildChooserContext({ sym, bars4h, bars1d, utcMs }) {
  const utc = new Date(utcMs);
  const h4Bars = bars4h || [];
  const d1Bars = bars1d || [];
  const n4 = closedCount(h4Bars, H4, utcMs);
  const n1 = closedCount(d1Bars, DAY, utcMs);
  const h4CloseT = n4 > 0 ? h4Bars[n4 - 1].t + H4 : null;
  const d1CloseT = n1 > 0 ? d1Bars[n1 - 1].t + DAY : null;
  const h4AgeHours = h4CloseT === null ? null : (utcMs - h4CloseT) / 36e5;
  const d1AgeHours = d1CloseT === null ? null : (utcMs - d1CloseT) / 36e5;
  const h4Stale = h4AgeHours !== null && h4AgeHours > 4;
  const d1Stale = d1AgeHours !== null && d1AgeHours > 24;

  const base = {
    sym,
    utcMs,
    utcDay: utc.toISOString().slice(0, 10),
    utcHour: utc.getUTCHours(),
    freshness: {
      h4Bars: n4,
      dailyBars: n1,
      h4Closed: n4 > 0,
      dailyClosed: n1 > 0,
      h4Stale,
      dailyStale: d1Stale,
      h4AgeHours,
      d1AgeHours,
      h4AsOf: h4CloseT ? new Date(h4CloseT).toISOString() : null,
      dailyAsOf: d1CloseT ? new Date(d1CloseT).toISOString() : null,
    },
    sufficient: false,
  };

  if (n4 < RULES.min4hBars || n1 < RULES.minDailyBars || h4Stale || d1Stale) return base;

  const i = n4 - 1;
  const last = h4Bars[i];
  const hs = prepareSeries(h4Bars);
  const ds = prepareSeries(d1Bars);
  const sma200_4h = hs.sma200[i];
  const sma200Prev = hs.sma200[i - 24];
  const sma20_4h = hs.sma20[i];
  const atr14 = hs.atr[i];
  const hi20 = priorHigh(h4Bars, i, 20);
  const lo20 = priorLow(h4Bars, i, 20);
  const dLast = d1Bars[n1 - 1];
  const dSma50 = ds.sma50[n1 - 1];
  const dSma200 = ds.sma200[n1 - 1];

  const rets20 = [];
  for (let k = i - 19; k <= i; k++) rets20.push(Math.log(h4Bars[k].close / h4Bars[k - 1].close));

  const atrPct = atr14 === null ? null : atr14 / last.close;
  const range20Pct = hi20 === null || lo20 === null ? null : (hi20 - lo20) / last.close;
  const ret20Pct = last.close / h4Bars[i - 20].close - 1;

  // ATR percentile rank over the trailing lookback. Current value included.
  let atrRank100 = null;
  if (atrPct !== null) {
    const vals = [];
    const from = Math.max(14, i - (RULES.atrRankLookback - 1));
    for (let k = from; k <= i; k++) {
      const a = hs.atr[k];
      if (a !== null && h4Bars[k].close > 0) vals.push(a / h4Bars[k].close);
    }
    if (vals.length) atrRank100 = vals.filter((v) => v <= atrPct).length / vals.length;
  }

  const ctx = {
    ...base,
    close: last.close,
    asOf: new Date(last.t).toISOString(),
    closeT: new Date(last.t + H4).toISOString(),
    sma200_4h,
    closeOverSma200Pct: sma200_4h === null ? null : last.close / sma200_4h - 1,
    sma20_4h,
    closeOverSma20Pct: sma20_4h === null ? null : last.close / sma20_4h - 1,
    sma200Slope24Pct: sma200_4h === null || sma200Prev === null ? null : sma200_4h / sma200Prev - 1,
    atr14,
    atrPct,
    atrRank100,
    range20Pct,
    ret20Pct,
    directionality20: range20Pct !== null && range20Pct > 0 ? Math.abs(ret20Pct) / range20Pct : null,
    rangePos20: range20Pct !== null && range20Pct > 0 ? ((last.close - lo20) / (hi20 - lo20)) : null,
    edgeProximity20: range20Pct !== null && range20Pct > 0 ? Math.min((last.close - lo20) / (hi20 - lo20), (hi20 - last.close) / (hi20 - lo20)) : null,
    vol20: stdev(rets20),
    dailyClose: dLast.close,
    dailySma50: dSma50,
    dailySma200: dSma200,
    dailyCloseOverSma200Pct: dSma200 === null ? null : dLast.close / dSma200 - 1,
    dailySma50OverSma200Pct: dSma50 === null || dSma200 === null ? null : dSma50 / dSma200 - 1,
  };
  ctx.sufficient = ctx.sma200Slope24Pct !== null
    && ctx.atrPct !== null
    && ctx.atrRank100 !== null
    && ctx.range20Pct !== null
    && ctx.directionality20 !== null
    && ctx.sma20_4h !== null
    && ctx.closeOverSma20Pct !== null
    && ctx.rangePos20 !== null
    && ctx.edgeProximity20 !== null
    && ctx.dailySma200 !== null
    && ctx.dailyCloseOverSma200Pct !== null
    && ctx.dailySma50OverSma200Pct !== null;
  return ctx;
}

function chooserContextSummary(c) {
  if (!c) return null;
  return {
    close: c.close ?? null,
    closeT: c.closeT ?? null,
    atrPct: c.atrPct ?? null,
    atrRank100: c.atrRank100 ?? null,
    range20Pct: c.range20Pct ?? null,
    directionality20: c.directionality20 ?? null,
    ret20Pct: c.ret20Pct ?? null,
    sma200Slope24Pct: c.sma200Slope24Pct ?? null,
    closeOverSma200Pct: c.closeOverSma200Pct ?? null,
    sma20_4h: c.sma20_4h ?? null,
    closeOverSma20Pct: c.closeOverSma20Pct ?? null,
    dailyCloseOverSma200Pct: c.dailyCloseOverSma200Pct ?? null,
    dailySma50OverSma200Pct: c.dailySma50OverSma200Pct ?? null,
    rangePos20: c.rangePos20 ?? null,
    edgeProximity20: c.edgeProximity20 ?? null,
    utcDay: c.utcDay ?? null,
    utcHour: c.utcHour ?? null,
    h4Bars: c.freshness ? c.freshness.h4Bars : null,
    dailyBars: c.freshness ? c.freshness.dailyBars : null,
    h4Stale: c.freshness ? c.freshness.h4Stale : null,
    dailyStale: c.freshness ? c.freshness.dailyStale : null,
    h4AsOf: c.freshness ? c.freshness.h4AsOf : null,
    dailyAsOf: c.freshness ? c.freshness.dailyAsOf : null,
  };
}

const sign = (v) => (v > 0 ? 1 : v < 0 ? -1 : 0);

function chooseStrategy(c) {
  if (!c || !c.sufficient) {
    const fresh = c && c.freshness ? c.freshness : null;
    const stale = !!(fresh && (fresh.h4Stale || fresh.dailyStale));
    return {
      strategy: 'NO_TRADE',
      outcome: 'NO_TRADE',
      chooserVersion: CHOOSER_VERSION,
      reason_code: stale ? 'STALE_CONTEXT' : 'INSUFFICIENT_CONTEXT',
      reason: stale
        ? 'closed 4H or daily context is stale at the decision time; this is a data problem, not a market no-trade'
        : 'closed 4H/daily history is too short for the chooser measures',
      contextSummary: chooserContextSummary(c),
    };
  }

  const dailySign = sign(c.dailyCloseOverSma200Pct);
  const maSign = sign(c.dailySma50OverSma200Pct);
  const slopeSign = sign(c.sma200Slope24Pct);
  const pxSign = sign(c.closeOverSma200Pct);
  const aligned = dailySign !== 0
    && dailySign === maSign
    && maSign === slopeSign
    && slopeSign === pxSign;

  const trendSlopeOk = Math.abs(c.sma200Slope24Pct) >= RULES.trendSlopeMin;
  const trendDailyOk = Math.abs(c.dailyCloseOverSma200Pct) >= RULES.trendDailyDistMin;
  const trendDirectional = c.directionality20 >= RULES.trendDirectionalityMin;
  const trendVolOk = c.atrRank100 >= RULES.trendAtrRankMin
    && c.atrPct >= RULES.trendAtrMin
    && c.atrPct <= RULES.trendAtrMax;

  if (aligned && trendSlopeOk && trendDailyOk && trendDirectional && trendVolOk) {
    return {
      strategy: 'DONCHIAN_4H',
      outcome: 'SELECTED',
      chooserVersion: CHOOSER_VERSION,
      reason_code: 'TREND_ALIGNED',
      reason: `daily, daily MAs and 4H trend agree (${dailySign > 0 ? 'up' : 'down'}); slope ${(c.sma200Slope24Pct * 100).toFixed(2)}%, daily distance ${(c.dailyCloseOverSma200Pct * 100).toFixed(1)}%, directionality ${c.directionality20.toFixed(2)}, ATR rank ${(c.atrRank100 * 100).toFixed(0)}% -> trend-following regime`,
      contextSummary: {
        ...chooserContextSummary(c),
        trendAligned: true,
        trendUp: dailySign > 0,
        trendDown: dailySign < 0,
        directionality20: c.directionality20,
      },
    };
  }

  const chopSlopeOk = Math.abs(c.sma200Slope24Pct) < RULES.chopSlopeMax;
  const chopDirectionOk = c.directionality20 <= RULES.chopDirectionalityMax;
  const chopNearOk = Math.abs(c.closeOverSma200Pct) <= RULES.chopNearSmaMax;
  const chopVolOk = c.atrRank100 >= RULES.chopAtrRankMin
    && c.atrRank100 <= RULES.chopAtrRankMax
    && c.atrPct >= RULES.chopAtrMin
    && c.atrPct <= RULES.chopAtrMax;

  if (!aligned && chopSlopeOk && chopDirectionOk && chopNearOk && chopVolOk) {
    return {
      strategy: 'FAILED_BREAKOUT_REVERSAL',
      outcome: 'SELECTED',
      chooserVersion: CHOOSER_VERSION,
      reason_code: 'RANGE_CHOP',
      reason: `no aligned trend; 4H slope ${(c.sma200Slope24Pct * 100).toFixed(2)}%, 4H price vs SMA200 ${(c.closeOverSma200Pct * 100).toFixed(1)}%, directionality ${c.directionality20.toFixed(2)}, ATR rank ${(c.atrRank100 * 100).toFixed(0)}% -> mean-reversion regime`,
      contextSummary: {
        ...chooserContextSummary(c),
        trendAligned: false,
        trendUp: false,
        trendDown: false,
        directionality20: c.directionality20,
      },
    };
  }

  const why = [];
  if (!aligned) {
    why.push('trend signs not aligned');
    if (!chopSlopeOk) why.push(`4H slope ${(c.sma200Slope24Pct * 100).toFixed(2)}% >= ${(RULES.chopSlopeMax * 100).toFixed(2)}%`);
    else if (!chopDirectionOk) why.push(`directionality ${c.directionality20.toFixed(2)} > ${RULES.chopDirectionalityMax}`);
    else if (!chopNearOk) why.push(`price ${(c.closeOverSma200Pct * 100).toFixed(1)}% from 4H SMA200`);
    else if (!chopVolOk) why.push(`ATR rank ${(c.atrRank100 * 100).toFixed(0)}% / ATR ${(c.atrPct * 100).toFixed(2)}% outside range band`);
  } else {
    if (!trendSlopeOk) why.push(`slope ${(c.sma200Slope24Pct * 100).toFixed(2)}% < ${(RULES.trendSlopeMin * 100).toFixed(2)}%`);
    else if (!trendDailyOk) why.push(`daily distance ${(c.dailyCloseOverSma200Pct * 100).toFixed(1)}% < ${(RULES.trendDailyDistMin * 100).toFixed(0)}%`);
    else if (!trendDirectional) why.push(`directionality ${c.directionality20.toFixed(2)} < ${RULES.trendDirectionalityMin}`);
    else if (!trendVolOk) why.push(`ATR rank ${(c.atrRank100 * 100).toFixed(0)}% / ATR ${(c.atrPct * 100).toFixed(2)}% outside trend band`);
    why.push('trend-aligned, so the chop regime is excluded');
  }

  return {
    strategy: 'NO_TRADE',
    outcome: 'NO_TRADE',
    chooserVersion: CHOOSER_VERSION,
    reason_code: 'MIXED_CONTEXT',
    reason: `no chooser regime matched (${why.join('; ') || 'mixed context'})`,
    contextSummary: {
      ...chooserContextSummary(c),
      trendAligned: aligned,
      trendUp: aligned && dailySign > 0,
      trendDown: aligned && dailySign < 0,
      directionality20: c.directionality20,
    },
  };
}

module.exports = {
  CHOOSER_VERSION,
  CHOOSER_V1_VERSION,
  RULES,
  H4,
  DAY,
  buildChooserContext,
  chooseStrategy,
  chooserContextSummary,
};
