// v2 strategy selector — deterministic, paper-only prototype.
// Local branch strategy-selector-prototype. Not wired into any bot, website,
// or workflow; no state is written here.
//
// The selector runs BEFORE signal generation on each closed 4H candle and
// chooses exactly one strategy:
//   DONCHIAN_4H              — fresh 4H Donchian breakout
//   FAILED_BREAKOUT_REVERSAL — failed 4H Donchian breakout, opposite direction
//   NO_TRADE                 — nothing selected
//
// Interface (deterministic first version; a future AI implementation must
// implement the same snapshot -> decision interface, not a new one):
//   buildSnapshot(...) -> snapshot   // facts available at eval time
//   selectStrategy(snapshot) -> decision
//   decision: { strategy, outcome, reason_code, reason, detail }
//   outcome: 'SIGNAL'  — the selected strategy's entry rules pass and it may
//                          produce a new entry.
//            'NO_SIGNAL' — the selected strategy's entry rules fail (blocked /
//                          no setup). NO_SIGNAL must NOT fall back to the other
//                          strategy on that candle.

const { smaArr, atrArr, priorHigh, priorLow, loadBars } = require('./v2_backtest');
const { dailyGateFactory, dualGateStrat } = require('./v2_timeframes');
const { failedBreakoutAt, breakoutAt, failedBreakoutStrat, BREAKOUT_N, RESOLVE_WINDOW } = require('./v2_failedbreakout');

const STRATEGY_IDS = ['DONCHIAN_4H', 'FAILED_BREAKOUT_REVERSAL', 'NO_TRADE'];
const H4 = 144e5;
const DAY = 864e5;
const H1 = 36e5;

// Timestamped snapshot for one coin at one evaluation time. Only information
// available at that moment is used: every higher-timeframe bar is filtered to
// those that had actually closed (close time + interval <= eval time). No future
// or stale-substituted data ever enters the snapshot.
function buildSnapshot({ sym, bars4h, bars1d, bars1h, utcMs, gate }) {
  const utc = new Date(utcMs);
  // Only bars whose close time (open time + interval) is at or before the
  // evaluation time are visible. This is what guarantees no lookahead: future
  // bars sitting in the full history array are filtered out here, never
  // inferred from the array's last element.
  const h4 = (bars4h || []).filter((b) => b.t + H4 <= utcMs);
  const d1 = (bars1d || []).filter((b) => b.t + DAY <= utcMs);
  const h1 = (bars1h || []).filter((b) => b.t + H1 <= utcMs);
  const closeT = (arr, tf) => (arr.length ? arr[arr.length - 1].t + tf : null);
  const h4CloseT = closeT(h4, H4);
  const d1CloseT = closeT(d1, DAY);
  const h1CloseT = closeT(h1, H1);
  // Stale = the newest closed bar is more than one whole interval behind the
  // evaluation time, i.e. a bar is missing. A normal partial (not yet closed)
  // bar does not make data stale.
  const h4Stale = h4CloseT !== null && utcMs - h4CloseT > H4;
  const d1Stale = d1CloseT !== null && utcMs - d1CloseT > DAY;
  const h1Stale = h1CloseT !== null && utcMs - h1CloseT > H1;
  const snap = {
    sym,
    utcMs,
    utcDay: utc.toISOString().slice(0, 10),
    utcHour: utc.getUTCHours(),
    closed: {
      daily: d1.length, h4: h4.length, h1: h1.length,
      dailyClosed: d1.length > 0, h4Closed: h4.length > 0, h1Closed: h1.length > 0,
      dailyStale: d1Stale, h4Stale, h1Stale,
      h4AsOf: h4CloseT ? new Date(h4CloseT).toISOString() : null,
      dailyAsOf: d1CloseT ? new Date(d1CloseT).toISOString() : null,
    },
    sufficient: h4.length > 0 && d1.length > 0 && !h4Stale && !d1Stale,
  };
  if (!snap.sufficient) {
    return { ...snap, regime: null, h4: null, gate: null, brk: null, failed: null };
  }
  const i = h4.length - 1;
  const last = h4[i];
  const closes = h4.map((b) => b.close);
  const sma200_4h = smaArr(closes, 200)[i];
  const atr4 = atrArr(h4, 14)[i];
  const gateAt = typeof gate === 'function' ? gate : () => ({ long: true, short: true, at: last.t });
  const g = gateAt(last.t);
  const regime = (() => {
    const s50 = smaArr(d1.map((b) => b.close), 50)[d1.length - 1];
    const s200 = smaArr(d1.map((b) => b.close), 200)[d1.length - 1];
    const px = d1[d1.length - 1].close;
    if (px > s200 && s50 > s200) return 'TREND UP';
    if (px < s200 && s50 < s200) return 'TREND DOWN';
    return 'TRANSITION';
  })();
  const brk = breakoutAt(h4, i);
  const failed = failedBreakoutAt(h4, i);
  return { ...snap, regime, h4: { close: last.close, asOf: new Date(last.t).toISOString(), priorHigh: priorHigh(h4, i, BREAKOUT_N), priorLow: priorLow(h4, i, BREAKOUT_N), sma200_4h, atr14: atr4 }, gate: { long: !!(g && g.long), short: !!(g && g.short), at: g ? g.at : null }, brk, failed };
}

