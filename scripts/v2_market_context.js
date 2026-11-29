// Market-context snapshot + market-first selector (paper-only prototype).
// Reference commit for the existing setup-first prototype: 683dd1b.
//
// This module deliberately does NOT import or call breakoutAt,
// failedBreakoutAt, stratA, dualGateStrat, failedBreakoutStrat, or any
// entryDir/exitHit function. It only reads closed candles and computes
// trend / range / volatility / freshness facts. The selector therefore cannot
// know whether either strategy's setup exists when it chooses.
//
// FROZEN RULES — written 2026-11-27 before running the A/S/M comparison.
// Do not retune after seeing the comparison results.

const { smaArr, atrArr, priorHigh, priorLow } = require('./v2_backtest');

const H4 = 144e5;
const DAY = 864e5;

const RULES = Object.freeze({
  min4hBars: 225,          // 200 for SMA200 + 24 for its slope + 1
  minDailyBars: 200,
  trendSlopePct: 0.002,    // 4H SMA200 must move >= 0.2% over 24 bars
  donchianMinRangeRatio: 2.0,
  donchianMaxAtrPct: 0.05,
  reversalMaxRangeRatio: 3.0,
  reversalMinAtrPct: 0.01,
});

function stdev(v) {
  if (v.length < 2) return null;
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1));
}

// Build the context from closed candles only. utcMs is the decision time
// (the close of the 4H bar at bars4h[i].t). Future bars in the full history
// arrays are filtered out here.
function buildMarketContext({ sym, bars4h, bars1d, utcMs }) {
  const utc = new Date(utcMs);
  const h4 = (bars4h || []).filter((b) => b.t + H4 <= utcMs);
  const d1 = (bars1d || []).filter((b) => b.t + DAY <= utcMs);
  const h4CloseT = h4.length ? h4[h4.length - 1].t + H4 : null;
  const d1CloseT = d1.length ? d1[d1.length - 1].t + DAY : null;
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
      h4Bars: h4.length,
      dailyBars: d1.length,
      h4Closed: h4.length > 0,
      dailyClosed: d1.length > 0,
      h4Stale,
      dailyStale: d1Stale,
      h4AgeHours,
      d1AgeHours,
      h4AsOf: h4CloseT ? new Date(h4CloseT).toISOString() : null,
      dailyAsOf: d1CloseT ? new Date(d1CloseT).toISOString() : null,
    },
    sufficient: false,
  };
  if (h4.length < RULES.min4hBars || d1.length < RULES.minDailyBars || h4Stale || d1Stale) return base;

  const i = h4.length - 1;
  const last = h4[i];
  const closes4 = h4.map((b) => b.close);
  const sma200_4h = smaArr(closes4, 200)[i];
  const sma200Prev = smaArr(closes4, 200)[i - 24];
  const atr14 = atrArr(h4, 14)[i];
  const hi20 = priorHigh(h4, i, 20);
  const lo20 = priorLow(h4, i, 20);
  const hi50 = priorHigh(h4, i, 50);
  const lo50 = priorLow(h4, i, 50);
  const dCloses = d1.map((b) => b.close);
  const dLast = d1[d1.length - 1];
  const dSma50 = smaArr(dCloses, 50)[d1.length - 1];
  const dSma200 = smaArr(dCloses, 200)[d1.length - 1];

  const rets20 = [];
  for (let k = i - 19; k <= i; k++) rets20.push(Math.log(h4[k].close / h4[k - 1].close));

  const ctx = {
    ...base,
    close: last.close,
    asOf: new Date(last.t).toISOString(),
    sma200_4h,
    closeOverSma200Pct: sma200_4h === null ? null : last.close / sma200_4h - 1,
    sma200Slope24Pct: sma200_4h === null || sma200Prev === null ? null : sma200_4h / sma200Prev - 1,
    atr14,
    atrPct: atr14 === null ? null : atr14 / last.close,
    range20Pct: hi20 === null || lo20 === null ? null : (hi20 - lo20) / last.close,
    range50Pct: hi50 === null || lo50 === null ? null : (hi50 - lo50) / last.close,
    ret5Pct: last.close / h4[i - 5].close - 1,
    ret20Pct: last.close / h4[i - 20].close - 1,
    vol20: stdev(rets20),
    dailyClose: dLast.close,
    dailySma50: dSma50,
    dailySma200: dSma200,
    dailyCloseOverSma200Pct: dSma200 === null ? null : dLast.close / dSma200 - 1,
    dailySma50OverSma200Pct: dSma50 === null || dSma200 === null ? null : dSma50 / dSma200 - 1,
    dailyRet20Pct: d1.length >= 21 ? dLast.close / d1[d1.length - 21].close - 1 : null,
  };
  ctx.rangeRatio = ctx.range20Pct === null || !(ctx.atrPct > 0) ? null : ctx.range20Pct / ctx.atrPct;
  ctx.sufficient = ctx.sma200Slope24Pct !== null && ctx.dailySma200 !== null && ctx.rangeRatio !== null;
  return ctx;
}

