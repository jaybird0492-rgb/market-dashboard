// Tests for the local strategy-selector prototype (paper-only).
// Run: node --test test/v2_selector.test.mjs
//
// These tests pin the four properties the prototype must keep:
//   1. snapshots only use bars that had closed at the evaluation time;
//   2. stale / missing closed data yields NO_TRADE;
//   3. a fresh Donchian breakout selects DONCHIAN_4H, a resolved failed
//      breakout selects FAILED_BREAKOUT_REVERSAL, and a blocked breakout
//      yields NO_SIGNAL without falling back to the other strategy;
//   4. only the selected strategy may enter, and an open position keeps the
//      exit rules of the strategy that opened it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildSnapshot, selectStrategy, makeSelectedStrat, H4, DAY } = require('../scripts/v2_selector.js');
const { failedBreakoutAt, failedBreakoutStrat } = require('../scripts/v2_failedbreakout.js');
const { dualGateStrat, dailyGateFactory } = require('../scripts/v2_timeframes.js');
const { smaArr, atrArr, loadBars } = require('../scripts/v2_backtest.js');

const START = Date.parse('2021-01-01T00:00:00Z');
const WICK = 0.001;

// Synthetic bars with a controlled close path.
function mkBars(n, closeAt, { start = START, tf = H4 } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const c = closeAt(i);
    return { t: start + i * tf, open: c, high: c * (1 + WICK), low: c * (1 - WICK), close: c };
  });
}

const gateBoth = () => ({ long: true, short: true, at: '2021-01-01' });
const gateNone = () => ({ long: false, short: false, at: '2021-01-01' });

// Continuous closed daily bars up to (but not past) the evaluation time, so
// the snapshot's daily data is fresh rather than artificially stale.
function dailyThrough(utcMs, close = 100) {
  const out = [];
  for (let t = START - DAY; t + DAY <= utcMs; t += DAY) {
    out.push({ t, open: close, high: close * 1.01, low: close * 0.99, close });
  }
  return out;
}

function snapOf(bars, utcMs, gate = gateBoth) {
  return buildSnapshot({ sym: 'BTC', bars4h: bars, bars1d: dailyThrough(utcMs), bars1h: [], utcMs, gate });
}

test('snapshot exposes only closed bars (no lookahead)', () => {
  const bars = mkBars(221, (i) => (i < 219 ? 100 : i === 219 ? 110 : 500));

  // Evaluating at the close of bar 219 must not see bar 220 (close 500).
  const atClose = snapOf(bars, bars[219].t + H4);
  assert.equal(atClose.closed.h4, 220);
  assert.equal(atClose.h4.close, 110);
  assert.equal(atClose.h4.asOf, new Date(bars[219].t).toISOString());

  // Evaluating before bar 219 closes must not see bar 219 either.
  const early = snapOf(bars, bars[219].t);
  assert.equal(early.closed.h4, 219);
  assert.equal(early.h4.close, 100);
});

test('stale and missing closed data yields NO_TRADE', () => {
  const bars = mkBars(220, (i) => (i < 219 ? 100 : 110));

  // Last closed 4H bar is three days old at the evaluation time.
  const stale = snapOf(bars, bars[219].t + H4 + 3 * DAY);
  assert.equal(stale.closed.h4Stale, true);
  assert.equal(stale.sufficient, false);
  const dStale = selectStrategy(stale);
  assert.equal(dStale.strategy, 'NO_TRADE');
  assert.equal(dStale.outcome, 'NO_SIGNAL');
  assert.equal(dStale.reason_code, 'INSUFFICIENT_CLOSED_DATA');
  assert.equal(dStale.detail.stale, true);

  // No daily bar closed at all.
  const missingDaily = buildSnapshot({ sym: 'BTC', bars4h: bars, bars1d: [], bars1h: [], utcMs: bars[219].t + H4, gate: gateBoth });
  assert.equal(missingDaily.sufficient, false);
  assert.equal(selectStrategy(missingDaily).reason_code, 'INSUFFICIENT_CLOSED_DATA');
});

test('fresh breakout selects DONCHIAN_4H', () => {
  const bars = mkBars(220, (i) => (i < 219 ? 100 : 110));
  const snap = snapOf(bars, bars[219].t + H4);
  assert.equal(snap.sufficient, true);
  assert.ok(snap.brk);
  assert.equal(snap.failed, null);

  const d = selectStrategy(snap);
  assert.equal(d.strategy, 'DONCHIAN_4H');
  assert.equal(d.outcome, 'SIGNAL');
  assert.equal(d.reason_code, 'DONCHIAN_BREAKOUT');
  assert.equal(d.detail.dir, 1);
  assert.deepEqual(selectStrategy(snap), d); // deterministic
});

test('blocked breakout is NO_SIGNAL, not a fallback trade', () => {
  const bars = mkBars(220, (i) => (i < 219 ? 100 : 110));
  const d = selectStrategy(snapOf(bars, bars[219].t + H4, gateNone));
  assert.equal(d.strategy, 'DONCHIAN_4H');
  assert.equal(d.outcome, 'NO_SIGNAL');
  assert.equal(d.reason_code, 'BREAKOUT_BLOCKED');
});