function allowed(s) {
  if (!s.gate || !s.h4) return false;
  const dir = s.brk ? s.brk.dir : s.failed ? s.failed.dir : 0;
  if (!dir) return false;
  const nativeOk = s.h4.sma200_4h !== null && (dir === 1 ? s.h4.close > s.h4.sma200_4h : s.h4.close < s.h4.sma200_4h);
  return !!(dir === 1 ? s.gate.long : s.gate.short) && nativeOk;
}

function sideOf(dir) {
  return dir === 1 ? 'LONG' : 'SHORT';
}

// Deterministic selector — pure function of the snapshot.
function selectStrategy(snap) {
  if (!snap.sufficient) {
    const stale = !!(snap.closed && (snap.closed.h4Stale || snap.closed.dailyStale));
    return {
      strategy: 'NO_TRADE',
      outcome: 'NO_SIGNAL',
      reason_code: 'INSUFFICIENT_CLOSED_DATA',
      reason: stale
        ? 'latest closed 4H or daily candle is stale at the evaluation time'
        : 'closed 4H and daily candles not available at the evaluation time',
      detail: { dir: 0, level: null, blocked: false, stale },
    };
  }
  if (snap.brk) {
    const ok = allowed(snap);
    const side = sideOf(snap.brk.dir);
    return {
      strategy: 'DONCHIAN_4H',
      outcome: ok ? 'SIGNAL' : 'NO_SIGNAL',
      reason_code: ok ? 'DONCHIAN_BREAKOUT' : 'BREAKOUT_BLOCKED',
      reason: ok ? `fresh 4H ${side} breakout at ${snap.brk.level} — entry rules pass` : `fresh 4H ${side} breakout at ${snap.brk.level} blocked by daily gate / 4H trend filter — entry rules fail`,
      detail: { dir: snap.brk.dir, level: snap.brk.level, close: snap.h4.close, side, blocked: !ok },
    };
  }
  if (snap.failed) {
    const ok = allowed(snap);
    const side = sideOf(snap.failed.dir);
    return {
      strategy: ok ? 'FAILED_BREAKOUT_REVERSAL' : 'FAILED_BREAKOUT_REVERSAL',
      outcome: ok ? 'SIGNAL' : 'NO_SIGNAL',
      reason_code: ok ? 'FAILED_BREAKOUT' : 'FAILED_BREAKOUT_BLOCKED',
      reason: ok ? `failed 4H breakout resolved after ${Math.max(1, Math.round((snap.utcMs - snap.failed.brkT) / 144e5))} bars — reversal ${side} candidate` : `failed 4H breakout reversal ${side} candidate blocked by daily gate / 4H trend filter`,
      detail: { dir: snap.failed.dir, level: snap.failed.level, close: snap.h4.close, blocked: !ok, failedBreakoutDir: -snap.failed.dir },
    };
  }
  return { strategy: 'NO_TRADE', outcome: 'NO_SIGNAL', reason_code: 'NO_BREAKOUT', reason: 'no 4H close beyond the prior range and no failed breakout resolved within 3 bars', detail: { dir: 0, level: null, blocked: false } };
}

function makeSelectedStrat(sym, bars, ind, select) {
  // Built once per symbol: both underlying strategies are stateful (the
  // reversal one remembers its frozen failed-breakout level for exits).
  const stratDonchian = dualGateStrat(sym)(bars, ind);
  const stratRev = failedBreakoutStrat(bars, ind, dailyGateFactory(sym));
  const bars1d = loadBars(sym, '1d');
  const bars1h = loadBars(sym, '1h');
  const gate = dailyGateFactory(sym);
  const runSelect = typeof select === 'function' ? select : selectStrategy;
  let winner = null; // strategy that opened the current/last position
  let lastDecision = null;
  const decisions = [];
  const strat = {
    warmup: 200,
    entryDir(i) {
      // The bar at i has just closed, so the evaluation time is its close.
      const utcMs = bars[i].t + H4;
      const s = buildSnapshot({ sym, bars4h: bars, bars1d, bars1h, utcMs, gate });
      const decision = runSelect(s);
      lastDecision = { i, utcMs, ...decision };
      decisions.push(lastDecision);
      const stratFor = decision.strategy === 'DONCHIAN_4H' ? stratDonchian : decision.strategy === 'FAILED_BREAKOUT_REVERSAL' ? stratRev : null;
      if (!stratFor) return 0; // NO_TRADE / NO_SIGNAL: no fallback to the other strategy
      const d = stratFor.entryDir(i);
      if (d !== 0) winner = stratFor; // only a real entry changes whose exits apply
      return d;
    },
    exitHit(i, pos) { return winner ? winner.exitHit(i, pos) : false; },
  };
  strat.lastDecision = () => lastDecision;
  strat.decisions = decisions;
  return strat;
}

module.exports = { buildSnapshot, selectStrategy, makeSelectedStrat, STRATEGY_IDS, H4, DAY, H1 };