function contextSummary(c) {
  return {
    close: c.close,
    atrPct: c.atrPct,
    range20Pct: c.range20Pct,
    rangeRatio: c.rangeRatio,
    sma200Slope24Pct: c.sma200Slope24Pct,
    dailyCloseOverSma200Pct: c.dailyCloseOverSma200Pct,
    dailySma50OverSma200Pct: c.dailySma50OverSma200Pct,
    utcDay: c.utcDay,
    utcHour: c.utcHour,
    h4AgeHours: c.freshness.h4AgeHours,
    h4Stale: c.freshness.h4Stale,
    dailyStale: c.freshness.dailyStale,
  };
}

// Market-first choice. The result is a choice, not an entry signal: the
// selected strategy's entryDir is run only afterwards, and its result is
// recorded separately as entryResult (LONG/SHORT/NO_SIGNAL).
function selectFromMarket(c) {
  if (!c.sufficient) {
    return {
      strategy: 'NO_TRADE',
      outcome: 'NO_TRADE',
      reason_code: 'INSUFFICIENT_CONTEXT',
      reason: 'closed 4H/daily context is missing, stale, or too short for the frozen measures',
      contextSummary: c.freshness ? {
        utcDay: c.utcDay, utcHour: c.utcHour,
        h4Bars: c.freshness.h4Bars, dailyBars: c.freshness.dailyBars,
        h4Stale: c.freshness.h4Stale, dailyStale: c.freshness.dailyStale,
      } : null,
    };
  }

  const trendUp = c.dailyCloseOverSma200Pct > 0
    && c.dailySma50OverSma200Pct > 0
    && c.sma200Slope24Pct >= RULES.trendSlopePct;
  const trendDown = c.dailyCloseOverSma200Pct < 0
    && c.dailySma50OverSma200Pct < 0
    && c.sma200Slope24Pct <= -RULES.trendSlopePct;
  const trending = trendUp || trendDown;
  const rr = c.rangeRatio;

  if (trending && rr >= RULES.donchianMinRangeRatio && c.atrPct < RULES.donchianMaxAtrPct) {
    return {
      strategy: 'DONCHIAN_4H',
      outcome: 'SELECTED',
      reason_code: 'TREND_REGIME',
      reason: `trend ${trendUp ? 'up' : 'down'} with rangeRatio ${rr.toFixed(2)} and ATR ${(c.atrPct * 100).toFixed(2)}% -> trend-following regime`,
      contextSummary: { ...contextSummary(c), trending, trendUp, trendDown },
    };
  }
  if (!trending && rr <= RULES.reversalMaxRangeRatio && c.atrPct >= RULES.reversalMinAtrPct) {
    return {
      strategy: 'FAILED_BREAKOUT_REVERSAL',
      outcome: 'SELECTED',
      reason_code: 'CHOP_REGIME',
      reason: `non-trending with rangeRatio ${rr.toFixed(2)} and ATR ${(c.atrPct * 100).toFixed(2)}% -> mean-reversion regime`,
      contextSummary: { ...contextSummary(c), trending, trendUp, trendDown },
    };
  }
  return {
    strategy: 'NO_TRADE',
    outcome: 'NO_TRADE',
    reason_code: 'MIXED_CONTEXT',
    reason: `no frozen regime match (trending=${trending}, rangeRatio=${rr.toFixed(2)}, ATR=${(c.atrPct * 100).toFixed(2)}%)`,
    contextSummary: { ...contextSummary(c), trending, trendUp, trendDown },
  };
}

module.exports = { buildMarketContext, selectFromMarket, contextSummary, RULES, H4, DAY };