test('no setup is NO_TRADE', () => {
  const bars = mkBars(220, () => 100);
  const d = selectStrategy(snapOf(bars, bars[219].t + H4));
  assert.equal(d.strategy, 'NO_TRADE');
  assert.equal(d.outcome, 'NO_SIGNAL');
  assert.equal(d.reason_code, 'NO_BREAKOUT');
});

test('failed breakout resolves to a reversal within 3 bars, then expires', () => {
  const bars = mkBars(230, (i) => (i === 218 ? 110 : 100));

  // Breakout at 218, back inside at 219 -> reversal resolved at 219.
  const snap = snapOf(bars, bars[219].t + H4);
  assert.equal(snap.brk, null);
  assert.ok(snap.failed);
  assert.equal(snap.failed.dir, -1);
  const d = selectStrategy(snap);
  assert.equal(d.strategy, 'FAILED_BREAKOUT_REVERSAL');
  assert.equal(d.outcome, 'SIGNAL');
  assert.equal(d.reason_code, 'FAILED_BREAKOUT');
  assert.equal(d.detail.dir, -1);

  // The original range stays frozen while the resolution is still in-window.
  const f220 = failedBreakoutAt(bars, 220);
  assert.ok(f220);
  assert.equal(f220.level, 100 * (1 + WICK)); // prior-range high frozen at the breakout
  assert.equal(f220.brkT, bars[218].t);

  // Four bars after the breakout the window has expired.
  assert.equal(failedBreakoutAt(bars, 222), null);
});

test('a failed breakout already acted on cannot re-fire', () => {
  const bars = mkBars(230, (i) => (i === 218 ? 110 : 100));
  const ind = { sma200: new Array(bars.length).fill(101) };
  const strat = failedBreakoutStrat(bars, ind, () => ({ long: true, short: true }));
  assert.equal(strat.entryDir(219), -1); // failed long breakout -> short
  assert.equal(strat.entryDir(220), 0);  // same failure, still in the 3-bar window
});

// --- Selected-only entries and opener-preserved exits (real BTC history) ---

function realBtc() {
  const bars = loadBars('BTC', '4h');
  const closes = bars.map((b) => b.close);
  const ind = {
    sma20: smaArr(closes, 20),
    sma50: smaArr(closes, 50),
    sma200: smaArr(closes, 200),
    atr: atrArr(bars, 14),
  };
  return { bars, ind };
}

test('only the selected strategy may enter; open position keeps opener exits', () => {
  const { bars, ind } = realBtc();
  const don = dualGateStrat('BTC')(bars, ind);

  let iSig = -1;
  let donDir = 0;
  for (let i = 200; i < bars.length; i++) {
    const d = don.entryDir(i);
    if (d !== 0) { iSig = i; donDir = d; break; }
  }
  assert.ok(iSig > 0, 'real BTC 4H history should contain a Donchian entry');

  // Selector says NO_TRADE on a bar where Donchian would fire: no entry.
  const selNone = makeSelectedStrat('BTC', bars, ind, () => ({ strategy: 'NO_TRADE', outcome: 'NO_SIGNAL', reason_code: 'NO_BREAKOUT' }));
  assert.equal(selNone.entryDir(iSig), 0);

  // Selector says DONCHIAN_4H: the Donchian entry passes and its exits apply.
  let mode = 'DONCHIAN_4H';
  const selDon = makeSelectedStrat('BTC', bars, ind, () => ({ strategy: mode, outcome: 'SIGNAL', reason_code: 'DONCHIAN_BREAKOUT' }));
  assert.equal(selDon.entryDir(iSig), donDir);

  const pos = { dir: donDir };
  const j = iSig + 5;
  assert.equal(selDon.exitHit(j, pos), don.exitHit(j, pos));

  // A later NO_TRADE decision must not hand the open position to another
  // strategy's exit rules.
  mode = 'NO_TRADE';
  assert.equal(selDon.entryDir(iSig + 1), 0);
  assert.equal(selDon.exitHit(j, pos), don.exitHit(j, pos));
});

test('failed-breakout reversal entry uses its own frozen level for exits', () => {
  const { bars, ind } = realBtc();
  const rev = failedBreakoutStrat(bars, ind, dailyGateFactory('BTC'));

  let iRev = -1;
  let revDir = 0;
  for (let i = 200; i < bars.length; i++) {
    const d = rev.entryDir(i);
    if (d !== 0) { iRev = i; revDir = d; break; }
  }
  assert.ok(iRev > 0, 'real BTC 4H history should contain a failed-breakout reversal');

  const selRev = makeSelectedStrat('BTC', bars, ind, () => ({ strategy: 'FAILED_BREAKOUT_REVERSAL', outcome: 'SIGNAL', reason_code: 'FAILED_BREAKOUT' }));
  assert.equal(selRev.entryDir(iRev), revDir);

  const frozen = failedBreakoutAt(bars, iRev);
  assert.ok(frozen);

  // At the resolution bar the close is still inside the frozen range.
  assert.equal(selRev.exitHit(iRev, { dir: revDir }), false);

  // The first close back beyond the frozen level must trigger the exit.
  let jExit = -1;
  for (let j = iRev + 1; j < bars.length; j++) {
    const hit = revDir === 1 ? bars[j].close < frozen.level : bars[j].close > frozen.level;
    if (hit) { jExit = j; break; }
  }
  assert.ok(jExit > 0);
  assert.equal(selRev.exitHit(jExit, { dir: revDir }), true);
});
